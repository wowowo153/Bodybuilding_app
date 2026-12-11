/**
 * parse-meal: 「マックのチーズバーガーを食べた」「家でカレーライスとサラダ」のような文章を
 * Gemini で品目に分け、量と1人前（1単位）あたりの栄養値を推定して JSON で返す。
 * 保存はしない（画面で確認・修正してから PWA が保存する）。
 *
 * 呼び出し元: PWA（ログイン済みユーザーのみ）
 *   POST { "text": "家でカレーライスとサラダを食べた" }
 *   → { "items": [...], "sources": [{ "uri", "title" }], "model", "search": true|false }
 *
 * 照合の優先順位
 *   1. 登録済みの料理クラス（dish_classes）・商品（products）に当てはまれば、その id を返す
 *   2. チェーン店のメニューは、公式の栄養成分を Google 検索で調べる（見つかれば basis = "official"）
 *   3. それ以外（家庭料理など）は一般的な1人前の値で推定する（basis = "estimate"）
 *
 * 候補の読み出しは、呼び出したユーザーのトークンで REST API を使う（RLS がそのまま効く）。
 * シークレット: GEMINI_API_KEY, MODEL_SERVICE_URL, MODEL_SERVICE_TOKEN
 */
import { getModel, reportFailure } from "../_shared/gemini_models.ts";

const MODEL_KIND = "middle";
const MAX_TEXT = 1000;
const MAX_CANDIDATES = 300;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const ITEM_PROPS = {
  name: { type: "STRING" },                    // 品目名（例: チーズバーガー）
  said: { type: "STRING", nullable: true },    // 文章中の言い方
  kind: { type: "STRING", enum: ["home", "chain", "restaurant", "packaged", "other"] },
  venue: { type: "STRING", nullable: true },   // 店名（正式名。例: マクドナルド）
  match_type: { type: "STRING", enum: ["class", "product", "none"] },
  match_id: { type: "STRING", nullable: true },
  category_code: { type: "STRING", nullable: true },
  unit_label: { type: "STRING" },              // 栄養値の単位（例: 1人前 / 1個）
  quantity: { type: "NUMBER" },                // unit_label の何倍食べたか
  kcal: { type: "NUMBER", nullable: true },    // 以下は unit_label あたり
  protein_g: { type: "NUMBER", nullable: true },
  fat_g: { type: "NUMBER", nullable: true },
  carb_g: { type: "NUMBER", nullable: true },
  salt_eq_g: { type: "NUMBER", nullable: true },
  basis: { type: "STRING", enum: ["official", "estimate"] },
  confidence: { type: "NUMBER" },
  source_url: { type: "STRING", nullable: true },
  notes: { type: "STRING", nullable: true },
};
const SCHEMA = {
  type: "OBJECT",
  properties: {
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: ITEM_PROPS,
        required: ["name", "kind", "match_type", "unit_label", "quantity", "kcal", "protein_g", "fat_g", "carb_g",
          "salt_eq_g", "basis", "confidence"],
      },
    },
    notes: { type: "STRING", nullable: true },
  },
  required: ["items"],
};

type Candidates = {
  classes: { id: string; name: string; aliases: string[]; kind: string; venue: string | null; unit_label: string }[];
  products: { id: string; name: string; brand: string | null; serving_amount: number | null; serving_unit: string | null; serving: string | null }[];
  categories: { id: string; code: string; name: string; parent: string | null }[];
};

