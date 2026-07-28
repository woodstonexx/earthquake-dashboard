'use strict';

// ============================================================
// 自宅地点の揺れ推定エンジン
//
// 緊急地震速報の速報値（震源の緯度・経度・深さ・マグニチュード）から
// 自宅地点の計測震度を推定し、さらにマンション高層階での
// 揺れの増幅を加味した「体感震度」を求める。
//
// 計算の流れ:
//   1. 震源距離 X を求める                       … geo.js
//   2. 距離減衰式で工学的基盤（Vs=600m/s）の PGV … 司・翠川 (1999)
//   3. 表層地盤の増幅度 ARV を掛けて地表 PGV     … 藤本・翠川 (2006)
//   4. PGV から計測震度へ換算                    … 翠川ほか (1999)
//   5. 建物の応答倍率を掛けて居住階の体感震度     … 簡易モデル（後述）
//
// 注意: 1〜4 は防災分野で広く使われる経験式だが、
//       速報値そのものに誤差があるため推定震度の誤差は ±1 程度ある。
//       5 は厳密な構造解析ではなく、経験則にもとづく簡易補正である。
// ============================================================

const { epicentralDistanceKm, hypocentralDistanceKm, bearingDeg, bearingLabel } = require('./geo');

// ------------------------------------------------------------
// 定数
// ------------------------------------------------------------

// P波・S波の平均的な伝播速度（km/s）。
// 緊急地震速報の主要動到達予想でも同程度の値が使われる。
const P_WAVE_VELOCITY_KMS = 6.9;
const S_WAVE_VELOCITY_KMS = 3.5;

// 司・翠川 (1999) の震源特性補正項 d（地震タイプ別）
const FAULT_TYPE_ADJUSTMENT = {
  crustal:    0.00,  // 内陸地殻内地震
  interplate: -0.02, // プレート間地震（海溝型）
  intraplate: 0.12,  // 海洋プレート内地震（スラブ内）
};

// 建物の一次固有周期を高さから概算する係数（建築基準法施行令88条の Rt 算定式に準拠）
// T = h * (0.02 + 0.01 * α)   α: 鉄骨造の割合
const STRUCTURE_PERIOD_COEFFICIENT = {
  rc:  0.020, // 鉄筋コンクリート造
  src: 0.025, // 鉄骨鉄筋コンクリート造
  s:   0.030, // 鉄骨造
};

// 計測震度 → 震度階級の対応表（気象庁）
const INTENSITY_SCALE_TABLE = [
  { min: 6.5, code: 70, label: '震度7' },
  { min: 6.0, code: 60, label: '震度6強' },
  { min: 5.5, code: 55, label: '震度6弱' },
  { min: 5.0, code: 50, label: '震度5強' },
  { min: 4.5, code: 45, label: '震度5弱' },
  { min: 3.5, code: 40, label: '震度4' },
  { min: 2.5, code: 30, label: '震度3' },
  { min: 1.5, code: 20, label: '震度2' },
  { min: 0.5, code: 10, label: '震度1' },
  { min: -Infinity, code: 0, label: '震度0' },
];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ------------------------------------------------------------
// 各段階の計算
// ------------------------------------------------------------

/**
 * 表層30m平均S波速度 AVS30 から表層地盤増幅度 ARV を求める。
 * 藤本・翠川 (2006): log10(ARV) = 1.83 - 0.66 * log10(AVS30)
 * 工学的基盤（Vs=600m/s）に対する地表の速度増幅度で、AVS30=600 のとき約 1.0 になる。
 *
 * @param {number} avs30 表層30m平均S波速度（m/s）。適用範囲は 100〜1500。
 */
function arvFromVs30(avs30) {
  const v = clamp(avs30, 100, 1500);
  return 10 ** (1.83 - 0.66 * Math.log10(v));
}

/**
 * 司・翠川 (1999) の距離減衰式で工学的基盤（Vs=600m/s）上の最大速度 PGV を求める。
 *
 *   log10(PGV600) = 0.58*Mw + 0.0038*D + d - 1.29
 *                   - log10(X + 0.0028 * 10^(0.50*Mw)) - 0.002*X
 *
 * @param {number} mw      モーメントマグニチュード（速報値の M で代用する）
 * @param {number} depthKm 震源の深さ（km）
 * @param {number} distKm  断層最短距離（km）。速報値では震源距離で代用する
 * @param {string} faultType crustal / interplate / intraplate
 * @returns {number} 工学的基盤上の最大速度（cm/s）
 */
