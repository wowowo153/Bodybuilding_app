// ボディメイク記録 PWA（ビルド不要の素の JavaScript）
// 接続先は config.js（GitHub Actions が Secrets から生成）で設定する。
// ブラウザに置くのは Supabase の publishable キーだけ。データは RLS で守られる。
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm";
import { calcTargets, compare, ACTIVITY_LABEL, GOAL_LABEL } from "./targets.js";

const cfg = window.APP_CONFIG || {};
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

if (!cfg.supabaseUrl || !cfg.supabaseKey) {
  document.body.innerHTML = "<p style='padding:1em'>config.js が設定されていません（README を参照）。</p>";
  throw new Error("config missing");
}
const sb = createClient(cfg.supabaseUrl, cfg.supabaseKey, {
  auth: { persistSession: true, autoRefreshToken: true },
});

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

// ---------------------------------------------------------------- 共通
const DAY_START_HOUR = 4; // DB の public.local_day() と同じ区切り
function nowLocalInput(date = new Date()) {
  const d = new Date(date);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}
const inputToIso = (v) => (v ? new Date(v) : new Date()).toISOString();
const fmtTime = (iso) =>
  new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const r1 = (x) => (x == null ? "–" : (Math.round(x * 10) / 10).toLocaleString("ja-JP"));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let toastTimer;
function toast(msg, undo) {
  const t = $("#toast");
  t.innerHTML = esc(msg) + (undo ? ' <button class="link">取り消す</button>' : "");
  t.hidden = false;
  if (undo) $("button", t).onclick = async () => { t.hidden = true; await undo(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 5000);
}
function fail(e) {
  console.error(e);
  toast("エラー: " + (e?.message || e));
}
function chipValue(container) {
  return $(".on", container)?.dataset;
}
function bindChips(container, onChange) {
  container.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    $$("button", container).forEach((x) => x.classList.toggle("on", x === b));
    onChange?.(b.dataset);
  });
}

// ---------------------------------------------------------------- ログイン
async function showByAuth() {
  const { data } = await sb.auth.getSession();
  const loggedIn = !!data.session;
  $("#login").hidden = loggedIn;
  $("#app").hidden = !loggedIn;
  if (loggedIn) await init();
}
$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const { error } = await sb.auth.signInWithPassword({ email: f.get("email"), password: f.get("password") });
  $("#login-error").textContent = error ? "ログインできませんでした: " + error.message : "";
  if (!error) showByAuth();
});
$("#logout").onclick = async () => { await sb.auth.signOut(); location.reload(); };

// ---------------------------------------------------------------- タブ
$(".tabbar").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  $$(".tabbar button").forEach((x) => x.classList.toggle("on", x === b));
  $$(".tab").forEach((s) => (s.hidden = s.id !== "tab-" + b.dataset.tab));
  if (b.dataset.tab === "history") loadHistory();
  if (b.dataset.tab === "body") loadBody();
  if (b.dataset.tab === "nutrition") loadNutrition();
  if (b.dataset.tab === "foods") { renderFoodProducts(); renderFoodMenus(); loadDishClasses().catch(fail); }
});
bindChips($("#tier-seg"), ({ tier }) => {
  $$(".tier-panel").forEach((p) => (p.hidden = p.id !== "tier-" + tier));
});

let initialized = false;
async function init() {
  const d = new Date(Date.now() - DAY_START_HOUR * 3600e3);
  $("#today-label").textContent = d.toLocaleDateString("ja-JP", { month: "long", day: "numeric", weekday: "short" }) + "の記録";
  $("#meal-time").value = nowLocalInput();
  $$("#tab-body input[type=datetime-local]").forEach((i) => (i.value = nowLocalInput()));
  if (initialized) return;
  initialized = true;
  await Promise.all([loadQuickLists(), loadProducts(), loadTaxonomy().then(() => loadVenues()), loadDishClasses()]).catch(fail);
}
// アプリに戻ってきたら時刻を今に合わせる
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !$("#app").hidden) {
    $("#meal-time").value = nowLocalInput();
    $$("#tab-body input[type=datetime-local]").forEach((i) => (i.value = nowLocalInput()));
  }
});

// 記録を1件入れ、取り消し用の関数を返す
async function insertEvent(row, classification) {
  const { data, error } = await sb.from("intake_events").insert(row).select("id").single();
  if (error) throw error;
  if (classification) {
    const { error: e2 } = await sb.from("classifications").insert({ classifier: "manual", ...classification, event_id: data.id });
    if (e2) throw e2;
  }
  return async () => {
    const { error } = await sb.from("intake_events").delete().eq("id", data.id);
    if (error) fail(error); else { toast("取り消しました"); loadQuickLists(); }
  };
}

// ================================================================ 区分A（商品マスタ）
// 商品は「serving_amount serving_unit 当たり」の栄養値を持つ。
// 記録では「その単位の何倍食べたか」を quantity に入れる（既定 1）。
let products = [];          // 登録済みの商品（検索は手元で行う。1人分なので全件読んでも軽い）
const productCache = new Map();
const PRODUCT_COLS = "id,jan,name,brand,serving,serving_amount,serving_unit,kcal,protein_g,fat_g,carb_g,salt_eq_g,source,source_url,verified,raw,updated_at";

// 検索用に表記ゆれ（全角・半角、大文字・小文字、ひらがな・カタカナ）をそろえる
const norm = (s) => String(s ?? "").normalize("NFKC").toLowerCase()
  .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60)).replace(/\s+/g, "");
function servingText(p) {
  if (p.serving_amount) return `${+p.serving_amount}${p.serving_unit || ""}`;
  return (p.serving || "").replace(/(当たり|あたり|当り)$/, "") || "1単位";
}
function productLi(p, extra = "", action = "記録") {
  return `<li data-id="${p.id}"><span class="grow">${esc(p.name)}${p.brand ? `<small>${esc(p.brand)}</small>` : ""}` +
    `<small>${esc(servingText(p))}当たり ${r1(p.kcal)}kcal P${r1(p.protein_g)} 塩${r1(p.salt_eq_g)}g${extra}</small></span>` +
    `<button class="${action === "記録" ? "primary " : ""}small">${action}</button></li>`;
}
async function loadProducts() {
  const { data, error } = await sb.from("products").select(PRODUCT_COLS).order("updated_at", { ascending: false }).limit(5000);
  if (error) throw error;
  products = data;
  products.forEach((p) => productCache.set(p.id, p));
  renderProductSearch();
  renderFoodProducts();
}
function searchProducts(q) {
  const n = norm(q);
  if (!n) return products;
  const digits = /^\d+$/.test(n);
  return products.filter((p) =>
    (digits && p.jan?.includes(n)) || norm(p.name).includes(n) || norm(p.brand).includes(n));
}

// ---- 記録ダイアログ（何単位食べたか）
let recordTarget = null;
function openRecordDialog(p) {
  recordTarget = p;
  const f = $("#record-form");
  f.units.value = "1";
  $("#record-name").textContent = p.name;
  $("#record-per").textContent = `1単位 = ${servingText(p)}（${r1(p.kcal)} kcal）`;
  $("#record-unit").textContent = `単位（1単位 = ${servingText(p)}）`;
  updateRecordTotal();
  $("#record-dialog").showModal();
}
function updateRecordTotal() {
  const p = recordTarget, u = parseFloat($("#record-form").units.value);
  $$("#record-chips button").forEach((b) => b.classList.toggle("on", parseFloat(b.dataset.v) === u));
  if (!p || !(u > 0)) return ($("#record-total").textContent = "");
  const m = (x) => (x == null ? "–" : r1(x * u));
  $("#record-total").textContent = `合計 ${m(p.kcal)} kcal ・ P ${m(p.protein_g)}g ・ F ${m(p.fat_g)}g ・ C ${m(p.carb_g)}g ・ 塩 ${m(p.salt_eq_g)}g`;
}
$("#record-form").units.addEventListener("input", updateRecordTotal);
$("#record-chips").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  $("#record-form").units.value = b.dataset.v;
  updateRecordTotal();
});
$("#record-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const action = e.submitter?.value;
  const p = recordTarget;
  if (action === "edit") { $("#record-dialog").close(); return openProductDialog(p, { mode: "edit" }); }
  if (action !== "save") return $("#record-dialog").close();
  if (!e.target.reportValidity()) return;
  const qty = parseFloat(e.target.units.value);
  try {
    const undo = await insertEvent({ tier: "A", product_id: p.id, quantity: qty, eaten_at: inputToIso($("#meal-time").value) });
    $("#record-dialog").close();
    toast(`${p.name} ×${r1(qty)}（${servingText(p)}単位）を記録しました`, undo);
    loadQuickLists();
  } catch (err) { fail(err); }
});

function wireProductList(ul, onPick) {
  ul.addEventListener("click", (e) => {
    const li = e.target.closest("li[data-id]");
    if (li) onPick(productCache.get(li.dataset.id));
  });
}
["#frequent", "#recent", "#search-results"].forEach((s) => wireProductList($(s), openRecordDialog));

