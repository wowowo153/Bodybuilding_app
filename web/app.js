// ボディメイク記録 PWA（ビルド不要の素の JavaScript）
// 接続先は config.js（GitHub Actions が Secrets から生成）で設定する。
// ブラウザに置くのは Supabase の publishable キーだけ。データは RLS で守られる。
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm";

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
function nowLocalInput() {
  const d = new Date();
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
  await Promise.all([loadQuickLists(), loadTaxonomy(), loadVenues()]).catch(fail);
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
    const { error: e2 } = await sb.from("classifications").insert({ ...classification, event_id: data.id, classifier: "manual" });
    if (e2) throw e2;
  }
  return async () => {
    const { error } = await sb.from("intake_events").delete().eq("id", data.id);
    if (error) fail(error); else { toast("取り消しました"); loadQuickLists(); }
  };
}

// ================================================================ 区分A
bindChips($("#a-qty"), () => ($("#a-qty-custom").value = ""));
$("#a-qty-custom").addEventListener("input", () => $$("#a-qty button").forEach((b) => b.classList.remove("on")));
function aQuantity() {
  const custom = parseFloat($("#a-qty-custom").value);
  return custom > 0 ? custom : parseFloat(chipValue($("#a-qty"))?.v || "1");
}

function productLi(p, extra = "") {
  return `<li data-id="${p.id}"><span class="grow">${esc(p.name)}<small>${esc(p.serving || "")} ${r1(p.kcal)}kcal 塩${r1(p.salt_eq_g)}g${extra}</small></span><button class="primary small">記録</button></li>`;
}
async function recordProduct(p) {
  const qty = aQuantity();
  const undo = await insertEvent({ tier: "A", product_id: p.id, quantity: qty, eaten_at: inputToIso($("#meal-time").value) });
  toast(`${p.name} ×${qty} を記録しました`, undo);
  $("#a-qty-custom").value = "";
  $$("#a-qty button").forEach((b) => b.classList.toggle("on", b.dataset.v === "1"));
  loadQuickLists();
}
const productCache = new Map();
function wireProductList(ul) {
  ul.addEventListener("click", (e) => {
    const li = e.target.closest("li[data-id]");
    if (li) recordProduct(productCache.get(li.dataset.id)).catch(fail);
  });
}
["#frequent", "#recent", "#search-results"].forEach((s) => wireProductList($(s)));

async function loadQuickLists() {
  const since = new Date(Date.now() - 60 * 86400e3).toISOString();
  const { data, error } = await sb
    .from("intake_events")
    .select("eaten_at, product:products(id,name,serving,kcal,protein_g,fat_g,carb_g,salt_eq_g)")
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

let searchTimer;
$("#product-search").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  if (!q) return ($("#search-results").innerHTML = "");
  searchTimer = setTimeout(async () => {
    const isJan = /^\d{8,14}$/.test(q);
    let query = sb.from("products").select("id,name,serving,kcal,protein_g,fat_g,carb_g,salt_eq_g").limit(20);
    query = isJan ? query.eq("jan", q) : query.ilike("name", `%${q.replace(/[%_]/g, "")}%`);
    const { data, error } = await query;
    if (error) return fail(error);
    data.forEach((p) => productCache.set(p.id, p));
    $("#search-results").innerHTML = data.map((p) => productLi(p)).join("") || "<li class='sub'>見つかりません</li>";
  }, 250);
});

// ---------------------------------------------------------------- JANスキャン
let scanStream, scanLoop;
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
$("#scan-btn").onclick = async () => {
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
};
function stopScan() {
  clearTimeout(scanLoop);
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
  $("#scan-dialog").close();
}
$("#scan-close").onclick = stopScan;
$("#scan-manual-go").onclick = () => {
  const v = $("#scan-manual").value.trim();
  if (/^\d{8,14}$/.test(v)) onJan(v); else $("#scan-status").textContent = "8〜14桁の数字を入れてください";
};

async function onJan(jan) {
  stopScan();
  try {
    const { data, error } = await sb.from("products").select("*").eq("jan", jan).maybeSingle();
    if (error) throw error;
    if (data) {
      productCache.set(data.id, data);
      return recordProduct(data);
    }
    openProductDialog({ jan });
    lookupOpenFoodFacts(jan);
  } catch (e) { fail(e); }
}