function buildPrompt(text: string, c: Candidates, withSearch: boolean) {
  const classes = c.classes.map((x) =>
    `- id=${x.id} | ${x.name}${x.aliases.length ? `（別名: ${x.aliases.join("、")}）` : ""}` +
    `${x.venue ? ` | 店: ${x.venue}` : ""} | ${x.kind} | 単位: ${x.unit_label}`).join("\n") || "（なし）";
  const products = c.products.map((x) =>
    `- id=${x.id} | ${x.name}${x.brand ? `（${x.brand}）` : ""} | 単位: ${
      x.serving_amount ? `${x.serving_amount}${x.serving_unit ?? ""}` : (x.serving ?? "1単位")}`).join("\n") || "（なし）";
  const cats = c.categories.map((x) => `- ${x.code}: ${x.parent ? x.parent + "／" : ""}${x.name}`).join("\n");
  return `あなたは日本の食事記録を手伝う管理栄養士です。利用者が食べたものを書いた文章を、品目ごとに分けてください。

## 文章
${text}

## 手順
1. 文章を品目に分ける。「カレーライスとサラダ」なら2品。セット（例: バーガーのセット）は中身ごとに分ける。
   飲み物も品目に含める（水・お茶など0kcalのものは除く）。食べていない物（「〜は残した」など）は除く。
2. 各品目について、下の「登録済みの料理クラス」「登録済みの商品」に同じ物があれば最優先で使う。
   - 当てはまる料理クラスがあれば match_type="class"、match_id にその id。
   - 当てはまる商品があれば match_type="product"、match_id にその id。unit_label はその商品の単位、quantity はその単位の何倍か。
   - 名前が似ていても別の物（店が違う、料理が違う）なら使わない。当てはまらなければ match_type="none"、match_id=null。
   - 登録済みに当てはまったときも、栄養値は分かる範囲で入れる（画面では登録済みの値を使う）。
3. 当てはまらない品目は、unit_label あたりの栄養値（エネルギー kcal・たんぱく質 g・脂質 g・炭水化物 g・食塩相当量 g）を入れる。
   - kind: 家で作った物=home、チェーン店=chain、個人店などの外食=restaurant、市販の包装食品=packaged、それ以外=other。
   - チェーン店（マクドナルド、吉野家、スターバックス、コンビニの商品など）は、${withSearch
    ? "Google 検索で公式サイトの栄養成分表を調べ、その値を使う。公式の値を使ったら basis=\"official\"、source_url に参照したページの URL。"
    : "公式の栄養成分を知っていればその値を使い basis=\"official\"。確かでなければ推定して basis=\"estimate\"。"}
     venue には店の正式名（例: 「マック」→「マクドナルド」）を入れる。
   - 家庭料理は、日本の一般的な家庭の1人前（大人・普通盛り）の値で推定し、basis="estimate"。unit_label="1人前"。
     ごはんの量など、文章に書かれていない部分は一般的な量とし、notes に前提を短く書く（例: ごはん200gとして）。
   - 「大盛り」「半分」「2個」などは quantity で表す（大盛り≒1.5、半分=0.5、2個=2）。栄養値は1単位あたりのまま。
4. category_code には下の分類から最も近いコードを1つ入れる（外食は B.*、家の食事は C.*）。
5. confidence は 0〜1（その品目の栄養値にどれだけ自信があるか）。
6. 数値は小数第1位まで。分からない値も推定で埋める（null にしない）。ただし食塩相当量は塩分を含まない物なら0。

## 登録済みの料理クラス
${classes}

## 登録済みの商品（市販品）
${products}

## 分類
${cats}
${withSearch ? `
## 出力
次の形の JSON だけを出力する（前後に説明や \`\`\` を付けない）。
{"items":[{"name":"","said":"","kind":"home","venue":null,"match_type":"none","match_id":null,"category_code":"C.main.grill",
"unit_label":"1人前","quantity":1,"kcal":0,"protein_g":0,"fat_g":0,"carb_g":0,"salt_eq_g":0,
"basis":"estimate","confidence":0.5,"source_url":null,"notes":null}],"notes":null}` : ""}`;
}

/** ログイン中のユーザーか確かめる（Supabase Auth に問い合わせる） */
async function verifyUser(req: Request): Promise<boolean> {
  const auth = req.headers.get("Authorization");
  const apikey = req.headers.get("apikey");
  if (!auth?.startsWith("Bearer ") || !apikey) return false;
  const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, { headers: { Authorization: auth, apikey } });
  return res.ok;
}

/** 呼び出したユーザーの権限で、照合の候補を読む */
async function loadCandidates(req: Request): Promise<Candidates> {
  const base = `${Deno.env.get("SUPABASE_URL")}/rest/v1`;
  const headers = { Authorization: req.headers.get("Authorization")!, apikey: req.headers.get("apikey")! };
  const get = async (path: string) => {
    const res = await fetch(`${base}/${path}`, { headers });
    if (!res.ok) throw new Error(`候補の読み込みに失敗（${res.status}）: ${await res.text()}`);
    return await res.json();
  };
  const [classes, products, tax] = await Promise.all([
    get(`dish_classes?select=id,name,aliases,kind,venue,unit_label&archived=eq.false&order=updated_at.desc&limit=${MAX_CANDIDATES}`),
    get(`products?select=id,name,brand,serving_amount,serving_unit,serving&order=updated_at.desc&limit=${MAX_CANDIDATES}`),
    get("dish_taxonomy?select=id,code,name,parent_id,rep_kcal&version=eq.1&order=sort_order"),
  ]);
  const byId = new Map(tax.map((t: { id: string; name: string }) => [t.id, t.name]));
  const categories = tax
    .filter((t: { rep_kcal: number | null }) => t.rep_kcal != null) // 代表値を持つ末端の分類だけ
    .map((t: { id: string; code: string; name: string; parent_id: string | null }) => ({
      id: t.id, code: t.code, name: t.name, parent: t.parent_id ? (byId.get(t.parent_id) as string) ?? null : null,
    }));
  return { classes, products, categories };
}

async function callGemini(model: string, prompt: string, opts: { search: boolean; schema: boolean }) {
  const generationConfig: Record<string, unknown> = { temperature: 0.2 };
  if (opts.schema) Object.assign(generationConfig, { responseMimeType: "application/json", responseSchema: SCHEMA });
  return await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": Deno.env.get("GEMINI_API_KEY") ?? "" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      ...(opts.search && { tools: [{ google_search: {} }] }),
      generationConfig,
    }),
  });
}

/** 文章中の JSON を取り出す（```json で囲まれていても読む） */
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