async function loadQuickLists() {
  const since = new Date(Date.now() - 60 * 86400e3).toISOString();
  const { data, error } = await sb
    .from("intake_events")
    .select(`eaten_at, product:products(${PRODUCT_COLS})`)
    .eq("tier", "A").gte("eaten_at", since).order("eaten_at", { ascending: false }).limit(500);
  if (error) return fail(error);
  const counts = new Map(), recent = [];
  for (const r of data) {
    if (!r.product) continue;
    productCache.set(r.product.id, r.product);
    counts.set(r.product.id, (counts.get(r.product.id) || 0) + 1);
    if (!recent.includes(r.product.id)) recent.push(r.product.id);
  }
  const frequent = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id]) => id);
  $("#frequent").innerHTML = frequent.map((id) => productLi(productCache.get(id), ` ・${counts.get(id)}回`)).join("") || "<li class='sub'>まだありません</li>";
  $("#recent").innerHTML = recent.slice(0, 8).map((id) => productLi(productCache.get(id))).join("") || "<li class='sub'>まだありません</li>";
}

// 食事タブの検索：入力があるときだけ結果を出す
function renderProductSearch() {
  const q = $("#product-search").value.trim();
  $("#quick-lists").hidden = !!q;
  if (!q) return ($("#search-results").innerHTML = "");
  const hits = searchProducts(q).slice(0, 30);
  $("#search-results").innerHTML = hits.map((p) => productLi(p)).join("") ||
    `<li class='sub'>見つかりません。<button class="link" id="search-new">「${esc(q)}」を新しく登録</button></li>`;
}
$("#product-search").addEventListener("input", renderProductSearch);
$("#search-results").addEventListener("click", (e) => {
  if (e.target.id !== "search-new") return;
  const q = $("#product-search").value.trim();
  openProductDialog(/^\d{8,14}$/.test(q) ? { jan: q } : { name: q }, { mode: "record" });
});

// 食品タブ：登録済みの一覧（編集・削除）
function renderFoodProducts() {
  const q = $("#f-product-search").value.trim();
  const hits = searchProducts(q);
  $("#f-product-count").textContent = `登録済み ${products.length} 件` + (q ? `（該当 ${hits.length} 件）` : "");
  $("#f-products").innerHTML = hits.slice(0, 100).map((p) => productLi(p, p.jan ? ` ・JAN ${esc(p.jan)}` : "", "編集")).join("") ||
    "<li class='sub'>まだありません</li>";
}
$("#f-product-search").addEventListener("input", renderFoodProducts);
wireProductList($("#f-products"), (p) => openProductDialog(p, { mode: "edit" }));

// ---------------------------------------------------------------- JANスキャン
// 食事タブから読んだら「記録」、食品タブから読んだら「登録だけ」
let scanStream, scanLoop, scanMode = "record";
async function getDetector() {
  const formats = ["ean_13", "ean_8", "upc_a", "upc_e"];
  if ("BarcodeDetector" in window) {
    const supported = await window.BarcodeDetector.getSupportedFormats();
    if (formats.some((f) => supported.includes(f))) return new window.BarcodeDetector({ formats });
  }
  // iPhone など標準で使えないブラウザ向け（zxing-wasm を使う代替実装）
  const { BarcodeDetector } = await import("https://cdn.jsdelivr.net/npm/barcode-detector@3.2.5/dist/es/ponyfill.js/+esm");
  return new BarcodeDetector({ formats });
}
async function startScan(mode) {
  scanMode = mode;
  const dlg = $("#scan-dialog");
  $("#scan-manual").value = "";
  $("#scan-status").textContent = "カメラを起動しています…";
  dlg.showModal();
  try {
    const detector = await getDetector();
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
    const video = $("#scan-video");
    video.srcObject = scanStream;
    await video.play();
    $("#scan-status").textContent = "バーコードを枠に入れてください";
    const tick = async () => {
      if (!scanStream) return;
      try {
        const codes = await detector.detect(video);
        if (codes.length) return onJan(codes[0].rawValue);
      } catch { /* 次のフレームで再試行 */ }
      scanLoop = setTimeout(tick, 200);
    };
    tick();
  } catch (e) {
    $("#scan-status").textContent = "カメラを使えません。JANを手入力してください（" + e.message + "）";
  }
}
$("#scan-btn").onclick = () => startScan("record");
$("#f-scan-btn").onclick = () => startScan("register");
function stopScan() {
  clearTimeout(scanLoop);
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
  $("#scan-dialog").close();
}
$("#scan-close").onclick = stopScan;
$("#scan-dialog").addEventListener("cancel", stopScan);
$("#scan-manual-go").onclick = () => {
  const v = $("#scan-manual").value.trim();
  if (/^\d{8,14}$/.test(v)) onJan(v); else $("#scan-status").textContent = "8〜14桁の数字を入れてください";
};

async function onJan(jan) {
  stopScan();
  try {
    const { data, error } = await sb.from("products").select(PRODUCT_COLS).eq("jan", jan).maybeSingle();
    if (error) throw error;
    if (data) {
      productCache.set(data.id, data);
      if (scanMode === "record") return openRecordDialog(data);
      openProductDialog(data, { mode: "edit" });
      $("#product-hint").textContent = `JAN ${jan} は登録済みです。必要なら直して保存してください。`;
      return;
    }
    openProductDialog({ jan }, { mode: scanMode });
    // AI に Web を調べさせる（外部DBは 100g 当たりの値しか持たないことが多いので使わない）
    await lookupJanWithAI(jan);
  } catch (e) { fail(e); }
}
// 調べている間に別の商品を開いた・手で入力した場合に、結果で上書きしないための確認
function janStatus(html, cls = "") {
  const box = $("#jan-ai");
  box.className = "ai-box " + cls;
  box.innerHTML = html;
  box.hidden = false;
}
const stillEditing = (jan) => $("#product-dialog").open && $("#product-form").jan.value.trim() === jan;