function pgvOnBedrock(mw, depthKm, distKm, faultType = 'crustal') {
  const d = FAULT_TYPE_ADJUSTMENT[faultType] ?? 0;

  // 深さ 0 km や距離 0 km で発散しないよう下限を設ける
  const D = clamp(depthKm, 0, 200);
  const X = Math.max(distKm, 1);

  const log10Pgv =
    0.58 * mw +
    0.0038 * D +
    d -
    1.29 -
    Math.log10(X + 0.0028 * 10 ** (0.50 * mw)) -
    0.002 * X;

  return 10 ** log10Pgv;
}

/**
 * 断層の広がりを考慮して、距離減衰式に渡す距離を短くする補正量（km）を求める。
 *
 * 司・翠川の式が本来求めるのは「断層面までの最短距離」だが、
 * 緊急地震速報の速報値には震源（破壊開始点）しか含まれない。
 * M8〜9 級の地震では断層長が数百 km に達するため、
 * 震源距離をそのまま使うと揺れを大幅に過小評価してしまう。
 * （例: 東北地方太平洋沖地震クラスで震度2階級ほど低く出る）
 *
 * そこで Wells & Coppersmith (1994) の経験式で断層長を概算し、
 * その一部を震央距離から差し引く。破壊がどちら向きに進むかは
 * 速報時点では分からないため、半長をそのまま引くと今度は過大評価になる。
 * 半長の半分を引く程度が実際の観測震度によく合う。
 *
 * M6 程度では補正量は数 km にとどまり、通常の地震の推定には影響しない。
 */
function faultExtentCorrectionKm(mw) {
  const lengthKm = 10 ** (0.5 * mw - 1.85); // 断層長（km）
  return 0.25 * lengthKm;                    // 半長の半分
}

/**
 * 地表の最大速度 PGV（cm/s）から計測震度を求める。
 * 翠川・藤本・村松 (1999): I = 2.68 + 1.72 * log10(PGV)
 */
function pgvToIntensity(pgvCmS) {
  if (!(pgvCmS > 0)) return 0;
  return 2.68 + 1.72 * Math.log10(pgvCmS);
}

/** 計測震度から震度階級（コードとラベル）を求める。 */
function intensityToScale(intensity) {
  const hit = INTENSITY_SCALE_TABLE.find((row) => intensity >= row.min);
  return { code: hit.code, label: hit.label };
}

/**
 * 建物の一次固有周期（秒）を概算する。
 * @param {number} heightM   建物高さ（m）
 * @param {string} structure rc / src / s
 */
function naturalPeriodSec(heightM, structure = 'rc') {
  const coef = STRUCTURE_PERIOD_COEFFICIENT[structure] ?? STRUCTURE_PERIOD_COEFFICIENT.rc;
  return coef * heightM;
}

/**
 * 建物の揺れの増幅倍率（地表の PGV に対する倍率）を求める。
 *
 * 2つの効果を掛け合わせている。
 *
 * (a) 階数による増幅
 *     一次モードの変形は上階ほど大きい。最上階の倍率を topAmplification とし、
 *     そこまで高さに比例して増える逆三角形分布で近似する。
 *       倍率 = 1 + (topAmplification - 1) * (居住階の高さ / 建物高さ)
 *
 * (b) 長周期地震動による追加増幅
 *     規模の大きい地震ほど、また震源から遠いほど、短周期成分が先に減衰して
 *     長周期成分が相対的に卓越する。周期の長い高層建物はこれと共振しやすく、
 *     震度の割に大きく長く揺れる。マグニチュード・震源距離・建物周期の
 *     3つから 1.0〜(1+longPeriodMaxGain) 倍の係数を作って掛ける。
 *
 * (b) は構造解析にもとづく厳密な値ではなく、
 * 「高層階は遠い大地震でよく揺れる」という経験則を数式化した簡易補正である。
 *
 * @returns {{factor:number, floorFactor:number, longPeriodFactor:number,
 *            periodSec:number, heightM:number, myHeightM:number}}
 */
