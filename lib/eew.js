'use strict';

// ============================================================
// 緊急地震速報（EEW）の正規化
//
//   データソースごとにフィールド名も型もバラバラなので、
//   ここで共通の形に揃えてから推定エンジンへ渡す。
//
//   対応ソース:
//     - P2P地震情報 JSON API v2 の code 556（緊急地震速報 警報）
//     - Wolfx Open API の jma_eew（予報・警報の両方）
// ============================================================

/**
 * 日本の防災情報でよく使われる "YYYY/MM/DD hh:mm:ss(.sss)" 形式を Date に変換する。
 * これらの API はタイムゾーンを付けずに日本時間で時刻を返すため、
 * 実行環境のタイムゾーン設定に左右されないよう +09:00 を明示して解釈する。
 *
 * @returns {Date|null} 解析できない場合は null
 */
function parseJstDate(str) {
  if (!str || typeof str !== 'string') return null;
  const m = str.trim().match(
    /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3}))?/
  );
  if (!m) {
    const fallback = new Date(str);
    return Number.isNaN(fallback.getTime()) ? null : fallback;
  }
  const [, y, mo, d, h, mi, s = '0', ms = '0'] = m;
  const iso =
    `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}` +
    `T${h.padStart(2, '0')}:${mi}:${s.padStart(2, '0')}.${ms.padEnd(3, '0')}+09:00`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * 数値として妥当なものだけ返す。
 * P2P地震情報は値が不明なとき -200（座標）や -1（深さ・M）を入れてくるため、
 * それらを「不明」として弾く。
 */
function numOrNull(value, { min = -Infinity, max = Infinity } = {}) {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  if (n < min || n > max) return null;
  return n;
}

/**
 * 正規化済み EEW が推定計算に使える状態かを判定する。
 * 震源の位置・深さ・マグニチュードのどれか一つでも欠けると震度は推定できない。
 */
function isEstimatable(eew) {
  return Boolean(
    eew &&
    Number.isFinite(eew.latitude) &&
    Number.isFinite(eew.longitude) &&
    Number.isFinite(eew.depth) &&
    Number.isFinite(eew.magnitude)
  );
}

/**
 * P2P地震情報 code 556（緊急地震速報 警報）を正規化する。
 * @returns {object|null} 震源情報が取れない場合も、判定できる範囲で返す
 */
function fromP2P(data) {
  if (!data || data.code !== 556) return null;

  const eq = data.earthquake || {};
  const hypo = eq.hypocenter || {};
  const issue = data.issue || {};

  const originTime = parseJstDate(eq.originTime) || parseJstDate(data.time);

  return {
    source: 'p2p',
    // P2P は eventId を文字列で持つ。無い場合は id で代用して重複判定に使う
    eventId: String(issue.eventId || data.id || ''),
    serial: numOrNull(issue.serial) ?? null,

    hypocenterName: hypo.name || hypo.reduceName || '不明',
    latitude:  numOrNull(hypo.latitude,  { min: -90,  max: 90 }),
    longitude: numOrNull(hypo.longitude, { min: -180, max: 180 }),
    depth:     numOrNull(hypo.depth,     { min: 0,    max: 700 }),
    magnitude: numOrNull(hypo.magnitude, { min: 0,    max: 10 }),

    originTime,
    announcedTime: parseJstDate(issue.time) || parseJstDate(data.time),

    // code 556 は警報のみが配信される（予報は流れてこない）
    isWarn: true,
    isFinal: false,
    isCancel: Boolean(data.cancelled),
    isTraining: issue.type === 'Training' || issue.type === '訓練',
    isAssumption: false,

    maxIntensityLabel: null,
    raw: data,
  };
}

/**
 * Wolfx Open API の jma_eew メッセージを正規化する。
 * 警報（isWarn=true）だけでなく予報も配信されるため、
 * 「震度4程度でも高層階では揺れる」といった弱めの地震も拾える。
 */
function fromWolfx(data) {
  if (!data || data.type !== 'jma_eew') return null;

  // Wolfx の JSON はマグニチュードのキーが "Magunitude"（綴りに癖がある）。
  // 将来修正される可能性を考えて両方受け付ける。
  const magnitude = numOrNull(
    data.Magunitude !== undefined ? data.Magunitude : data.Magnitude,
    { min: 0, max: 10 },
  );

  return {
    source: 'wolfx',
    eventId: String(data.EventID || ''),
    serial: numOrNull(data.Serial),

    hypocenterName: data.Hypocenter || '不明',
    latitude:  numOrNull(data.Latitude,  { min: -90,  max: 90 }),
    longitude: numOrNull(data.Longitude, { min: -180, max: 180 }),
    depth:     numOrNull(data.Depth,     { min: 0,    max: 700 }),
    magnitude,

    originTime: parseJstDate(data.OriginTime),
    announcedTime: parseJstDate(data.AnnouncedTime),

    isWarn: Boolean(data.isWarn),
    isFinal: Boolean(data.isFinal),
    isCancel: Boolean(data.isCancel),
    isTraining: Boolean(data.isTraining),
    isAssumption: Boolean(data.isAssumption),

    maxIntensityLabel: data.MaxIntensity ? `震度${data.MaxIntensity}` : null,
    raw: data,
  };
}

module.exports = { parseJstDate, numOrNull, isEstimatable, fromP2P, fromWolfx };