// 未登録の JAN: AI が JAN でメーカー公式・小売の商品ページを調べて栄養成分を読み取る。
//   値は「1袋」「1本」など実際に食べる単位で返る（100g当たりの表示は、1回で食べきる商品なら内容量で換算済み）。
//   読み取りミスがありうるので、空欄だけ埋めて出典と注意点を見せ、人が確認してから登録する。
async function lookupJanWithAI(jan) {
  const show = janStatus;
  show("JANで Web を調べています…（20秒ほどかかります）");
  try {
    const { data, error } = await sb.functions.invoke("lookup-jan", { body: { jan } });
    if (error) {
      let msg = error.message;
      try { msg = (await error.context.json()).error || msg; } catch { /* そのまま */ }
      throw new Error(msg);
    }
    if (!stillEditing(jan)) return;
    if (!data.found) {
      show("Web で栄養成分を見つけられませんでした。栄養成分表示を撮影して読み取るか、手で入力してください。" +
        (data.warnings?.length ? `<br>${data.warnings.map(esc).join("<br>")}` : ""));
      return;
    }
    const f = $("#product-form");
    const filled = [];
    for (const k of ["name", "brand", "serving_amount", "serving_unit", "kcal", "protein_g", "fat_g", "carb_g", "salt_eq_g"]) {
      if (data[k] != null && f[k].value === "") { f[k].value = data[k]; filled.push(k); }
    }
    if (filled.some((k) => NUTRI_FIELDS.includes(k))) {
      f.dataset.source = "web_jan";
      f.dataset.sourceUrl = data.source_url || "";
      f.dataset.raw = JSON.stringify({ jan_lookup: { ...data, filled } });
    }
    const src = data.source_url
      ? `出典: <a href="${esc(data.source_url)}" target="_blank" rel="noopener">${esc(data.source_title || new URL(data.source_url).hostname)}</a>`
      : "出典URLは取れませんでした";
    const conf = data.confidence != null ? `（確からしさ ${Math.round(data.confidence * 100)}%）` : "";
    const notes = [...(data.warnings || []), ...(data.notes ? [data.notes] : [])];
    show(`<b>AIが Web で調べた値を入れました${conf}。</b>読み取りミスがありえます。出典ページやパッケージの表示と見比べ、直してから登録してください。<br>${src}` +
      (notes.length ? `<ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""),
    data.confidence < 0.6 || data.warnings?.length ? "warn" : "");
  } catch (e) {
    if (stillEditing(jan)) show("Web での検索に失敗しました: " + esc(e.message) + "。撮影するか手で入力してください。");
  }
}
const NUTRI_FIELDS = ["serving_amount", "serving_unit", "kcal", "protein_g", "fat_g", "carb_g", "salt_eq_g"];

// ---------------------------------------------------------------- 商品の登録・編集
//   mode: "record"   … 登録したあと、そのまま記録ダイアログへ（食事タブ）
//         "register" … 登録だけ（食品タブ）
//         "edit"     … 既存の商品を直す
let productMode = "register", editingId = null;
const PRODUCT_FIELDS = ["jan", "name", "brand", "serving_amount", "serving_unit", "kcal", "protein_g", "fat_g", "carb_g", "salt_eq_g"];
function openProductDialog(values = {}, { mode = "register" } = {}) {
  productMode = mode;
  editingId = mode === "edit" ? values.id : null;
  const f = $("#product-form");
  f.reset();
  f.dataset.source = values.source || "";
  f.dataset.raw = JSON.stringify(values.raw || {});
  f.dataset.sourceUrl = values.source_url || "";
  const box = $("#jan-ai");
  box.hidden = !values.source_url;
  box.className = "ai-box";
  box.innerHTML = values.source_url
    ? `出典: <a href="${esc(values.source_url)}" target="_blank" rel="noopener">${esc(values.source_url)}</a>` : "";
  for (const k of PRODUCT_FIELDS) if (values[k] != null) f[k].value = values[k];
  // 旧形式（文字列だけ）の単位が残っていれば、単位欄の候補として出す
  if (mode === "edit" && !values.serving_amount && values.serving) f.serving_unit.value = values.serving;
  $("#product-title").textContent = mode === "edit" ? "商品を編集" : "商品を登録";
  $("#product-save").textContent = mode === "record" ? "登録して記録へ" : mode === "edit" ? "保存" : "登録";
  $("#product-delete").hidden = mode !== "edit";
  $("#product-hint").textContent = mode !== "edit" && values.jan ? `JAN ${values.jan} は未登録です。` : "";
  $("#ocr-status").textContent = "";
  $("#product-dialog").showModal();
}
$("#new-product-btn").onclick = () => openProductDialog({}, { mode: "record" });
$("#f-new-product-btn").onclick = () => openProductDialog({}, { mode: "register" });

// 画像を縮小して base64 にする（通信量と読み取り時間を減らすため）
async function toJpegBase64(file, max = 1600) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85).split(",")[1];
}
// 「1個（50g）当たり」のような文字列を数値と単位に分ける（読取結果に分解済みの値がないとき用）
function splitServing(text) {
  const m = String(text || "").normalize("NFKC").trim().match(/^(\d+(?:\.\d+)?)\s*(.*?)\s*(?:当たり|あたり|当り)?$/);
  return m && parseFloat(m[1]) > 0 ? { amount: parseFloat(m[1]), unit: m[2] } : null;
}
$("#label-photo").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const status = $("#ocr-status");
  status.textContent = "読み取り中…（10秒ほどかかります）";
  try {
    const image = await toJpegBase64(file);
    const { data, error } = await sb.functions.invoke("read-label", { body: { image, mimeType: "image/jpeg" } });
    if (error) {
      let msg = error.message;
      try { msg = (await error.context.json()).error || msg; } catch { /* そのまま */ }
      throw new Error(msg);
    }
    const f = $("#product-form");
    if (data.serving_amount == null && data.serving) {
      const sp = splitServing(data.serving);
      if (sp) { data.serving_amount = sp.amount; data.serving_unit = sp.unit; }
    }
    for (const k of ["name", "brand", "serving_amount", "serving_unit", "kcal", "protein_g", "fat_g", "carb_g", "salt_eq_g"]) {
      if (data[k] != null && !(k === "name" && f.name.value) && !(k === "brand" && f.brand.value)) f[k].value = data[k];
    }
    f.dataset.source = "label_ocr";
    f.dataset.sourceUrl = "";
    $("#jan-ai").hidden = true;
    f.dataset.raw = JSON.stringify({ label_ocr: data });
    status.textContent = "読み取りました。数値と単位を確認してから登録してください。" + (data.notes ? `（${data.notes}）` : "");
  } catch (err) {
    status.textContent = "読み取れませんでした: " + err.message;
  }
});
$("#product-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const action = e.submitter?.value;
  if (action === "delete") return deleteProduct(editingId);
  if (action !== "save") return $("#product-dialog").close();
  const f = e.target;
  if (!f.reportValidity()) return;
  const num = (k) => (f[k].value === "" ? null : parseFloat(f[k].value));
  const amount = num("serving_amount"), unit = f.serving_unit.value.trim();
  const row = {
    jan: f.jan.value.trim() || null,
    name: f.name.value.trim(),
    brand: f.brand.value.trim() || null,
    serving_amount: amount,
    serving_unit: unit,
    serving: `${amount}${unit}当たり`, // 表示・互換用
    kcal: num("kcal"), protein_g: num("protein_g"), fat_g: num("fat_g"), carb_g: num("carb_g"), salt_eq_g: num("salt_eq_g"),
    source: f.dataset.source || "manual",
    source_url: f.dataset.sourceUrl || null,
    verified: true, // 登録画面で人が確認した
    raw: JSON.parse(f.dataset.raw || "{}"),
  };
  try {
    const q = editingId
      ? sb.from("products").update(row).eq("id", editingId)
      : sb.from("products").insert(row);
    const { data, error } = await q.select(PRODUCT_COLS).single();
    if (error) {
      if (error.code === "23505") throw new Error(`JAN ${row.jan} はすでに登録されています。食品タブで検索して編集してください`);
      throw error;
    }
    $("#product-dialog").close();
    productCache.set(data.id, data);
    await loadProducts();
    if (productMode === "edit") { toast(`${data.name} を保存しました`); loadQuickLists(); }
    else if (productMode === "register") toast(`${data.name} を登録しました`);
    else openRecordDialog(data);
  } catch (err) { fail(err); }
});
async function deleteProduct(id) {
  if (!id || !confirm("この商品を削除しますか？")) return;
  const { error } = await sb.from("products").delete().eq("id", id);
  if (error) {
    // 記録で使われている商品は消せない（記録の栄養値が分からなくなるため）
    return fail(error.code === "23503" ? new Error("この商品を使った記録があるので削除できません") : error);
  }
  $("#product-dialog").close();
  toast("削除しました");
  loadProducts().catch(fail);
}

// ================================================================ カテゴリ（B・C共通）
let taxonomy = [];
async function loadTaxonomy() {
  const { data, error } = await sb.from("dish_taxonomy").select("*").eq("version", 1).order("sort_order");
  if (error) throw error;
  taxonomy = data;
  // 区分C：役割（主食・主菜・副菜・汁物・その他）
  const cRoot = taxonomy.find((t) => t.code === "C");
  const roles = taxonomy.filter((t) => t.parent_id === cRoot?.id);
  $("#c-role").innerHTML = roles.map((r, i) =>
    `<button data-id="${r.id}" class="${i === 1 ? "on" : ""}">${esc(r.code === "C.other" ? "その他" : r.name)}</button>`).join("");
  renderCKinds();
}
function leafOf(id) {
  return taxonomy.filter((t) => t.parent_id === id);
}
function renderCKinds() {
  const roleId = chipValue($("#c-role"))?.id;
  const role = taxonomy.find((t) => t.id === roleId);
  const kinds = leafOf(roleId);
  const list = kinds.length ? kinds : role ? [role] : []; // 「その他」は子がないので自分自身
  $("#c-kind").innerHTML = list.map((k, i) => `<button data-id="${k.id}" class="${i === 0 ? "on" : ""}">${esc(k.name)}</button>`).join("");
  updateCUnit();
}
function updateCUnit() {
  const t = taxonomy.find((x) => x.id === chipValue($("#c-kind"))?.id);
  $("#c-unit").textContent = t ? `（単位：${t.unit_label}）` : "";
}
bindChips($("#c-role"), renderCKinds);
bindChips($("#c-kind"), updateCUnit);
bindChips($("#c-amount"));

$("#c-save").onclick = async () => {
  const kind = taxonomy.find((x) => x.id === chipValue($("#c-kind"))?.id);
  if (!kind) return toast("種類を選んでください");
  const role = taxonomy.find((x) => x.id === kind.parent_id);
  const amount = parseFloat(chipValue($("#c-amount")).v);
  const dish = $("#c-dish").value.trim();
  const raw = {
    role: role?.code === "C" ? "その他" : role?.name,
    cooking: kind.code === "C.other" ? undefined : kind.name,
    portion: `${kind.unit_label}×${amount}`,
    ...(dish && { dish }),
    ...($("#c-note").value.trim() && { free_text: $("#c-note").value.trim() }),
    context: { place: "自宅" },
  };
  try {
    const undo = await insertEvent(
      { tier: "C", quantity: amount, eaten_at: inputToIso($("#meal-time").value), raw, note: $("#c-note").value.trim() || null },
      { taxonomy_version: kind.version, category_id: kind.id });
    toast(`${dish || (raw.role + "・" + kind.name)} を記録しました`, undo);
    $("#c-dish").value = "";
    $("#c-note").value = "";
  } catch (e) { fail(e); }
};

// ================================================================ 区分B（店・メニュー）
let venues = [], menus = [], allMenus = [];
async function loadVenues(selectId) {
  const [v, m] = await Promise.all([
    sb.from("venues").select("id,name").order("name"),
    sb.from("menus").select("id,name,venue_id,category_id,category_path").order("name"),
  ]);
  if (v.error) throw v.error;
  if (m.error) throw m.error;
  venues = v.data;
  const venueName = Object.fromEntries(venues.map((x) => [x.id, x.name]));
  allMenus = m.data.map((x) => ({ ...x, venue_name: venueName[x.venue_id] || "" }));
  $("#venue").innerHTML = venues.length
    ? venues.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join("")
    : "<option value=''>（店を登録してください）</option>";
  $("#venue-options").innerHTML = venues.map((x) => `<option value="${esc(x.name)}"></option>`).join("");
  if (selectId) $("#venue").value = selectId;
  loadMenus();
  renderMenuSearch();
  renderFoodMenus();
}
function loadMenus(selectId) {
  const venueId = $("#venue").value;
  menus = allMenus.filter((m) => m.venue_id === venueId);
  $("#menu").innerHTML = menus.length
    ? menus.map((m) => `<option value="${m.id}">${esc(m.name)}${m.category_path ? "（" + esc(m.category_path) + "）" : ""}</option>`).join("")
    : "<option value=''>（メニューを登録してください）</option>";
  if (selectId) $("#menu").value = selectId;
  updateBUnit();
}
function updateBUnit() {
  const menu = menus.find((m) => m.id === $("#menu").value);
  const cat = taxonomy.find((t) => t.id === menu?.category_id);
  $("#b-unit").textContent = cat ? `（1単位＝${cat.unit_label}）` : "";
}
$("#venue").onchange = () => loadMenus();
$("#menu").onchange = updateBUnit;
bindChips($("#b-size"), () => ($("#b-qty-custom").value = ""));
$("#b-qty-custom").addEventListener("input", () => $$("#b-size button").forEach((b) => b.classList.remove("on")));

function searchMenus(q) {
  const n = norm(q);
  return n ? allMenus.filter((m) => norm(m.name).includes(n) || norm(m.venue_name).includes(n) || norm(m.category_path).includes(n)) : allMenus;
}
const menuLi = (m, action) =>
  `<li data-id="${m.id}"><span class="grow">${esc(m.name)}<small>${esc(m.venue_name)}${m.category_path ? " ・" + esc(m.category_path) : ""}</small></span>` +
  `<button class="small${action === "選ぶ" ? " primary" : " danger"}">${action}</button></li>`;
function renderMenuSearch() {
  const q = $("#menu-search").value.trim();
  $("#menu-results").innerHTML = q
    ? searchMenus(q).slice(0, 30).map((m) => menuLi(m, "選ぶ")).join("") || "<li class='sub'>見つかりません</li>"
    : "";
}
$("#menu-search").addEventListener("input", renderMenuSearch);
$("#menu-results").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-id]");
  const m = li && allMenus.find((x) => x.id === li.dataset.id);
  if (!m) return;
  $("#venue").value = m.venue_id;
  loadMenus(m.id);
  $("#menu-search").value = "";
  renderMenuSearch();
});
function renderFoodMenus() {
  const hits = searchMenus($("#f-menu-search").value.trim());
  $("#f-menus").innerHTML = hits.slice(0, 100).map((m) => menuLi(m, "削除")).join("") || "<li class='sub'>まだありません</li>";
}
$("#f-menu-search").addEventListener("input", renderFoodMenus);
$("#f-menus").addEventListener("click", async (e) => {
  const li = e.target.closest("button")?.closest("li[data-id]");
  if (!li || !confirm("このメニューを削除しますか？")) return;
  const { error } = await sb.from("menus").delete().eq("id", li.dataset.id);
  if (error) return fail(error.code === "23503" ? new Error("このメニューを使った記録があるので削除できません") : error);
  loadVenues($("#venue").value).catch(fail);
});

// 店・メニューの登録（食事タブ・食品タブ共通）
let menuDialogFrom = "meal";
function openMenuDialog(from) {
  menuDialogFrom = from;
  const f = $("#menu-form");
  f.reset();
  const cur = venues.find((v) => v.id === $("#venue").value);
  if (from === "meal" && cur) f.venue.value = cur.name;
  const bRoot = taxonomy.find((t) => t.code === "B");
  const cats = leafOf(bRoot?.id);
  f.category.innerHTML = cats.map((c) => `<option value="${c.id}" ${c.code === "B.other" ? "selected" : ""}>${esc(c.name)}（${esc(c.unit_label)} ${r1(c.rep_kcal)}kcal）</option>`).join("");
  $("#menu-dialog").showModal();
}
$("#add-menu").onclick = (e) => { e.preventDefault(); openMenuDialog("meal"); };
$("#f-add-menu").onclick = () => openMenuDialog("foods");
$("#menu-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (e.submitter?.value !== "save") return $("#menu-dialog").close();
  const f = e.target;
  if (!f.reportValidity()) return;
  const venueName = f.venue.value.trim(), name = f.menu.value.trim();
  const cat = taxonomy.find((t) => t.id === f.category.value);
  try {
    let venue = venues.find((v) => norm(v.name) === norm(venueName));
    if (!venue) {
      const { data, error } = await sb.from("venues").insert({ name: venueName }).select("id,name").single();
      if (error) throw error;
      venue = data;
    }
    const { data, error } = await sb.from("menus")
      .insert({ venue_id: venue.id, name, category_id: cat?.id, category_path: cat ? `外食/${cat.name}` : null })
      .select("id").single();
    if (error) throw error;
    $("#menu-dialog").close();
    await loadVenues(venue.id);
    loadMenus(data.id);
    toast(`${venue.name}「${name}」を登録しました`);
  } catch (err) { fail(err); }
});

$("#b-save").onclick = async () => {
  const menu = menus.find((m) => m.id === $("#menu").value);
  if (!menu) return toast("メニューを選んでください");
  const venue = venues.find((v) => v.id === $("#venue").value);
  const custom = parseFloat($("#b-qty-custom").value);
  const size = custom > 0 ? { v: String(custom), l: `${custom}人前` } : chipValue($("#b-size"));
  const note = $("#b-note").value.trim();
  const cat = taxonomy.find((t) => t.id === menu.category_id);
  try {
    const undo = await insertEvent(
      { tier: "B", menu_id: menu.id, quantity: parseFloat(size.v), eaten_at: inputToIso($("#meal-time").value),
        raw: { venue: venue?.name, dish: menu.name, portion: size.l, ...(note && { free_text: note }), context: { place: "外食" } },
        note: note || null },
      cat ? { taxonomy_version: cat.version, category_id: cat.id } : null);
    toast(`${menu.name}（${size.l}）を記録しました`, undo);
    $("#b-note").value = "";
    $("#b-qty-custom").value = "";
    $$("#b-size button").forEach((b) => b.classList.toggle("on", b.dataset.v === "1"));
  } catch (e) { fail(e); }
};

// ================================================================ 文章で記録（料理クラス）
// 文章 → Edge Function parse-meal（Gemini）→ 品目ごとの確認カード → 保存。
// 家庭料理・外食は料理クラス（dish_classes）の「1単位（1人前）の基準値 × 何人前」で記録する。
// 実際の量とのずれは、体重から逆算する補正係数（factor_estimates の scope = 'dish_class'）で後から埋める。
// 分類はクラスの category_id を使う（記録ごとの classifications は作らない。クラスを直せば全記録に効く）。
let dishClasses = [], classFactors = new Map();
const CLASS_COLS = "id,name,aliases,kind,tier,venue,parent_id,category_id,unit_label,kcal,protein_g,fat_g,carb_g,salt_eq_g,estimate_source,archived,raw,updated_at";
const KIND_LABEL = { home: "家庭料理", chain: "チェーン店", restaurant: "外食", packaged: "市販品", other: "その他" };
const SOURCE_LABEL = { web_official: "公式値", official: "公式値", ai: "AI推定", manual: "手直し", product: "登録済みの商品", class: "登録済みの料理" };
const FACTOR_LABEL = { own: "このクラス", parent: "分離元から引継ぎ", category: "分類から引継ぎ", tier: "B/C全体から引継ぎ" };
const NUTRI_KEYS = ["kcal", "protein_g", "fat_g", "carb_g", "salt_eq_g"];
const NUTRI_NAME = { kcal: "エネルギー kcal", protein_g: "たんぱく質 g", fat_g: "脂質 g", carb_g: "炭水化物 g", salt_eq_g: "食塩相当量 g" };
const tierOfKind = (k) => (k === "home" ? "C" : "B");
const mul = (x, m) => (x == null || x === "" ? null : +x * m);
const nutriText = (v, m = 1) =>
  `${r1(mul(v.kcal, m))} kcal ・ P ${r1(mul(v.protein_g, m))}g ・ F ${r1(mul(v.fat_g, m))}g ・ C ${r1(mul(v.carb_g, m))}g ・ 塩 ${r1(mul(v.salt_eq_g, m))}g`;
const classLabel = (c) => c.name + (c.venue ? `（${c.venue}）` : "");
const classById = (id) => dishClasses.find((c) => c.id === id);

async function loadDishClasses() {
  const [c, f] = await Promise.all([
    sb.from("dish_classes").select(CLASS_COLS).order("updated_at", { ascending: false }).limit(2000),
    sb.from("v_dish_class_factor").select("dish_class_id,factor,ci_low,ci_high,factor_source"),
  ]);
  if (c.error) throw c.error;
  dishClasses = c.data;
  classFactors = new Map((f.data || []).map((x) => [x.dish_class_id, x])); // 係数が読めなくても一覧は出す
  renderFoodClasses();
}

// 分類（代表値を持つ末端）の選択肢。外食は B.*、家の食事は C.*
function categoryOptions(tier, selected) {
  const leaves = taxonomy.filter((t) => t.rep_kcal != null && t.tier_scope.includes(tier));
  const name = (t) => {
    const p = taxonomy.find((x) => x.id === t.parent_id);
    return (p && p.parent_id ? p.name + "／" : "") + t.name;
  };
  return `<option value="">（未分類）</option>` + leaves.map((t) =>
    `<option value="${t.id}" ${t.id === selected ? "selected" : ""}>${esc(name(t))}</option>`).join("");
}

// ---- 解析と確認カード
let tItems = [], tMeta = { text: "", sources: [], model: null };
$("#t-parse").onclick = async () => {
  const text = $("#t-text").value.trim();
  if (!text) return toast("食べた内容を入れてください");
  const status = $("#t-status");
  status.textContent = "解析中…（チェーン店の公式値を調べるときは20秒ほどかかります）";
  $("#t-parse").disabled = true;
  try {
    const { data, error } = await sb.functions.invoke("parse-meal", { body: { text } });
    if (error) {
      let msg = error.message;
      try { msg = (await error.context.json()).error || msg; } catch { /* そのまま */ }
      throw new Error(msg);
    }
    tMeta = { text, sources: data.sources || [], model: data.model };
    tItems = (data.items || []).map((it) => ({
      ...it,
      ai: { ...it },               // AIが返した元の値（保存時に raw へ残す）
      include: true,
      // 登録済みに当たればそれ。公式の栄養成分（チェーン店・市販品）は確定値なので市販品（A）として登録、
      // それ以外（家庭料理など推定値）は料理クラスとして登録する
      target: it.match_type !== "none" && it.match_id ? `${it.match_type}:${it.match_id}`
        : it.basis === "official" || it.kind === "packaged" ? "newproduct" : "new",
      edited: false,               // 栄養値を人が直したか
    }));
    status.textContent = tItems.length
      ? `${tItems.length}品に分けました。内容を確認・修正してから記録してください。${data.notes ? "（" + data.notes + "）" : ""}`
      : "品目を読み取れませんでした。言い方を変えて試してください。";
    renderTItems();
  } catch (e) {
    status.textContent = "解析できませんでした: " + e.message;
  } finally {
    $("#t-parse").disabled = false;
  }
};
$("#t-clear").onclick = () => { tItems = []; renderTItems(); $("#t-text").focus(); };

// 記録先の候補：AIが当てた物、新規、名前が似ている登録済みのクラス・商品
function targetOptions(it) {
  const n = norm(it.name), opts = [];
  const add = (v, l) => { if (!opts.some((o) => o.v === v)) opts.push({ v, l }); };
  if (it.match_type === "class" && classById(it.match_id)) add(`class:${it.match_id}`, `登録済みの料理：${classLabel(classById(it.match_id))}`);
  if (it.match_type === "product" && productCache.get(it.match_id)) add(`product:${it.match_id}`, `登録済みの商品：${productCache.get(it.match_id).name}`);
  const newOpts = [["newproduct", "市販品（A）として商品を登録（公式値・確定値）"], ["new", "料理クラスとして登録（推定値・補正の対象）"]];
  (it.target === "new" ? newOpts.reverse() : newOpts).forEach(([v, l]) => add(v, l));
  const similar = (s) => { const m = norm(s); return m && n && (m.includes(n) || n.includes(m)); };
  dishClasses.filter((c) => !c.archived && (similar(c.name) || (c.aliases || []).some(similar))).slice(0, 10)
    .forEach((c) => add(`class:${c.id}`, `登録済みの料理：${classLabel(c)}`));
  products.filter((p) => similar(p.name)).slice(0, 5).forEach((p) => add(`product:${p.id}`, `登録済みの商品：${p.name}`));
  if (it.target !== "new" && !opts.some((o) => o.v === it.target)) {
    const [type, id] = it.target.split(":");
    const ent = type === "class" ? classById(id) : productCache.get(id);
    if (ent) add(it.target, type === "class" ? `登録済みの料理：${classLabel(ent)}` : `登録済みの商品：${ent.name}`);
  }
  return opts;
}
// 記録先に応じた「1単位あたりの値」と単位
function tValues(it) {
  const [type, id] = it.target.split(":");
  if (type === "class" && classById(id)) {
    const c = classById(id);
    return { values: c, unit: c.unit_label, source: "class", readonly: true };
  }
  if (type === "product" && productCache.get(id)) {
    const p = productCache.get(id);
    return { values: p, unit: servingText(p), source: "product", readonly: true };
  }
  return { values: it, unit: it.unit_label, source: it.edited ? "manual" : it.basis === "official" ? "official" : "ai", readonly: false,
    asProduct: it.target === "newproduct" };
}
function tItemHtml(it, i) {
  const v = tValues(it);
  const isNew = !v.readonly;
  const tier = v.asProduct || v.source === "product" ? "A" : classById(it.target.split(":")[1])?.tier || tierOfKind(it.kind);
  const conf = it.confidence != null ? ` ・ 自信度 ${Math.round(it.confidence * 100)}%` : "";
  const src = it.source_url ? ` ・ <a href="${esc(it.source_url)}" target="_blank" rel="noopener">出典</a>` : "";
  return `<div class="card t-item${it.include ? "" : " off"}" data-i="${i}">
    <div class="t-head">
      <input type="checkbox" data-f="include" ${it.include ? "checked" : ""} aria-label="記録する">
      <input data-f="name" value="${esc(it.name)}" class="grow" ${isNew ? "" : "disabled"}>
      <span class="tier tier-${tier}">${tier}</span>
      <span class="badge b-${v.source}">${esc(SOURCE_LABEL[v.source])}</span>
    </div>
    ${it.said && it.said !== it.name ? `<span class="sub">「${esc(it.said)}」</span>` : ""}
    <label>記録先<select data-f="target">${targetOptions(it).map((o) =>
      `<option value="${esc(o.v)}" ${o.v === it.target ? "selected" : ""}>${esc(o.l)}</option>`).join("")}</select></label>
    ${isNew ? `<div class="nutri-grid">
      <label>種類<select data-f="kind">${Object.entries(KIND_LABEL).map(([k, l]) =>
        `<option value="${k}" ${k === it.kind ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <label>${v.asProduct ? "店名・メーカー" : "店名"}<input data-f="venue" value="${esc(it.venue || "")}" placeholder="${it.kind === "home" ? "（家）" : ""}"></label>
    </div>
    ${v.asProduct ? "" : `<label>分類<select data-f="category_id">${categoryOptions(tierOfKind(it.kind), it.category_id)}</select></label>`}` : ""}
    <div class="qty-row t-qty">
      <span>量</span><input data-f="quantity" type="number" step="any" min="0.05" inputmode="decimal" value="${+it.quantity}">
      <span>×</span>${isNew ? `<input data-f="unit_label" value="${esc(it.unit_label)}" class="grow">` : `<span>${esc(v.unit)}</span>`}
    </div>
    <span class="sub">${esc(isNew ? it.unit_label : v.unit)}あたり${isNew ? "（直せます）" : "（登録済みの値）"}</span>
    <div class="nutri-grid">${NUTRI_KEYS.map((k) =>
      `<label>${NUTRI_NAME[k]}<input data-f="${k}" type="number" step="any" min="0" inputmode="decimal" value="${v.values[k] ?? ""}" ${isNew ? "" : "disabled"}></label>`).join("")}
    </div>
    <p class="totals t-line"></p>
    <span class="sub">${esc(KIND_LABEL[it.kind] || "")}${it.venue ? "・" + esc(it.venue) : ""}${conf}${src}${it.notes ? "<br>" + esc(it.notes) : ""}</span>
  </div>`;
}
function renderTItems() {
  $("#t-items").innerHTML = tItems.map(tItemHtml).join("");
  $("#t-actions").hidden = !tItems.length;
  $("#t-sources").innerHTML = tMeta.sources.length
    ? "参照したページ: " + tMeta.sources.slice(0, 5).map((s) =>
      `<a href="${esc(s.uri)}" target="_blank" rel="noopener">${esc(s.title || "リンク")}</a>`).join("、")
    : "";
  updateTTotals();
}
function updateTTotals() {
  const sum = Object.fromEntries(NUTRI_KEYS.map((k) => [k, 0]));
  let n = 0;
  tItems.forEach((it, i) => {
    const v = tValues(it), q = +it.quantity || 0;
    const line = $(`.t-item[data-i="${i}"] .t-line`);
    if (line) line.textContent = `合計 ${nutriText(v.values, q)}`;
    if (!it.include) return;
    n++;
    NUTRI_KEYS.forEach((k) => (sum[k] += (+v.values[k] || 0) * q));
  });
  $("#t-total").textContent = `${n}品 ・ ${nutriText(sum)}`;
  $("#t-save").disabled = !n;
}
function onTInput(e) {
  const card = e.target.closest(".t-item");
  const f = e.target.dataset.f;
  if (!card || !f) return;
  const it = tItems[+card.dataset.i];
  const val = e.target.type === "checkbox" ? e.target.checked : e.target.value;
  if (NUTRI_KEYS.includes(f)) { it[f] = val === "" ? null : parseFloat(val); it.edited = true; }
  else if (f === "quantity") it.quantity = parseFloat(val) || 0;
  else it[f] = val;
  // 記録先・種類・名前が変わったら、そのカードだけ描き直す（候補や入力欄が変わるため）
  if (e.type === "change" && ["target", "kind", "name", "include"].includes(f)) {
    if (f === "kind") it.category_id = null;
    card.outerHTML = tItemHtml(it, +card.dataset.i);
  }
  updateTTotals();
}
$("#t-items").addEventListener("input", onTInput);
$("#t-items").addEventListener("change", onTInput);

$("#t-save").onclick = async () => {
  const items = tItems.filter((it) => it.include);
  if (!items.length) return;
  for (const it of items) {
    if (!(it.quantity > 0)) return toast(`「${it.name}」の量を入れてください`);
    if (it.target === "new" && !String(it.name).trim()) return toast("名前のない品目があります");
  }
  const eaten_at = inputToIso($("#meal-time").value);
  const eventIds = [], createdClasses = [], createdProducts = [];
  $("#t-save").disabled = true;
  try {
    for (const it of items) {
      const [type, id] = it.target.split(":");
      const raw = {
        source: "text", text: tMeta.text, dish: it.name, ...(it.said && { said: it.said }),
        ai: it.ai, model: tMeta.model, context: { place: it.kind === "home" ? "自宅" : "外食" },
      };
      let row;
      if (type === "product") {
        row = { tier: "A", product_id: id, quantity: it.quantity, eaten_at, raw };
      } else if (type === "newproduct") {
        // 公式の栄養成分 → 市販品（区分A）の商品マスタに登録。「1個」「1本（200ml）」は数値と単位に分ける
        const unitLabel = String(it.unit_label || "1個").trim();
        const sp = splitServing(unitLabel) || { amount: 1, unit: unitLabel };
        const { data: prod, error } = await sb.from("products").insert({
          name: String(it.name).trim(), brand: it.venue?.trim() || null,
          serving_amount: sp.amount, serving_unit: sp.unit || unitLabel, serving: `${sp.amount}${sp.unit}当たり`,
          ...Object.fromEntries(NUTRI_KEYS.map((k) => [k, it[k] === "" ? null : it[k]])),
          source: it.basis === "official" && !it.edited ? "web_official" : "manual",
          source_url: it.source_url || null,
          verified: true, // 確認画面で人が確認した
          raw: { ai: it.ai, text: tMeta.text, model: tMeta.model, sources: it.source_url ? [{ uri: it.source_url }] : tMeta.sources },
        }).select(PRODUCT_COLS).single();
        if (error) throw error;
        createdProducts.push(prod.id);
        productCache.set(prod.id, prod);
        row = { tier: "A", product_id: prod.id, quantity: it.quantity, eaten_at, raw };
      } else {
        let cls = type === "class" ? classById(id) : null;
        if (!cls) {
          const name = String(it.name).trim();
          const { data, error } = await sb.from("dish_classes").insert({
            name,
            aliases: it.said && norm(it.said) !== norm(name) ? [it.said] : [],
            kind: it.kind, tier: tierOfKind(it.kind), venue: it.venue?.trim() || null,
            category_id: it.category_id || null, unit_label: String(it.unit_label || "1人前").trim(),
            ...Object.fromEntries(NUTRI_KEYS.map((k) => [k, it[k] === "" ? null : it[k]])),
            estimate_source: it.edited ? "manual" : it.basis === "official" ? "official" : "ai",
            raw: {
              ai: it.ai, text: tMeta.text, model: tMeta.model,
              sources: it.source_url ? [{ uri: it.source_url }] : tMeta.sources,
            },
          }).select(CLASS_COLS).single();
          if (error) throw error;
          cls = data;
          createdClasses.push(cls.id);
          dishClasses.unshift(cls);
        } else if (it.said) {
          // 言い方を別名として覚えておく（次回の照合が当たりやすくなる）
          const known = [cls.name, ...(cls.aliases || [])].map(norm);
          if (!known.includes(norm(it.said))) {
            const aliases = [...(cls.aliases || []), it.said];
            const { error } = await sb.from("dish_classes").update({ aliases }).eq("id", cls.id);
            if (!error) cls.aliases = aliases;
          }
        }
        row = { tier: cls.tier, dish_class_id: cls.id, quantity: it.quantity, eaten_at, raw };
      }
      const { data, error } = await sb.from("intake_events").insert(row).select("id").single();
      if (error) throw error;
      eventIds.push(data.id);
    }
  } catch (e) {
    // 途中で失敗したら、入れた分を戻す
    if (eventIds.length) await sb.from("intake_events").delete().in("id", eventIds);
    if (createdClasses.length) await sb.from("dish_classes").delete().in("id", createdClasses);
    if (createdProducts.length) await sb.from("products").delete().in("id", createdProducts);
    dishClasses = dishClasses.filter((c) => !createdClasses.includes(c.id));
    $("#t-save").disabled = false;
    return fail(e);
  }
  const undo = async () => {
    const { error } = await sb.from("intake_events").delete().in("id", eventIds);
    if (error) return fail(error);
    if (createdClasses.length) await sb.from("dish_classes").delete().in("id", createdClasses);
    if (createdProducts.length) await sb.from("products").delete().in("id", createdProducts);
    toast("取り消しました");
    loadProducts().catch(fail);
    loadQuickLists();
    loadDishClasses().catch(fail);
  };
  toast(`${items.map((it) => it.name).join("・")} を記録しました`, undo);
  tItems = [];
  $("#t-text").value = "";
  $("#t-status").textContent = "";
  renderTItems();
  loadQuickLists();
  loadDishClasses().catch(fail);
  if (createdProducts.length) loadProducts().catch(fail);
};

// ---- 食品タブ：料理クラスの一覧・編集・分離
function renderFoodClasses() {
  const ul = $("#f-classes");
  if (!ul) return;
  const n = norm($("#f-class-search").value.trim());
  const hits = dishClasses.filter((c) => !n || norm(c.name).includes(n) || norm(c.venue).includes(n) ||
    (c.aliases || []).some((a) => norm(a).includes(n)));
  ul.innerHTML = hits.slice(0, 100).map((c) => {
    const f = classFactors.get(c.id);
    const factor = f && f.factor_source !== "none"
      ? ` ・ 補正係数 ×${r1(f.factor)}（${FACTOR_LABEL[f.factor_source] || f.factor_source}）` : "";
    const parent = c.parent_id && classById(c.parent_id) ? ` ・ 分離元 ${esc(classById(c.parent_id).name)}` : "";
    return `<li data-id="${c.id}" class="${c.archived ? "off" : ""}"><span class="grow">${esc(classLabel(c))}` +
      `<small>${esc(KIND_LABEL[c.kind])} ・ ${esc(c.unit_label)}あたり ${r1(c.kcal)}kcal P${r1(c.protein_g)} 塩${r1(c.salt_eq_g)}g ・ ${esc(SOURCE_LABEL[c.estimate_source])}${factor}${parent}</small></span>` +
      `<button class="small">編集</button></li>`;
  }).join("") || "<li class='sub'>まだありません。食事タブの「文章で」から記録すると増えます</li>";
}
$("#f-class-search").addEventListener("input", renderFoodClasses);
$("#f-classes").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-id]");
  if (li) openClassDialog(classById(li.dataset.id));
});

let editingClass = null;
function descendantsOf(id) {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of dishClasses) if (c.parent_id && out.has(c.parent_id) && !out.has(c.id)) { out.add(c.id); grew = true; }
  }
  return out;
}
function openClassDialog(c) {
  if (!c) return;
  editingClass = c;
  const f = $("#class-form");
  f.reset();
  f.name.value = c.name;
  f.aliases.value = (c.aliases || []).join("、");
  f.kind.value = c.kind;
  f.venue.value = c.venue || "";
  f.unit_label.value = c.unit_label;
  NUTRI_KEYS.forEach((k) => (f[k].value = c[k] ?? ""));
  f.category_id.innerHTML = categoryOptions(c.tier, c.category_id);
  const exclude = descendantsOf(c.id);
  f.parent_id.innerHTML = `<option value="">（なし：独立したクラス）</option>` + dishClasses
    .filter((x) => !exclude.has(x.id)).map((x) => `<option value="${x.id}" ${x.id === c.parent_id ? "selected" : ""}>${esc(classLabel(x))}</option>`).join("");
  f.archived.checked = c.archived;
  const fac = classFactors.get(c.id);
  $("#class-info").textContent = `${SOURCE_LABEL[c.estimate_source]}` +
    (fac && fac.factor_source !== "none" ? ` ・ 補正係数 ×${r1(fac.factor)}（${FACTOR_LABEL[fac.factor_source] || ""}）` : " ・ 補正係数はまだありません");
  $("#class-dialog").showModal();
}
$("#class-form").kind.addEventListener("change", (e) => {
  $("#class-form").category_id.innerHTML = categoryOptions(tierOfKind(e.target.value), null);
});
$("#class-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const action = e.submitter?.value, c = editingClass;
  if (action === "split") { $("#class-dialog").close(); return openSplitDialog(c); }
  if (action === "to-product") return moveClassToProduct(c);
  if (action !== "save") return $("#class-dialog").close();
  const f = e.target;
  if (!f.reportValidity()) return;
  const vals = Object.fromEntries(NUTRI_KEYS.map((k) => [k, f[k].value === "" ? null : parseFloat(f[k].value)]));
  const changed = NUTRI_KEYS.some((k) => (vals[k] ?? null) !== (c[k] == null ? null : +c[k]));
  const row = {
    name: f.name.value.trim(),
    aliases: f.aliases.value.split(/[、,，]/).map((s) => s.trim()).filter(Boolean),
    kind: f.kind.value, tier: tierOfKind(f.kind.value), venue: f.venue.value.trim() || null,
    category_id: f.category_id.value || null, unit_label: f.unit_label.value.trim(),
    parent_id: f.parent_id.value || null, archived: f.archived.checked,
    ...vals,
    ...(changed && { estimate_source: "manual" }),
  };
  const { error } = await sb.from("dish_classes").update(row).eq("id", c.id);
  if (error) return fail(error);
  $("#class-dialog").close();
  toast(`${row.name} を保存しました`);
  loadDishClasses().catch(fail);
});