function buildingAmplification(building, quake) {
  const {
    totalFloors = 1,
    myFloor = 1,
    floorHeightM = 3.0,
    structure = 'rc',
    topAmplification = 2.5,
    longPeriod = true,
    longPeriodMaxGain = 1.2,
  } = building || {};

  const floors = Math.max(1, totalFloors);
  const floor = clamp(myFloor, 1, floors);

  const heightM = floors * floorHeightM;
  const myHeightM = floor * floorHeightM;
  const periodSec = naturalPeriodSec(heightM, structure);
  const heightRatio = myHeightM / heightM;

  // (b) 長周期地震動による追加増幅（最上階での値）
  let longPeriodFactor = 1;
  if (longPeriod) {
    // マグニチュード: M6.5 で効き始め、M8.5 で最大
    const mFactor = clamp((quake.magnitude - 6.5) / 2.0, 0, 1);
    // 震源距離: 50km 以遠から効き始め、300km 以遠で最大
    const dFactor = clamp((quake.distanceKm - 50) / 250, 0, 1);
    // 建物周期: 1.0秒（おおむね20階相当）から効き始め、3.0秒で最大
    const tFactor = clamp((periodSec - 1.0) / 2.0, 0, 1);
    longPeriodFactor = 1 + longPeriodMaxGain * mFactor * dFactor * tFactor;
  }

  // (a) 階数による増幅。
  // 長周期の増幅も建物が揺れることで生じるものなので、
  // (b) を最上階での倍率として組み込んだうえで高さに比例させる。
  // こうすると1階は長周期地震動でも地表とほぼ同じ揺れになる。
  const topFactor = Math.max(1, topAmplification) * longPeriodFactor;
  const factor = 1 + (topFactor - 1) * heightRatio;

  // 長周期を除いた、階数だけによる増幅（内訳の表示用）
  const floorFactor = 1 + (Math.max(1, topAmplification) - 1) * heightRatio;

  return {
    factor,
    floorFactor,
    longPeriodFactor,
    periodSec,
    heightM,
    myHeightM,
  };
}

/**
 * 長周期地震動階級の「目安」を推定する。
 *
 * 気象庁の長周期地震動階級は周期 1.6〜7.8 秒の絶対速度応答スペクトル（h=5%）の
 * 最大値で決まる。ここでは建物周期での応答をおおまかに
 *   Sva ≒ 地表PGV × 減衰5%の速度応答倍率(≒2.5) × 長周期の卓越度
 * と見積もっている。速報値からの粗い推定であり、
 * 気象庁が観測値から発表する階級とは一致しない点に注意。
 *
 * @returns {{class:number, label:string, sva:number}|null}
 *          建物周期が階級の対象周期帯（1.6秒以上）にない場合は null
 */
function estimateLongPeriodClass(surfacePgv, periodSec, longPeriodFactor) {
  if (!(periodSec >= 1.6)) return null;

  const sva = surfacePgv * 2.5 * longPeriodFactor;

  let cls = 0;
  if (sva >= 100) cls = 4;
  else if (sva >= 40) cls = 3;
  else if (sva >= 15) cls = 2;
  else if (sva >= 5) cls = 1;

  const LABELS = [
    '階級0（ほとんど揺れを感じない）',
    '階級1（室内でわずかに揺れを感じる）',
    '階級2（物につかまりたいと感じる）',
    '階級3（立っているのが困難）',
    '階級4（立っていられず、はわないと動けない）',
  ];

  return { class: cls, label: LABELS[cls], sva };
}

/**
 * 自宅地点の揺れを推定する。
 *
 * @param {object} home  設定ファイルの home セクション
 * @param {object} quake 正規化済み地震パラメータ
 *        { latitude, longitude, depth, magnitude, originTime? }
 * @param {object} [options] { faultType, safetyMargin, now }
 * @returns {object} 推定結果
 */