// Open Food Facts（読み取りの補助。日本の商品は載っていないことも多い）
async function lookupOpenFoodFacts(jan) {
  try {
    const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${jan}.json?fields=product_name,brands,nutriments,serving_size`);
    const j = await res.json();
    if (j.status !== 1 || !j.product) return;
    const p = j.product, n = p.nutriments || {};
    const f = $("#product-form");
    if (!f.name.value) f.name.value = p.product_name || "";
    if (!f.brand.value) f.brand.value = p.brands || "";
    // 外部DBの値は 100g あたりとして入れる（パッケージの表示で確認・上書きする前提）
    if (!f.kcal.value && n["energy-kcal_100g"] != null) {
      f.serving.value = "100g当たり";
      f.kcal.value = n["energy-kcal_100g"];
      f.protein_g.value = n.proteins_100g ?? "";
      f.fat_g.value = n.fat_100g ?? "";
      f.carb_g.value = n.carbohydrates_100g ?? "";
      f.salt_eq_g.value = n.salt_100g ?? "";
      f.dataset.source = "external_db";
    }
    $("#product-hint").textContent = "Open Food Facts の情報を入れました。パッケージの表示と合っているか確認してください。";
  } catch { /* 補助なので失敗しても無視 */ }
}

// ---------------------------------------------------------------- 商品登録
function openProductDialog(values = {}) {
  const f = $("#product-form");
  f.reset();
  delete f.dataset.source;
  f.dataset.raw = "{}";
  for (const [k, v] of Object.entries(values)) if (f[k]) f[k].value = v ?? "";
  $("#product-hint").textContent = values.jan ? `JAN ${values.jan} は未登録です。` : "";
  $("#ocr-status").textContent = "";
  $("#product-dialog").showModal();
}
$("#new-product-btn").onclick = () => openProductDialog();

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
    for (const k of ["name", "brand", "serving", "kcal", "protein_g", "fat_g", "carb_g", "salt_eq_g"]) {
      if (data[k] != null && !(k === "name" && f.name.value) && !(k === "brand" && f.brand.value)) f[k].value = data[k];
    }
    f.dataset.source = "label_ocr";
    f.dataset.raw = JSON.stringify({ label_ocr: data });
    status.textContent = "読み取りました。数値を確認してから登録してください。" + (data.notes ? `（${data.notes}）` : "");
  } catch (err) {
    status.textContent = "読み取れませんでした: " + err.message;
  }
});
$("#product-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (e.submitter?.value !== "save") return $("#product-dialog").close();
  const f = e.target;
  if (!f.reportValidity()) return;
  const num = (k) => (f[k].value === "" ? null : parseFloat(f[k].value));
  const row = {
    jan: f.jan.value.trim() || null,
    name: f.name.value.trim(),
    brand: f.brand.value.trim() || null,
    serving: f.serving.value.trim() || null,
    kcal: num("kcal"), protein_g: num("protein_g"), fat_g: num("fat_g"), carb_g: num("carb_g"), salt_eq_g: num("salt_eq_g"),
    source: f.dataset.source || "manual",
    verified: true, // 登録画面で人が確認した
    raw: JSON.parse(f.dataset.raw || "{}"),
  };
  try {
    const { data, error } = await sb.from("products").insert(row).select().single();
    if (error) throw error;
    $("#product-dialog").close();
    productCache.set(data.id, data);
    await recordProduct(data);
  } catch (err) { fail(err); }
});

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

// ================================================================ 区分B
let venues = [], menus = [];
async function loadVenues(selectId) {
  const { data, error } = await sb.from("venues").select("id,name").order("name");
  if (error) throw error;
  venues = data;
  $("#venue").innerHTML = venues.length
    ? venues.map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join("")
    : "<option value=''>（店を追加してください）</option>";
  if (selectId) $("#venue").value = selectId;
  await loadMenus();
}
async function loadMenus(selectId) {
  const venueId = $("#venue").value;
  menus = [];
  if (venueId) {
    const { data, error } = await sb.from("menus").select("id,name,category_id,category_path").eq("venue_id", venueId).order("name");
    if (error) throw error;
    menus = data;
  }
  $("#menu").innerHTML = menus.length
    ? menus.map((m) => `<option value="${m.id}">${esc(m.name)}${m.category_path ? "（" + esc(m.category_path) + "）" : ""}</option>`).join("")
    : "<option value=''>（メニューを追加してください）</option>";
  if (selectId) $("#menu").value = selectId;
}
$("#venue").onchange = () => loadMenus().catch(fail);
bindChips($("#b-size"));

$("#add-venue").onclick = async (e) => {
  e.preventDefault();
  const name = prompt("店の名前");
  if (!name?.trim()) return;
  const { data, error } = await sb.from("venues").insert({ name: name.trim() }).select("id").single();
  if (error) return fail(error);
  loadVenues(data.id).catch(fail);
};
$("#add-menu").onclick = async (e) => {
  e.preventDefault();
  const venueId = $("#venue").value;
  if (!venueId) return toast("先に店を追加してください");
  const name = prompt("メニュー名（例：醤油ラーメン）");
  if (!name?.trim()) return;
  const bRoot = taxonomy.find((t) => t.code === "B");
  const cats = leafOf(bRoot?.id);
  const pick = prompt("カテゴリの番号を選んでください\n" + cats.map((c, i) => `${i + 1}. ${c.name}`).join("\n"), String(cats.length));
  const cat = cats[parseInt(pick, 10) - 1] || cats.find((c) => c.code === "B.other");
  const { data, error } = await sb.from("menus")
    .insert({ venue_id: venueId, name: name.trim(), category_id: cat?.id, category_path: cat ? `外食/${cat.name}` : null })
    .select("id").single();
  if (error) return fail(error);
  loadMenus(data.id).catch(fail);
};
$("#b-save").onclick = async () => {
  const menu = menus.find((m) => m.id === $("#menu").value);
  if (!menu) return toast("メニューを選んでください");
  const venue = venues.find((v) => v.id === $("#venue").value);
  const size = chipValue($("#b-size"));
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
  } catch (e) { fail(e); }
};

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
  ]);
  const err = ev.error || days.error || body.error;
  if (err) return fail(err);
  const bodyBy = Object.fromEntries(body.data.map((b) => [b.local_day, b]));
  const dayBy = Object.fromEntries(days.data.map((d) => [d.local_day, d]));
  const groups = new Map();
  for (const e of ev.data) (groups.get(e.local_day) || groups.set(e.local_day, []).get(e.local_day)).push(e);
  for (const k of Object.keys(bodyBy)) if (!groups.has(k) && k >= since.slice(0, 10)) groups.set(k, []);
  const keys = [...groups.keys()].sort().reverse();
  $("#history").innerHTML = keys.map((day) => {
    const d = dayBy[day] || {}, b = bodyBy[day] || {};
    const label = new Date(day + "T00:00:00").toLocaleDateString("ja-JP", { month: "numeric", day: "numeric", weekday: "short" });
    return `<div class="card">
      <h3>${label}</h3>
      <p class="totals">${r1(d.kcal)} kcal ・ P ${r1(d.protein_g)}g ・ 塩 ${r1(d.salt_eq_g)}g
        ${b.weight_kg_first ? ` ・ 体重 ${r1(b.weight_kg_first)}kg` : ""}
        ${b.bp_sys_avg ? ` ・ 血圧 ${Math.round(b.bp_sys_avg)}/${Math.round(b.bp_dia_avg)}` : ""}</p>
      <ul class="list">${groups.get(day).map((e) => `<li data-id="${e.id}">
        <span class="tier tier-${e.tier}">${e.tier}</span>
        <span class="grow">${esc(e.label || "（不明）")}${e.quantity != 1 ? " ×" + r1(e.quantity) : ""}
          <small>${fmtTime(e.eaten_at)} ${r1(e.kcal)}kcal 塩${r1(e.salt_eq_g)}g</small></span>
        <button class="small danger">削除</button></li>`).join("")}</ul>
    </div>`;
  }).join("") || "<p class='sub'>まだ記録がありません</p>";
}
$("#history").addEventListener("click", async (e) => {
  const li = e.target.closest("button")?.closest("li[data-id]");
  if (!li || !confirm("この記録を削除しますか？")) return;
  const { error } = await sb.from("intake_events").delete().eq("id", li.dataset.id);
  if (error) fail(error); else { loadHistory(); loadQuickLists(); }
});

sb.auth.onAuthStateChange((event) => { if (event === "SIGNED_OUT") location.reload(); });
showByAuth();
