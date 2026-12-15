/**
 * lookup-jan: JAN コードから商品名と栄養成分を Web で調べて JSON で返す。
 * 未登録の JAN を読んだら PWA から呼ぶ（外部DBは 100g 当たりの値しか持たないことが多いので使わない）。
 * 値は「1袋」「1本」など実際に食べる単位で返す（表示が 100g 当たりで1回で食べきる商品なら、内容量で換算する）。保存はしない
 * （AIの読み取りミスに備え、画面で確認・修正してから PWA が市販品（区分A）として登録する）。
 *
 * 呼び出し元: PWA（ログイン済みユーザーのみ）
 *   POST { "jan": "4901234567894" }
 *   → { "found": true|false, "name", "brand", "serving_amount", "serving_unit", "kcal", "protein_g", "fat_g",
 *       "carb_g", "salt_eq_g", "source_url", "source_title", "confidence", "notes", "sources": [...], "model" }
 *
 * 調べ方: middle モデルに Google 検索（＋読めるならページの中身＝URL context）を使わせ、
 *   メーカー公式 → 小売・通販の商品ページ の順で栄養成分表示を探させる。
 *   機械的な取得を規約で禁じているサイト（DENY_HOSTS）は使わせず、出典がそこなら値を捨てる。
 * シークレット: GEMINI_API_KEY, MODEL_SERVICE_URL, MODEL_SERVICE_TOKEN
 */
import { getModel, reportFailure } from "../_shared/gemini_models.ts";

// 取れた値がそのまま商品マスタの元になり、JAN の取り違えを避ける判断も要るので middle（呼ぶのは未登録の JAN のときだけ）
const MODEL_KIND = "middle";