/** AIの出力を検証して整える（id は候補にあるものだけ通す） */
function sanitize(items: unknown[], c: Candidates) {
  const classIds = new Set(c.classes.map((x) => x.id));
  const productIds = new Set(c.products.map((x) => x.id));
  const catByCode = new Map(c.categories.map((x) => [x.code, x.id]));
  const kinds = ["home", "chain", "restaurant", "packaged", "other"];
  return items.filter((x) => x && typeof x === "object").map((raw) => {
    const x = raw as Record<string, unknown>;
    let matchType = x.match_type === "class" || x.match_type === "product" ? x.match_type : "none";
    let matchId = str(x.match_id);
    if (matchType === "class" && !classIds.has(matchId!)) matchType = "none";
    if (matchType === "product" && !productIds.has(matchId!)) matchType = "none";
    if (matchType === "none") matchId = null;
    const kind = kinds.includes(x.kind as string) ? x.kind as string : "other";
    const code = str(x.category_code);
    const quantity = num(x.quantity);
    const confidence = typeof x.confidence === "number" ? Math.min(1, Math.max(0, x.confidence)) : null;
    return {
      name: str(x.name) ?? "（名前なし）",
      said: str(x.said),
      kind,
      venue: str(x.venue),
      match_type: matchType,
      match_id: matchId,
      category_code: code && catByCode.has(code) ? code : null,
      category_id: code ? catByCode.get(code) ?? null : null,
      unit_label: str(x.unit_label) ?? "1人前",
      quantity: quantity && quantity > 0 ? quantity : 1,
      kcal: num(x.kcal), protein_g: num(x.protein_g), fat_g: num(x.fat_g), carb_g: num(x.carb_g), salt_eq_g: num(x.salt_eq_g),
      basis: x.basis === "official" ? "official" : "estimate",
      confidence,
      source_url: str(x.source_url)?.match(/^https?:\/\//) ? str(x.source_url) : null,
      notes: str(x.notes),
    };
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!(await verifyUser(req))) return json({ error: "ログインが必要です" }, 401);

  let text: string;
  try {
    ({ text } = await req.json());
  } catch {
    return json({ error: "JSONを読めません" }, 400);
  }
  text = String(text ?? "").trim();
  if (!text) return json({ error: "食べた内容を入れてください" }, 400);
  if (text.length > MAX_TEXT) return json({ error: `${MAX_TEXT}文字以内にしてください` }, 400);

  let candidates: Candidates;
  try {
    candidates = await loadCandidates(req);
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message }, 500);
  }

  // Google 検索（チェーン店の公式値を調べる）＋ JSON 形式の指定を、使えるモデルから順に試す。
  // モデルによっては検索と JSON 形式の指定を同時に使えないので、そのときは片方ずつにする。
  const attempts = [
    { search: true, schema: true },
    { search: true, schema: false },
    { search: false, schema: true },
  ];
  let model = await getModel(MODEL_KIND);
  let res: Response | null = null, used = attempts[0];
  for (const opts of attempts) {
    used = opts;
    const prompt = buildPrompt(text, candidates, opts.search);
    res = await callGemini(model, prompt, opts);
    if (res.status === 404) {
      model = await reportFailure(model, MODEL_KIND);
      res = await callGemini(model, prompt, opts);
    }
    if (res.ok) break;
    const body = await res.text();
    console.warn("Gemini error", res.status, JSON.stringify(opts), body.slice(0, 500));
    if (res.status !== 400) break; // 400（組み合わせ非対応など）のときだけ次の組み合わせを試す
  }
  if (!res?.ok) return json({ error: `解析に失敗しました（Gemini ${res?.status}）` }, 502);

  const data = await res.json();
  const cand = data?.candidates?.[0];
  const text_out = (cand?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? "").join("");
  let out: Record<string, unknown>;
  try {
    out = extractJson(text_out);
  } catch {
    console.error("unparsable", text_out.slice(0, 1000));
    return json({ error: "解析結果を読めませんでした。もう一度試すか、言い方を変えてください" }, 502);
  }
  const sources = (cand?.groundingMetadata?.groundingChunks ?? [])
    .map((g: { web?: { uri?: string; title?: string } }) => g.web)
    .filter((w: { uri?: string } | undefined) => w?.uri)
    .map((w: { uri: string; title?: string }) => ({ uri: w.uri, title: w.title ?? null }));

  return json({
    items: sanitize(Array.isArray(out.items) ? out.items : [], candidates),
    notes: str(out.notes),
    sources,
    model,
    search: used.search,
  });
});
