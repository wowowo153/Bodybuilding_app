// 目標の栄養量（1日あたり）を計算する。画面に依存しない純粋な関数だけを置く。
//
// 出典
//   基礎代謝量 … 国立健康・栄養研究所の式（Ganpule AA, et al. Eur J Clin Nutr 2007;61:1256-61）
//                日本人の食事摂取基準でも個人の推定に使える式として紹介されている。
//   身体活動レベル・PFC・食塩 … 厚生労働省「日本人の食事摂取基準（2025年版）」
//   ボディメイク時のたんぱく質 … Morton RW, et al. Br J Sports Med 2018;52:376-84
//                （筋トレ時の効果は 1.6g/kg/日 前後で頭打ち、95%信頼区間の上限 2.2g/kg/日）
//   減量 -15%・増量 +10% … アプリ独自の目安（後で体重の推移から補正する前提）

// 身体活動レベル（食事摂取基準2025年版、18〜64歳 / 65〜74歳 / 75歳以上）
const PAL = {
  low:    [1.50, 1.50, 1.40],
  normal: [1.75, 1.70, 1.70],
  high:   [2.00, 1.90, 1.70], // 75歳以上の「高い」は基準に値がないので「ふつう」と同じにする
};
export const ACTIVITY_LABEL = {
  low: "低い（座っている時間が長い）",
  normal: "ふつう（座り仕事＋通勤・家事・軽い運動）",
  high: "高い（立ち仕事・力仕事、または運動習慣が多い）",
};
const GOAL_FACTOR = { lose: 0.85, maintain: 1.0, gain: 1.10 };
export const GOAL_LABEL = { lose: "減量（−15%）", maintain: "維持", gain: "増量（＋10%）" };

export function ageOn(birthDate, day = new Date()) {
  const b = new Date(birthDate + "T00:00:00"), d = new Date(day);
  let a = d.getFullYear() - b.getFullYear();
  if (d.getMonth() < b.getMonth() || (d.getMonth() === b.getMonth() && d.getDate() < b.getDate())) a--;
  return a;
}

// 国立健康・栄養研究所の式（kcal/日）
export function bmrKcal({ sex, weightKg, heightCm, age }) {
  const k = sex === "male" ? 0.4235 : 0.9708;
  return ((0.0481 * weightKg + 0.0234 * heightCm - 0.0138 * age - k) * 1000) / 4.186;
}

export function palOf(level, age) {
  const i = age < 65 ? 0 : age < 75 ? 1 : 2;
  return (PAL[level] || PAL.normal)[i];
}

// たんぱく質の目標量（%エネルギー）の下限。上限はどの年齢も20%
const proteinMinPct = (age) => (age < 50 ? 13 : age < 65 ? 14 : 15);

/**
 * 1日の目標を返す。各栄養素は { min, max, target } （g または kcal）。
 *   min/max が null の側は「制限なし」。target は表示上の目安（範囲の中央など）。
 */
export function calcTargets(profile, weightKg, day = new Date()) {
  const age = ageOn(profile.birth_date, day);
  const bmr = bmrKcal({ sex: profile.sex, weightKg, heightCm: +profile.height_cm, age });
  const pal = palOf(profile.activity_level, age);
  const tdee = bmr * pal;
  const kcal = tdee * (GOAL_FACTOR[profile.goal] ?? 1);

  const pctRange = (lo, hi, kcalPerG) => ({ min: (kcal * lo) / 100 / kcalPerG, max: (kcal * hi) / 100 / kcalPerG });
  let protein, fat, carb;
  fat = pctRange(20, 30, 9);
  if (profile.pfc_mode === "bodymake") {
    protein = { min: 1.6 * weightKg, max: 2.2 * weightKg };
    // 炭水化物は残り（たんぱく質を範囲の中央、脂質を20〜30%としたときの残り）
    const pMid = (protein.min + protein.max) / 2;
    carb = { min: Math.max(0, (kcal * 0.7 - pMid * 4) / 4), max: Math.max(0, (kcal * 0.8 - pMid * 4) / 4) };
  } else {
    protein = pctRange(proteinMinPct(age), 20, 4);
    carb = pctRange(50, 65, 4);
  }
  for (const r of [protein, fat, carb]) r.target = (r.min + r.max) / 2;

  const saltMax = profile.salt_mode === "bp" ? 6.0 : profile.sex === "male" ? 7.5 : 6.5;
  return {
    age, bmr, pal, tdee, weightKg,
    kcal: { min: kcal * 0.95, max: kcal * 1.05, target: kcal }, // ±5% は「ほぼ目標どおり」とみなす幅
    protein, fat, carb,
    salt: { min: null, max: saltMax, target: saltMax },
  };
}

/**
 * 摂取量と目標を比べる。
 *   status: "low"（不足） / "ok"（範囲内） / "high"（過剰）
 *   diff  : 範囲の外側にどれだけはみ出したか（不足は負、過剰は正、範囲内は 0）
 */
export function compare(intake, range) {
  const v = intake ?? 0;
  if (range.min != null && v < range.min) return { status: "low", diff: v - range.min };
  if (range.max != null && v > range.max) return { status: "high", diff: v - range.max };
  // 食塩のように上限だけのものは「未満」なので、ちょうど上限は過剰扱い
  if (range.min == null && range.max != null && v >= range.max) return { status: "high", diff: v - range.max };
  return { status: "ok", diff: 0 };
}