// 利用規約で自動取得（スクレイピング・データ収集）を禁じているサイト。出典に使わない。
const DENY_HOSTS = [
  "amazon.co.jp", "amazon.com", "rakuten.co.jp", "rakuten.ne.jp", "shopping.yahoo.co.jp", "store.shopping.yahoo.co.jp",
  "paypaymall.yahoo.co.jp", "lohaco.yahoo.co.jp", "kakaku.com", "mercari.com", "jp.mercari.com", "auctions.yahoo.co.jp",
];
const isDenied = (url: string | null) => {
  if (!url) return false;
  try {
    const h = new URL(url).hostname.toLowerCase();
    return DENY_HOSTS.some((d) => h === d || h.endsWith("." + d));
  } catch {
    return false;
  }
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const SCHEMA = {
  type: "OBJECT",
  properties: {
    found: { type: "BOOLEAN" },
    jan_on_page: { type: "STRING", nullable: true },
    name: { type: "STRING", nullable: true },
    brand: { type: "STRING", nullable: true },
    serving_amount: { type: "NUMBER", nullable: true },
    serving_unit: { type: "STRING", nullable: true },
    kcal: { type: "NUMBER", nullable: true },
    protein_g: { type: "NUMBER", nullable: true },
    fat_g: { type: "NUMBER", nullable: true },
    carb_g: { type: "NUMBER", nullable: true },
    salt_eq_g: { type: "NUMBER", nullable: true },
    sodium_mg: { type: "NUMBER", nullable: true },
    net_amount: { type: "NUMBER", nullable: true },    // 内容量（例: 110）
    net_unit: { type: "STRING", nullable: true },      // 内容量の単位（g / ml）
    package_word: { type: "STRING", nullable: true },  // 包装の数え方（袋・本・個・パック・缶・食）
    single_serving: { type: "BOOLEAN", nullable: true }, // 1包装を1回で食べきる（飲みきる）商品か
    source_url: { type: "STRING", nullable: true },
    source_title: { type: "STRING", nullable: true },
    confidence: { type: "NUMBER" },
    notes: { type: "STRING", nullable: true },
  },
  required: ["found", "confidence"],
};

function buildPrompt(jan: string, withSchema: boolean) {
  return `JANコード ${jan} の日本の食品について、商品名・メーカーと「栄養成分表示」の値を Web で調べてください。

## 調べ方
1. Google 検索で「${jan}」を検索し、このJANコードの商品を特定する。JANコードが一致することをページ上で確かめる。
2. 栄養成分は次の順で探す。
   a. メーカーの公式サイト（商品ページ・栄養成分一覧）
   b. スーパー・ドラッグストア・コンビニなど小売の公式ネットスーパー／商品ページ
   c. それ以外の、商品情報を載せているページ
3. 次のサイトは使わない（利用規約で自動取得が禁止されている）:
   ${DENY_HOSTS.join(", ")}
4. 見つけたページに書かれている表示の値をそのまま使う。推測や一般的な値で埋めない。
   見つからない項目は null。商品自体が特定できない、または栄養成分が見つからないときは found=false。
   JANコードが一致する確証がない（似た商品名だけで判断した）ときも found=false にするか、confidence を低くして notes に書く。

## 出力のきまり
- 値は実際に食べる単位で記録したいので、栄養成分表示に「1袋当たり」「1本当たり」「1個当たり」「1食当たり」などの値があれば、
  100g当たりの値よりそちらを優先して使う。100g（100ml）当たりの表示しかなければ、その値をそのまま入れる（換算はしない）。
- serving_amount / serving_unit: 入れた値が何あたりか。「100g当たり」→ 100 と "g"、「1個（50g）当たり」→ 1 と "個（50g）"、「1本（500ml）当たり」→ 1 と "本（500ml）"。
- net_amount / net_unit: 1包装の内容量（例: 110 と "g"、500 と "ml"）。分からなければ null。
- package_word: 1包装の数え方（袋・本・個・パック・缶・カップ・食 など）。
- single_serving: 1包装を1回で食べきる・飲みきる商品なら true（おにぎり、サラダチキン、ペットボトル飲料、カップ麺など）。
  何回かに分けて使う商品（大袋の菓子、パスタ500g、調味料など）は false。
- kcal（エネルギー）、protein_g（たんぱく質）、fat_g（脂質）、carb_g（炭水化物）、salt_eq_g（食塩相当量）。
- 食塩相当量がなくナトリウムだけなら salt_eq_g=null、sodium_mg にナトリウム（mg）。
- jan_on_page: ページ上で確認できたJANコード（確認できなければ null）。
- source_url: 栄養成分を読んだページのURL（検索結果のリダイレクトURLではなく、元のページのURL）。source_title: そのページの名前。
- confidence: 0〜1（このJANの商品の値として正しい自信）。
- notes: 気になる点（容量違いの商品がある、表示が「1食分」など）を短く。
${withSchema ? "" : `
次の形の JSON だけを出力する（前後に説明や \`\`\` を付けない）。
{"found":true,"jan_on_page":"${jan}","name":"","brand":"","serving_amount":100,"serving_unit":"g","kcal":0,"protein_g":0,"fat_g":0,
"carb_g":0,"salt_eq_g":0,"sodium_mg":null,"net_amount":110,"net_unit":"g","package_word":"袋","single_serving":true,"source_url":"https://...","source_title":"","confidence":0.8,"notes":null}`}`;
}

/** ログイン中のユーザーか確かめる（Supabase Auth に問い合わせる） */
async function verifyUser(req: Request): Promise<boolean> {
  const auth = req.headers.get("Authorization");
  const apikey = req.headers.get("apikey");
  if (!auth?.startsWith("Bearer ") || !apikey) return false;
  const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, { headers: { Authorization: auth, apikey } });
  return res.ok;
}

/** JAN（EAN-8 / EAN-13 / UPC-A 12桁 / GTIN-14）のチェックデジットを確かめる */
export function validJan(code: string): boolean {
  if (!/^(\d{8}|\d{12,14})$/.test(code)) return false;
  const d = code.split("").map(Number);
  const check = d.pop()!;
  const sum = d.reverse().reduce((s, n, i) => s + n * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

async function callGemini(model: string, prompt: string, opts: { urlContext: boolean; schema: boolean }) {
  const generationConfig: Record<string, unknown> = { temperature: 0 };
  if (opts.schema) Object.assign(generationConfig, { responseMimeType: "application/json", responseSchema: SCHEMA });
  const tools: Record<string, unknown>[] = [{ google_search: {} }];
  if (opts.urlContext) tools.push({ url_context: {} });
  return await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": Deno.env.get("GEMINI_API_KEY") ?? "" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], tools, generationConfig }),
  });
}

function extractJson(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text);
  } catch { /* 下で取り出す */ }
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e <= s) throw new Error("JSONがありません");
  return JSON.parse(text.slice(s, e + 1));
}

const num = (v: unknown) => {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n * 10) / 10 : null;
};
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const httpUrl = (v: unknown) => {
  const s = str(v);
  return s && /^https?:\/\//.test(s) ? s : null;
};

/** 「500ml」「1.5L」「0.2kg」などの量を g / ml にそろえる */
function toBase(amount: number | null, unit: string | null): { v: number; u: "g" | "ml" } | null {
  if (!amount || !unit) return null;
  const u = unit.normalize("NFKC").trim().toLowerCase();
  if (u === "g") return { v: amount, u: "g" };
  if (u === "kg") return { v: amount * 1000, u: "g" };
  if (u === "ml" || u === "cc") return { v: amount, u: "ml" };
  if (u === "l") return { v: amount * 1000, u: "ml" };
  return null;
}
const NUTRI = ["kcal", "protein_g", "fat_g", "carb_g", "salt_eq_g"] as const;

/**
 * 100g（100ml）当たりの表示で、1回で食べきる商品なら、内容量を使って「1袋（110g）」当たりに換算する。
 * 掛け算は AI にさせずここで行う（計算ミスを避けるため）。換算前の値は label に残す。
 */
export function toPackage(out: Record<string, unknown>, x: Record<string, unknown>, warnings: string[]) {
  const basis = toBase(out.serving_amount as number | null, out.serving_unit as string | null);
  const netAmount = num(x.net_amount), netUnit = str(x.net_unit);
  const net = toBase(netAmount, netUnit);
  out.net_amount = netAmount;
  out.net_unit = netUnit;
  if (!basis) return; // すでに「1袋」「1本」などの単位
  const word = str(x.package_word) ?? (basis.u === "ml" ? "本" : "袋");
  if (x.single_serving === true && net && net.u === basis.u && basis.v > 0) {
    const f = net.v / basis.v;
    const label = Object.fromEntries([["serving_amount", out.serving_amount], ["serving_unit", out.serving_unit],
      ...NUTRI.map((k) => [k, out[k]])]);
    out.label = label;
    for (const k of NUTRI) if (out[k] != null) out[k] = Math.round((out[k] as number) * f * 10) / 10;
    out.serving_amount = 1;
    out.serving_unit = `${word}（${netAmount}${netUnit}）`;
    warnings.push(`表示は${label.serving_amount}${label.serving_unit}当たりなので、内容量${netAmount}${netUnit}で1${word}当たりに換算しました`);
  } else if (x.single_serving === false) {
    warnings.push(`何回かに分けて食べる商品なので、表示どおり${out.serving_amount}${out.serving_unit}当たりのままです` +
      (netAmount ? `（内容量${netAmount}${netUnit ?? ""}）` : ""));
  } else {
    warnings.push(`${out.serving_amount}${out.serving_unit}当たりの値です。内容量が分からず1包装当たりに換算できませんでした`);
  }
}

/** AIの出力を検証して整える */
export function sanitize(jan: string, x: Record<string, unknown>, readUrls: string[]) {
  const warnings: string[] = [];
  const out = {
    found: x.found === true,
    name: str(x.name),
    brand: str(x.brand),
    serving_amount: num(x.serving_amount),
    serving_unit: str(x.serving_unit),
    kcal: num(x.kcal), protein_g: num(x.protein_g), fat_g: num(x.fat_g), carb_g: num(x.carb_g),
    salt_eq_g: num(x.salt_eq_g),
    source_url: httpUrl(x.source_url),
    source_title: str(x.source_title),
    confidence: typeof x.confidence === "number" ? Math.min(1, Math.max(0, x.confidence)) : 0,
    notes: str(x.notes),
    warnings,
  };
  // ナトリウムだけのときは食塩相当量に換算（mg × 2.54 / 1000）
  const sodium = num(x.sodium_mg);
  if (out.salt_eq_g == null && sodium != null) {
    out.salt_eq_g = Math.round(sodium * 2.54 / 100) / 10;
    warnings.push("ナトリウムから食塩相当量を換算しました");
  }
  toPackage(out, x, warnings);
  if (isDenied(out.source_url)) {
    // 使わないよう指示したサイトから読んだ値は捨てる
    return { ...out, found: false, kcal: null, protein_g: null, fat_g: null, carb_g: null, salt_eq_g: null,
      serving_amount: null, serving_unit: null, source_url: null, source_title: null,
      warnings: ["出典が自動取得禁止のサイトだったため、値を使いませんでした"] };
  }
  const janOnPage = str(x.jan_on_page)?.replace(/\D/g, "") ?? null;
  if (janOnPage && janOnPage !== jan) {
    out.confidence = Math.min(out.confidence, 0.3);
    warnings.push(`ページ上のJAN（${janOnPage}）が一致しません`);
  } else if (!janOnPage) {
    warnings.push("ページ上でJANの一致を確認できていません");
  }
  if (out.source_url && readUrls.length && !readUrls.includes(out.source_url)) {
    warnings.push("出典URLは実際に読んだページと一致しないかもしれません");
  }
  const hasValues = out.kcal != null || out.protein_g != null || out.fat_g != null || out.carb_g != null;
  if (!out.name || !hasValues) out.found = false;
  // 値の大きな食い違い（Atwater: P4・F9・C4 kcal/g）を知らせる
  if (out.kcal && out.protein_g != null && out.fat_g != null && out.carb_g != null) {
    const est = out.protein_g * 4 + out.fat_g * 9 + out.carb_g * 4;
    if (Math.abs(est - out.kcal) > Math.max(20, out.kcal * 0.25)) {
      warnings.push(`エネルギーとPFCの値が合いません（PFCから計算すると約${Math.round(est)}kcal）`);
    }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!(await verifyUser(req))) return json({ error: "ログインが必要です" }, 401);

  let jan: string;
  try {
    ({ jan } = await req.json());
  } catch {
    return json({ error: "JSONを読めません" }, 400);
  }
  jan = String(jan ?? "").replace(/\D/g, "");
  // 8桁は UPC-E（チェックデジットの計算が異なる）のこともあるので桁数だけ確かめる
  if (!(validJan(jan) || /^\d{8}$/.test(jan))) return json({ error: "JANコードが正しくありません（桁数かチェックデジットが違います）" }, 400);

  // ページの中身（URL context）＋ JSON 形式の指定を、使える組み合わせから順に試す。
  const attempts = [
    { urlContext: true, schema: true },
    { urlContext: true, schema: false },
    { urlContext: false, schema: false },
  ];
  let model = await getModel(MODEL_KIND);
  let res: Response | null = null;
  for (const opts of attempts) {
    const prompt = buildPrompt(jan, opts.schema);
    res = await callGemini(model, prompt, opts);
    if (res.status === 404) {
      model = await reportFailure(model, MODEL_KIND);
      res = await callGemini(model, prompt, opts);
    }
    if (res.ok) break;
    const body = await res.text();
    console.warn("Gemini error", res.status, JSON.stringify(opts), body.slice(0, 500));
    if (res.status !== 400) break; // 400（組み合わせ非対応など）のときだけ次を試す
  }
  if (!res?.ok) return json({ error: `検索に失敗しました（Gemini ${res?.status}）` }, 502);

  const data = await res.json();
  const cand = data?.candidates?.[0];
  const textOut = (cand?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? "").join("");
  let out: Record<string, unknown>;
  try {
    out = extractJson(textOut);
  } catch {
    console.error("unparsable", textOut.slice(0, 1000));
    return json({ found: false, warnings: ["検索結果を読めませんでした"], sources: [], model });
  }
  const readUrls: string[] = (cand?.urlContextMetadata?.urlMetadata ?? cand?.url_context_metadata?.url_metadata ?? [])
    .filter((m: { urlRetrievalStatus?: string }) => !m.urlRetrievalStatus || m.urlRetrievalStatus.endsWith("SUCCESS"))
    .map((m: { retrievedUrl?: string; retrieved_url?: string }) => m.retrievedUrl ?? m.retrieved_url)
    .filter(Boolean);
  const sources = (cand?.groundingMetadata?.groundingChunks ?? [])
    .map((g: { web?: { uri?: string; title?: string } }) => g.web)
    .filter((w: { uri?: string } | undefined) => w?.uri)
    .map((w: { uri: string; title?: string }) => ({ uri: w.uri, title: w.title ?? null }));

  return json({ ...sanitize(jan, out, readUrls), sources, model });
});