// 料理クラスを市販品（区分A）に移す（公式の栄養成分なのに料理クラスに入ってしまったもの向け）
async function moveClassToProduct(c) {
  if (!confirm(`「${classLabel(c)}」を市販品（A）に移しますか？\nこのクラスの記録もすべて市販品の記録に付け替わり、料理クラスは削除されます。`)) return;
  const { error } = await sb.rpc("dish_class_to_product", { p_class: c.id });
  if (error) return fail(error);
  $("#class-dialog").close();
  toast(`${c.name} を市販品に移しました`);
  await Promise.all([loadProducts(), loadDishClasses(), loadQuickLists()]).catch(fail);
}

async function openSplitDialog(c) {
  editingClass = c;
  const f = $("#split-form");
  f.reset();
  $("#split-info").textContent = `「${classLabel(c)}」の記録のうち、選んだものを新しいクラスに移します。値は元のクラスを写すので、あとで編集してください。補正係数は、新しいクラス自身の推定ができるまで元のクラスの値を引き継ぎます。`;
  $("#split-events").innerHTML = "<li class='sub'>読み込み中…</li>";
  $("#split-dialog").showModal();
  const { data, error } = await sb.from("intake_events").select("id,eaten_at,quantity,raw,note")
    .eq("dish_class_id", c.id).order("eaten_at", { ascending: false }).limit(200);
  if (error) return fail(error);
  $("#split-events").innerHTML = data.map((ev) => `<li><label class="check grow"><input type="checkbox" value="${ev.id}"> ` +
    `${fmtTime(ev.eaten_at)} ×${r1(ev.quantity)}<small>${esc(ev.raw?.said || ev.raw?.text || ev.note || "")}</small></label></li>`).join("") ||
    "<li class='sub'>このクラスの記録はまだありません</li>";
}
$("#split-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (e.submitter?.value !== "save") return $("#split-dialog").close();
  const f = e.target;
  if (!f.reportValidity()) return;
  const ids = $$("#split-events input:checked").map((x) => x.value);
  const { data, error } = await sb.rpc("split_dish_class", { p_source: editingClass.id, p_name: f.name.value.trim(), p_event_ids: ids });
  if (error) return fail(error);
  $("#split-dialog").close();
  toast(`「${f.name.value.trim()}」を分離しました（記録 ${ids.length} 件を移動）`);
  await loadDishClasses().catch(fail);
  openClassDialog(classById(data));
});