function estimateAtHome(home, quake, options = {}) {
  const {
    faultType = 'crustal',
    safetyMargin = 0,
    faultExtentCorrection = true,
    now = Date.now(),
  } = options;

  const epicentralKm = epicentralDistanceKm(
    home.latitude, home.longitude, quake.latitude, quake.longitude,
  );
  const distanceKm = hypocentralDistanceKm(epicentralKm, quake.depth);
  const bearing = bearingDeg(home.latitude, home.longitude, quake.latitude, quake.longitude);

  // 距離減衰式にだけ使う補正済み距離。
  // 震央距離や主要動の到達時刻は補正しない素の値をそのまま使う。
  const correctionKm = faultExtentCorrection ? faultExtentCorrectionKm(quake.magnitude) : 0;
  const attenuationDistanceKm = hypocentralDistanceKm(
    Math.max(0, epicentralKm - correctionKm), quake.depth,
  );

  // 表層地盤増幅度: 設定に arv があればそれを、なければ vs30 から求める
  const arv = Number.isFinite(home.arv) && home.arv > 0
    ? home.arv
    : arvFromVs30(Number.isFinite(home.vs30) ? home.vs30 : 350);

  // 1〜4: 地表の推定震度
  const bedrockPgv = pgvOnBedrock(quake.magnitude, quake.depth, attenuationDistanceKm, faultType);
  const surfacePgv = bedrockPgv * arv;
  const groundIntensity = pgvToIntensity(surfacePgv);

  // 5: 居住階の体感震度
  const buildingEnabled = home.building && home.building.enabled !== false;
  const amp = buildingAmplification(home.building || {}, {
    magnitude: quake.magnitude,
    distanceKm,
  });
  const floorPgv = buildingEnabled ? surfacePgv * amp.factor : surfacePgv;
  const floorIntensity = buildingEnabled ? pgvToIntensity(floorPgv) : groundIntensity;

  // 速報値の誤差（特に第1報の M）を見込んだ安全側マージン
  const groundIntensityAdj = groundIntensity + safetyMargin;
  const floorIntensityAdj = floorIntensity + safetyMargin;

  // 主要動（S波）・初期微動（P波）の到達予想
  const originMs = quake.originTime ? new Date(quake.originTime).getTime() : null;
  const sTravelSec = distanceKm / S_WAVE_VELOCITY_KMS;
  const pTravelSec = distanceKm / P_WAVE_VELOCITY_KMS;
  const sArrivalMs = originMs === null ? null : originMs + sTravelSec * 1000;
  const pArrivalMs = originMs === null ? null : originMs + pTravelSec * 1000;

  const longPeriodClass = buildingEnabled
    ? estimateLongPeriodClass(surfacePgv, amp.periodSec, amp.longPeriodFactor)
    : null;

  return {
    // 位置関係
    epicentralDistanceKm: epicentralKm,
    hypocentralDistanceKm: distanceKm,
    attenuationDistanceKm,
    faultExtentCorrectionKm: correctionKm,
    bearingDeg: bearing,
    bearingLabel: bearingLabel(bearing),

    // 地盤
    arv,
    bedrockPgv,
    surfacePgv,

    // 地表の推定震度
    groundIntensity: groundIntensityAdj,
    groundScale: intensityToScale(groundIntensityAdj),

    // 居住階の推定体感震度
    building: buildingEnabled ? {
      applied: true,
      floor: clamp(home.building.myFloor ?? 1, 1, Math.max(1, home.building.totalFloors ?? 1)),
      totalFloors: home.building.totalFloors ?? 1,
      heightM: amp.heightM,
      myHeightM: amp.myHeightM,
      periodSec: amp.periodSec,
      amplification: amp.factor,
      floorFactor: amp.floorFactor,
      longPeriodFactor: amp.longPeriodFactor,
      pgv: floorPgv,
    } : { applied: false },
    floorIntensity: floorIntensityAdj,
    floorScale: intensityToScale(floorIntensityAdj),
    longPeriodClass,

    // 到達予想
    sTravelSec,
    pTravelSec,
    sArrivalMs,
    pArrivalMs,
    // 主要動到達までの残り秒数（負ならすでに到達済み）
    secondsUntilS: sArrivalMs === null ? null : (sArrivalMs - now) / 1000,
    secondsUntilP: pArrivalMs === null ? null : (pArrivalMs - now) / 1000,

    safetyMargin,
    faultType,
  };
}

module.exports = {
  P_WAVE_VELOCITY_KMS,
  S_WAVE_VELOCITY_KMS,
  FAULT_TYPE_ADJUSTMENT,
  STRUCTURE_PERIOD_COEFFICIENT,
  arvFromVs30,
  faultExtentCorrectionKm,
  pgvOnBedrock,
  pgvToIntensity,
  intensityToScale,
  naturalPeriodSec,
  buildingAmplification,
  estimateLongPeriodClass,
  estimateAtHome,
};
