/**
 * Geminiモデル選定サービスの利用側（Supabase Edge Function / Deno 用）
 * analysis/gemini_models.py と同じ考え方を TypeScript に移したもの。
 *
 * 環境変数（Edge Function のシークレット）
 *   MODEL_SERVICE_URL   : 選定サービスのWebアプリURL（/exec で終わる）
 *   MODEL_SERVICE_TOKEN : 選定サービスの ACCESS_TOKEN と同じ値
 *
 * 使い方
 *   let model = await getModel("middle");           // "low" / "middle" / "high"
 *   ...呼び出しが404なら...
 *   model = await reportFailure(model, "middle");    // 代わりに使うモデル名
 *
 * 取得結果は6時間キャッシュする（関数のインスタンスが生きている間のメモリ上）。
 * サービスに接続できないときは、最後に取得できた値、それもなければ *-latest の別名を使う。
 * 404を報告したモデルは、サービス側で選び直されるまで別名に置き換えて使う。
 */

const CACHE_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 60 * 1000;
export const FALLBACKS: Record<string, string> = {
  low: "gemini-flash-lite-latest",
  middle: "gemini-flash-latest",
  high: "gemini-pro-latest",
};

let cache: { fetchedAt: number; models: Record<string, string> } = { fetchedAt: 0, models: {} };

async function fetchModels(params: Record<string, string>): Promise<Record<string, string>> {
  const url = Deno.env.get("MODEL_SERVICE_URL");
  const token = Deno.env.get("MODEL_SERVICE_TOKEN");
  if (!url || !token) throw new Error("MODEL_SERVICE_URL / MODEL_SERVICE_TOKEN が未設定です");
  const query = new URLSearchParams({ ...params, token });
  const res = await fetch(`${url}?${query}`, { signal: AbortSignal.timeout(TIMEOUT_MS) }); // GASのリダイレクトは自動でたどる
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json(); // 公開設定の誤りでログイン画面が返ると、ここで失敗する
  if (data.error) throw new Error(data.error);
  const models: Record<string, string> = {};
  for (const [kind, v] of Object.entries(data)) {
    const model = (v as { model?: string })?.model;
    if (model) models[kind] = model;
  }
  return models;
}

/** 種類（"low" / "middle" / "high"）に対応するモデル名を返す */
export async function getModel(kind: string): Promise<string> {
  kind = kind.toLowerCase();
  if (cache.models[kind] && Date.now() - cache.fetchedAt < CACHE_MS) return cache.models[kind];
  try {
    cache = { fetchedAt: Date.now(), models: await fetchModels({}) };
  } catch (e) { // 接続できなければ、古いキャッシュか別名で動かす
    console.warn("モデル選定サービスに接続できません:", (e as Error).message);
  }
  const model = cache.models[kind] || FALLBACKS[kind];
  if (!model) throw new Error(`種類「${kind}」のモデルが設定されていません`);
  return model;
}

/** モデルが使えなかった（404など）ことを報告し、代わりに使うモデル名を返す */
export async function reportFailure(model: string, kind: string): Promise<string> {
  kind = kind.toLowerCase();
  let models: Record<string, string>;
  try {
    models = await fetchModels({ action: "report", model });
  } catch (e) {
    console.warn("モデル選定サービスへの報告に失敗:", (e as Error).message);
    cache = { fetchedAt: 0, models: {} };
    return FALLBACKS[kind] ?? model;
  }
  // サービス側は自動で切り替えないので、選び直されるまでは別名（*-latest）を使う
  for (const k of Object.keys(models)) {
    if (models[k] === model && FALLBACKS[k]) models[k] = FALLBACKS[k];
  }
  cache = { fetchedAt: Date.now(), models };
  const next = models[kind];
  return next && next !== model ? next : (FALLBACKS[kind] ?? model);
}