// ================================================================ 体重・血圧
async function insertBody(row) {
  const { data, error } = await sb.from("body_measurements").insert(row).select("id").single();
  if (error) throw error;
  return async () => {
    const { error } = await sb.from("body_measurements").delete().eq("id", data.id);
    if (error) fail(error); else { toast("取り消しました"); loadBody(); }
  };
}
$("#weight-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    const undo = await insertBody({
      kind: "weight", measured_at: inputToIso(f.time.value), values: { weight_kg: parseFloat(f.weight.value) },
      device: "7s-470", context: f.context.value,
    });
    toast(`体重 ${f.weight.value}kg を記録しました`, undo);
    f.weight.value = "";
    loadBody();
  } catch (err) { fail(err); }
});
$("#bp-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const reading = (n) => ({
    sys: parseInt(f["sys" + n].value, 10), dia: parseInt(f["dia" + n].value, 10),
    ...(f["pulse" + n].value && { pulse: parseInt(f["pulse" + n].value, 10) }),
  });
  try {
    const undo = await insertBody({
      kind: "bp", measured_at: inputToIso(f.time.value), values: { readings: [reading(1), reading(2)] },
      device: "BP-222", context: f.context.value,
    });
    toast("血圧を記録しました", undo);
    for (const k of ["sys1", "dia1", "pulse1", "sys2", "dia2", "pulse2"]) f[k].value = "";
    loadBody();
  } catch (err) { fail(err); }
});
async function loadBody() {
  const { data, error } = await sb.from("body_measurements").select("*").order("measured_at", { ascending: false }).limit(30);
  if (error) return fail(error);
  $("#body-list").innerHTML = data.map((m) => {
    let v = "";
    if (m.kind === "weight") v = `体重 ${m.values.weight_kg} kg`;
    else if (m.kind === "bp") v = "血圧 " + (m.values.readings || []).map((r) => `${r.sys}/${r.dia}${r.pulse ? " (" + r.pulse + ")" : ""}`).join("・");
    else v = m.kind;
    return `<li data-id="${m.id}"><span class="grow">${esc(v)}<small>${fmtTime(m.measured_at)} ${esc(m.context || "")}</small></span><button class="small danger">削除</button></li>`;
  }).join("") || "<li class='sub'>まだありません</li>";
}
$("#body-list").addEventListener("click", async (e) => {
  const li = e.target.closest("button")?.closest("li[data-id]");
  if (!li || !confirm("この測定を削除しますか？")) return;
  const { error } = await sb.from("body_measurements").delete().eq("id", li.dataset.id);
  if (error) fail(error); else loadBody();
});

