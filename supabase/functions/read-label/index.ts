/**
 * read-label: 栄養成分表示の写真を Gemini で読み取り、数値を JSON で返す
 *
 * 呼び出し元: PWA（ログイン済みユーザーのみ）
 *   POST { "image": "<base64>", "mimeType": "image/jpeg" }
 *   → { "name", "brand", "serving", "serving_amount", "serving_unit", "kcal", "protein_g", "fat_g", "carb_g", "salt_eq_g", "notes", "model" }
 *
 * シークレット（GitHub Actions のワークフローが設定する）
 *   GEMINI_API_KEY, MODEL_SERVICE_URL, MODEL_SERVICE_TOKEN
 * Gemini の APIキーはここ（サーバー側）だけで使い、ブラウザには渡さない。
 */
import { getModel, reportFailure } from "../_shared/gemini_models.ts";

const MODEL_KIND = "middle";
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const PROMPT = `この画像は日本の食品パッケージの「栄養成分表示」です。表示どおりの数値を読み取ってください。
- serving には「1個（50g）当たり」「100g当たり」など、数値が何あたりかをそのまま書く。
- serving_amount と serving_unit には、serving を数値と単位に分けて入れる。
  例：「100g当たり」→ 100 と "g"、「1個（50g）当たり」→ 1 と "個（50g）"、「1本（200ml）当たり」→ 1 と "本（200ml）"。
- 食塩相当量の表示がなくナトリウムだけのときは salt_eq_g を null にし、sodium_mg にナトリウム量（mg）を入れる。
- 読み取れない項目は null。推測で埋めない。
- 商品名やメーカー名が写っていれば name / brand に入れる。なければ null。
- 気になる点（数値が見切れている、複数の表がある等）は notes に短く書く。`;

const SCHEMA = {
  type: "OBJECT",
  properties: {
    name: { type: "STRING", nullable: true },
    brand: { type: "STRING", nullable: true },
    serving: { type: "STRING", nullable: true },
    serving_amount: { type: "NUMBER", nullable: true },
    serving_unit: { type: "STRING", nullable: true },
    kcal: { type: "NUMBER", nullable: true },
    protein_g: { type: "NUMBER", nullable: true },
    fat_g: { type: "NUMBER", nullable: true },
    carb_g: { type: "NUMBER", nullable: true },
    salt_eq_g: { type: "NUMBER", nullable: true },
    sodium_mg: { type: "NUMBER", nullable: true },
    notes: { type: "STRING", nullable: true },
  },
  required: ["serving", "serving_amount", "serving_unit", "kcal", "protein_g", "fat_g", "carb_g", "salt_eq_g", "sodium_mg"],
};

/** ログイン中のユーザーか確かめる（Supabase Auth に問い合わせる） */
async function verifyUser(req: Request): Promise<boolean> {
  const auth = req.headers.get("Authorization");
  const apikey = req.headers.get("apikey");
  if (!auth?.startsWith("Bearer ") || !apikey) return false;
  const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, {
    headers: { Authorization: auth, apikey },
  });
  return res.ok;
}

async function callGemini(model: string, image: string, mimeType: string) {
  return await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": Deno.env.get("GEMINI_API_KEY") ?? "" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: PROMPT }, { inline_data: { mime_type: mimeType, data: image } }] }],
      generationConfig: { responseMimeType: "application/json", responseSchema: SCHEMA, temperature: 0 },
    }),
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!(await verifyUser(req))) return json({ error: "ログインが必要です" }, 401);

  let image: string, mimeType: string;
  try {
    ({ image, mimeType = "image/jpeg" } = await req.json());
  } catch {
    return json({ error: "JSONを読めません" }, 400);
  }
  if (!image || image.length * 0.75 > MAX_IMAGE_BYTES) return json({ error: "画像がないか、大きすぎます" }, 400);

  let model = await getModel(MODEL_KIND);
  let res = await callGemini(model, image, mimeType);
  if (res.status === 404) {
    model = await reportFailure(model, MODEL_KIND);
    res = await callGemini(model, image, mimeType);
  }
  if (!res.ok) {
    console.error("Gemini error", res.status, await res.text());
    return json({ error: `読み取りに失敗しました（Gemini ${res.status}）` }, 502);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  let out: Record<string, unknown>;
  try {
    out = JSON.parse(text);
  } catch {
    return json({ error: "読み取り結果を解釈できませんでした" }, 502);
  }
  // ナトリウムだけ表示されている場合は食塩相当量に換算（mg × 2.54 ÷ 1000）
  if (out.salt_eq_g == null && typeof out.sodium_mg === "number") {
    out.salt_eq_g = Math.round(out.sodium_mg * 2.54) / 1000;
    out.notes = [out.notes, "ナトリウム量から食塩相当量を換算"].filter(Boolean).join(" / ");
  }
  return json({ ...out, model });
});
