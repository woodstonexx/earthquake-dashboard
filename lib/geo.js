'use strict';

// ============================================================
// 地理計算ユーティリティ
//   震央距離・震源距離（斜距離）・方位角を求める
// ============================================================

// WGS84 の赤道半径・扁平率から求めた平均半径（km）
const EARTH_RADIUS_KM = 6371.0088;

const toRad = (deg) => (deg * Math.PI) / 180;
const toDeg = (rad) => (rad * 180) / Math.PI;

/**
 * 2地点間の大円距離（km）を Haversine 式で求める。
 * 数百 km 規模では測地線距離との差は 0.5% 程度で、
 * 震度推定の精度（±0.5 程度）に対して十分小さい。
 */
function epicentralDistanceKm(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * 震源距離（斜距離, km）。
 * 震央距離と震源の深さから三平方の定理で求める。
 */
function hypocentralDistanceKm(epicentralKm, depthKm) {
  return Math.sqrt(epicentralKm ** 2 + Math.max(0, depthKm) ** 2);
}

/**
 * 地点1から見た地点2の方位角（度, 真北0・時計回り）。
 * 「北北東の方角で発生」といった表示に使う。
 */
function bearingDeg(lat1, lon1, lat2, lon2) {
  const φ1 = toRad(lat1);
  const φ2 = toRad(lat2);
  const Δλ = toRad(lon2 - lon1);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

// 16方位のラベル（方位角 0 度から 22.5 度刻み）
const COMPASS_16 = [
  '北', '北北東', '北東', '東北東', '東', '東南東', '南東', '南南東',
  '南', '南南西', '南西', '西南西', '西', '西北西', '北西', '北北西',
];

/** 方位角（度）を16方位の日本語ラベルに変換する。 */
function bearingLabel(deg) {
  const idx = Math.round(((deg % 360) + 360) % 360 / 22.5) % 16;
  return COMPASS_16[idx];
}

module.exports = {
  EARTH_RADIUS_KM,
  epicentralDistanceKm,
  hypocentralDistanceKm,
  bearingDeg,
  bearingLabel,
};