// ================================================================ 履歴
async function loadHistory() {
  const since = new Date(Date.now() - 14 * 86400e3).toISOString();
  const [ev, days, body] = await Promise.all([
    sb.from("v_intake_nutrients").select("id,eaten_at,local_day,tier,label,quantity,kcal,salt_eq_g,protein_g").gte("eaten_at", since).order("eaten_at", { ascending: false }),
    sb.from("v_daily_intake").select("*").order("local_day", { ascending: false }).limit(15),
    sb.from("v_daily_body").select("*").order("local_day", { ascending: false }).limit(15),
    loadProfileAndWeights().catch(() => null),
  ]);
  const err = ev.error || days.error || body.error;
  if (err) return fail(err);
  const bodyBy = Object.fromEntries(body.data.map((b) => [b.local_day, b]));
  const dayBy = Object.fromEntries(days.data.map((d) => [d.local_day, d]));
  const groups = new Map();
  for (const e of ev.data) (groups.get(e.local_day) || groups.set(e.local_day, []).get(e.local_day)).push(e);
  for (const k of Object.keys(bodyBy)) if (!groups.has(k) && k >= since.slice(0, 10)) groups.set(k, []);
  const keys = [...groups.keys()].sort().reverse();
  historyEvents = new Map(ev.data.map((e) => [e.id, e]));
  $("#history").innerHTML = keys.map((day) => {
    const d = dayBy[day] || {}, b = bodyBy[day] || {};
    const label = new Date(day + "T00:00:00").toLocaleDateString("ja-JP", { month: "numeric", day: "numeric", weekday: "short" });
    return `<div class="card">
      <h3>${label}</h3>
      <p class="totals">${r1(d.kcal)} kcal ・ P ${r1(d.protein_g)}g ・ 塩 ${r1(d.salt_eq_g)}g
        ${b.weight_kg_first ? ` ・ 体重 ${r1(b.weight_kg_first)}kg` : ""}
        ${b.bp_sys_avg ? ` ・ 血圧 ${Math.round(b.bp_sys_avg)}/${Math.round(b.bp_dia_avg)}` : ""}</p>
      ${d.events ? historyGoalLine(day, d) : ""}
      <ul class="list">${groups.get(day).map((e) => `<li data-id="${e.id}">
        <span class="tier tier-${e.tier}">${e.tier}</span>
        <span class="grow">${esc(e.label || "（不明）")}${e.quantity != 1 ? " ×" + r1(e.quantity) : ""}
          <small>${fmtTime(e.eaten_at)} ${r1(e.kcal)}kcal 塩${r1(e.salt_eq_g)}g</small></span>
        <button class="small" data-act="time">日時</button>
        <button class="small danger" data-act="delete">削除</button></li>`).join("")}</ul>
    </div>`;
  }).join("") || "<p class='sub'>まだ記録がありません</p>";
}
let historyEvents = new Map();   // id → 履歴に表示中の記録（日時変更ダイアログ用）
$("#history").addEventListener("click", async (e) => {
  const btn = e.target.closest("button");
  const li = btn?.closest("li[data-id]");
  if (!li) return;
  if (btn.dataset.act === "time") return openTimeDialog(historyEvents.get(li.dataset.id));
  if (!confirm("この記録を削除しますか？")) return;
  const { error } = await sb.from("intake_events").delete().eq("id", li.dataset.id);
  if (error) fail(error); else { loadHistory(); loadQuickLists(); }
});

// 食べた日時を後から変更する（日付が変われば集計の日も自動で移る）
let timeEditId = null;
function openTimeDialog(ev) {
  if (!ev) return;
  timeEditId = ev.id;
  $("#time-label").textContent = `${ev.label || "（不明）"}${ev.quantity != 1 ? " ×" + r1(ev.quantity) : ""}`;
  $("#time-form").eaten_at.value = nowLocalInput(new Date(ev.eaten_at));
  $("#time-dialog").showModal();
}
$("#time-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (e.submitter?.value !== "save") return $("#time-dialog").close();
  const v = $("#time-form").eaten_at.value;
  if (!v || !timeEditId) return;
  const id = timeEditId, before = historyEvents.get(id)?.eaten_at;
  const { error } = await sb.from("intake_events").update({ eaten_at: inputToIso(v) }).eq("id", id);
  if (error) return fail(error);
  $("#time-dialog").close();
  toast(`日時を ${fmtTime(inputToIso(v))} に変更しました`, before && (async () => {
    const { error } = await sb.from("intake_events").update({ eaten_at: before }).eq("id", id);
    if (error) fail(error); else { loadHistory(); loadQuickLists(); }
  }));
  loadHistory(); loadQuickLists();
});

// ================================================================ 栄養バランス（目標との過不足）
// 目標は保存せず、プロフィールとその日の体重から毎回計算する（計算式は targets.js）
let profile = null, weights = [];   // weights: [{ day, kg }]（古い順）
const localDayStr = (date = new Date()) => {
  const d = new Date(date.getTime() - DAY_START_HOUR * 3600e3);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
async function loadProfileAndWeights() {
  const [p, w] = await Promise.all([
    sb.from("profiles").select("*").maybeSingle(),
    sb.from("v_daily_body").select("local_day,weight_kg_first").not("weight_kg_first", "is", null).order("local_day"),
  ]);
  if (p.error) throw p.error;
  if (w.error) throw w.error;
  profile = p.data;
  weights = w.data.map((x) => ({ day: x.local_day, kg: +x.weight_kg_first }));
}
// その日以前で最新の体重 → なければプロフィールの仮の値 → なければ最初の記録
function weightFor(day) {
  let hit = null;
  for (const w of weights) if (w.day <= day) hit = w;
  if (hit) return { kg: hit.kg, from: `${hit.day.slice(5).replace("-", "/")} の記録` };
  if (profile?.weight_kg) return { kg: +profile.weight_kg, from: "あなたの情報に入れた体重" };
  if (weights.length) return { kg: weights[0].kg, from: `${weights[0].day.slice(5).replace("-", "/")} の記録（最初の記録）` };
  return null;
}
function targetsFor(day) {
  if (!profile) return null;
  const w = weightFor(day);
  if (!w) return null;
  return { t: calcTargets(profile, w.kg, new Date(day + "T12:00:00")), w };
}

const NUTRIENTS = [
  { key: "kcal", intake: "kcal", name: "エネルギー", unit: "kcal", digits: 0 },
  { key: "protein", intake: "protein_g", name: "たんぱく質（P）", unit: "g" },
  { key: "fat", intake: "fat_g", name: "脂質（F）", unit: "g" },
  { key: "carb", intake: "carb_g", name: "炭水化物（C）", unit: "g" },
  { key: "salt", intake: "salt_eq_g", name: "食塩相当量", unit: "g" },
];
const fmtN = (x, digits = 1) => (x == null ? "–" : (Math.round(x * 10 ** digits) / 10 ** digits).toLocaleString("ja-JP"));
function rangeText(r, n) {
  if (r.min == null) return `${fmtN(r.max, n.digits)}${n.unit}未満`;
  if (n.key === "kcal") return `${fmtN(r.target, 0)}${n.unit}`;
  return `${fmtN(r.min, n.digits ?? 0)}〜${fmtN(r.max, n.digits ?? 0)}${n.unit}`;
}
function verdictText(c, n) {
  const amt = `${fmtN(Math.abs(c.diff), n.digits ?? 1)}${n.unit}`;
  if (c.status === "low") return `あと ${amt} 不足`;
  if (c.status === "high") return n.key === "salt" ? `${amt} 超過` : `${amt} 多い`;
  return n.key === "salt" ? "目標内" : "目標の範囲内";
}
function nutrientBar(n, intake, r) {
  const c = compare(intake, r);
  const top = Math.max(r.max ?? r.target, intake || 0) * 1.15 || 1;
  const pct = (x) => `${Math.min(100, (x / top) * 100)}%`;
  const band = r.min == null
    ? `left:0;width:${pct(r.max)};border-left:none`
    : `left:${pct(r.min)};width:calc(${pct(r.max)} - ${pct(r.min)})`;
  return `<div class="nbar ${c.status}">
    <div class="nbar-head"><span>${n.name}</span><span class="nbar-verdict">${verdictText(c, n)}</span></div>
    <div class="nbar-track"><div class="nbar-band" style="${band}"></div><div class="nbar-fill" style="width:${pct(intake || 0)}"></div></div>
    <div class="nbar-note"><b>${fmtN(intake || 0, n.digits ?? 1)}</b>${n.unit} ／ 目標 ${rangeText(r, n)}</div>
  </div>`;
}
function pfcRatio(p, f, c) {
  const kp = (p || 0) * 4, kf = (f || 0) * 9, kc = (c || 0) * 4, sum = kp + kf + kc;
  if (!sum) return null;
  return [kp, kf, kc].map((x) => Math.round((x / sum) * 100));
}

async function loadNutrition() {
  const dayInput = $("#n-day");
  if (!dayInput.value) dayInput.value = localDayStr();
  const day = dayInput.value;
  try {
    const [, intake] = await Promise.all([
      loadProfileAndWeights(),
      sb.from("v_daily_intake").select("*").eq("local_day", day).maybeSingle(),
    ]);
    if (intake.error) throw intake.error;
    fillProfileForm();
    renderNutrition(day, intake.data || {});
  } catch (e) { fail(e); }
}
function renderNutrition(day, d) {
  const tw = targetsFor(day);
  if (!tw) {
    $("#n-summary").innerHTML = `<p>下の「あなたの情報」を入れると、目標のカロリー・PFC・食塩と、食事の過不足がここに出ます。</p>` +
      (profile ? `<p class="sub">体重の記録がありません。「体重・血圧」タブで記録するか、下に体重を入れてください。</p>` : "");
    $("#n-basis-card").hidden = true;
    return;
  }
  const { t, w } = tw;
  const est = (d.kcal_b || 0) + (d.kcal_c || 0);
  const ratio = pfcRatio(d.protein_g, d.fat_g, d.carb_g);
  const tRatio = pfcRatio(t.protein.target, t.fat.target, t.carb.target);
  $("#n-summary").innerHTML =
    (d.events ? "" : `<p class="sub">この日の食事の記録はまだありません。</p>`) +
    NUTRIENTS.map((n) => nutrientBar(n, d[n.intake], t[n.key])).join("") +
    (ratio ? `<p class="sub">PFCの比率（エネルギー比）：この日 P${ratio[0]}:F${ratio[1]}:C${ratio[2]} ／ 目標の目安 P${tRatio[0]}:F${tRatio[1]}:C${tRatio[2]}</p>` : "") +
    (est > 0 ? `<p class="sub">外食（B）・家の食事（C）の ${fmtN(est, 0)}kcal は代表値による目安（補正前）です。</p>` : "") +
    `<p class="sub">1日は午前4時区切りです。帯が目標の範囲、線がこの日の合計です。</p>`;
  $("#n-basis-card").hidden = false;
  $("#n-basis").innerHTML = `<ul class="basis">
    <li>${t.age}歳・${profile.sex === "male" ? "男性" : "女性"}・身長 ${fmtN(+profile.height_cm)}cm・体重 ${fmtN(w.kg)}kg（${esc(w.from)}）</li>
    <li>基礎代謝量 ${fmtN(t.bmr, 0)}kcal（国立健康・栄養研究所の式）</li>
    <li>× 活動量「${esc(ACTIVITY_LABEL[profile.activity_level])}」${t.pal.toFixed(2)} ＝ 消費の目安 ${fmtN(t.tdee, 0)}kcal</li>
    <li>目標「${esc(GOAL_LABEL[profile.goal])}」→ 目標エネルギー ${fmtN(t.kcal.target, 0)}kcal（±5%を範囲内とします）</li>
    <li>${profile.pfc_mode === "bodymake"
      ? "たんぱく質は体重×1.6〜2.2g、脂質はエネルギーの20〜30%、炭水化物は残り"
      : `たんぱく質はエネルギーの${t.age < 50 ? 13 : t.age < 65 ? 14 : 15}〜20%、脂質20〜30%、炭水化物50〜65%（食事摂取基準2025年版）`}</li>
    <li>食塩相当量 ${t.salt.max}g未満（${profile.salt_mode === "bp" ? "高血圧の重症化予防の量" : "食事摂取基準2025年版の目標量"}）</li>
  </ul>`;
}
function historyGoalLine(day, d) {
  const tw = targetsFor(day);
  if (!tw) return "";
  const parts = NUTRIENTS.map((n) => {
    const c = compare(d[n.intake], tw.t[n.key]);
    const short = { kcal: "kcal", protein: "P", fat: "F", carb: "C", salt: "塩" }[n.key];
    const mark = c.status === "ok" ? "○" : `${c.diff > 0 ? "+" : "−"}${fmtN(Math.abs(c.diff), n.digits ?? 0)}`;
    return `<span class="${c.status}">${short} ${mark}</span>`;
  });
  return `<p class="hist-goal">目標比 ${parts.join(" ・ ")}</p>`;
}

$("#n-day").addEventListener("change", loadNutrition);
for (const [id, delta] of [["#n-prev", -1], ["#n-next", 1]]) {
  $(id).onclick = () => {
    const d = new Date(($("#n-day").value || localDayStr()) + "T12:00:00");
    d.setDate(d.getDate() + delta);
    $("#n-day").value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    loadNutrition();
  };
}
bindChips($("#p-sex"));
function fillProfileForm() {
  if (!profile) return;
  const f = $("#profile-form");
  for (const k of ["birth_date", "height_cm", "weight_kg", "activity_level", "goal", "pfc_mode", "salt_mode"]) f[k].value = profile[k] ?? "";
  $$("#p-sex button").forEach((b) => b.classList.toggle("on", b.dataset.v === profile.sex));
}
$("#profile-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  if (!f.reportValidity()) return;
  const row = {
    sex: chipValue($("#p-sex")).v,
    birth_date: f.birth_date.value,
    height_cm: parseFloat(f.height_cm.value),
    weight_kg: f.weight_kg.value === "" ? null : parseFloat(f.weight_kg.value),
    activity_level: f.activity_level.value,
    goal: f.goal.value,
    pfc_mode: f.pfc_mode.value,
    salt_mode: f.salt_mode.value,
  };
  try {
    const { data: u } = await sb.auth.getUser();
    const { error } = await sb.from("profiles").upsert({ user_id: u.user.id, ...row });
    if (error) throw error;
    toast("保存しました");
    loadNutrition();
  } catch (err) { fail(err); }
});

// ダイアログ内で Enter を押したとき「やめる」扱いで閉じないようにする（記録ダイアログは記録する）
for (const [form, saveOnEnter] of [["#product-form", false], ["#record-form", true], ["#menu-form", true], ["#time-form", true]]) {
  $(form).addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.target.tagName !== "INPUT") return;
    e.preventDefault();
    if (saveOnEnter) $("button[value=save]", e.currentTarget).click();
  });
}

sb.auth.onAuthStateChange((event) => { if (event === "SIGNED_OUT") location.reload(); });
showByAuth();
