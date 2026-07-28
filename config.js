'use strict';

// ============================================================
// 設定の読み込みとバリデーション
//
//   config.json（無ければ config.example.json）を読み、
//   既定値とマージしたうえで値の妥当性を検証する。
//   自宅の緯度・経度など「間違っていると警報が無意味になる」項目は
//   起動時にエラーで落として気づけるようにしている。
// ============================================================

const fs = require('fs');
const path = require('path');

const CONFIG_PATH  = process.env.EEW_CONFIG || path.join(__dirname, 'config.json');
const EXAMPLE_PATH = path.join(__dirname, 'config.example.json');

// ------------------------------------------------------------
// 既定値
// ------------------------------------------------------------
const DEFAULTS = {
  home: {
    name: '自宅',
    latitude: null,
    longitude: null,
    vs30: 350,
    arv: null,
    building: {
      enabled: false,
      totalFloors: 1,
      myFloor: 1,
      floorHeightM: 3.0,
      structure: 'rc',
      topAmplification: 2.5,
      longPeriod: true,
      longPeriodMaxGain: 1.2,
    },
  },
  alert: {
    useBuildingIntensity: true,
    noticeIntensity: 2.5,
    alertIntensity: 3.5,
    dangerIntensity: 4.5,
    minMagnitude: 3.5,
    safetyMargin: 0.3,
    faultType: 'crustal',
    faultExtentCorrection: true,
    includeTraining: false,
    reAlertOnEscalation: true,
    escalationStepIntensity: 0.5,
    cooldownSec: 8,
    sound:   { enabled: false, command: null, args: [] },
    speech:  { enabled: false, command: null, args: [] },
    gpio:    { enabled: false, durationSec: 10, onCommand: null, onArgs: [], offCommand: null, offArgs: [] },
    webhook: { enabled: false, url: null, method: 'POST', contentType: 'text/plain', headers: {}, timeoutMs: 4000 },
  },
  sources: {
    p2p: true,
    wolfx: true,
  },
  server: {
    port: 3000,
    allowTestAlert: true,
  },
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 既定値に利用者の設定を再帰的に重ねる（配列は丸ごと置き換える）。 */
function deepMerge(base, override) {
  if (!isPlainObject(override)) return base;
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const [key, value] of Object.entries(override)) {
    out[key] = isPlainObject(value) && isPlainObject(base[key])
      ? deepMerge(base[key], value)
      : value;
  }
  return out;
}

// ------------------------------------------------------------
// 環境変数による上書き
//   systemd から一部だけ差し替えたいときのための逃げ道
// ------------------------------------------------------------
const ENV_OVERRIDES = [
  ['EEW_HOME_LAT',        (c, v) => { c.home.latitude  = Number(v); }],
  ['EEW_HOME_LON',        (c, v) => { c.home.longitude = Number(v); }],
  ['EEW_HOME_FLOOR',      (c, v) => { c.home.building.myFloor = Number(v); }],
  ['EEW_ALERT_INTENSITY', (c, v) => { c.alert.alertIntensity = Number(v); }],
  ['PORT',                (c, v) => { c.server.port = Number(v); }],
];

function applyEnvOverrides(config) {
  for (const [name, apply] of ENV_OVERRIDES) {
    if (process.env[name] !== undefined && process.env[name] !== '') {
      apply(config, process.env[name]);
    }
  }
  return config;
}

// ------------------------------------------------------------
// バリデーション
// ------------------------------------------------------------
const VALID_STRUCTURES = ['rc', 'src', 's'];
const VALID_FAULT_TYPES = ['crustal', 'interplate', 'intraplate'];

/**
 * 設定値を検証する。
 * @returns {{errors: string[], warnings: string[]}}
 */
function validate(config) {
  const errors = [];
  const warnings = [];
  const { home, alert, server } = config;

  // --- 自宅の位置（最重要） ---
  if (!Number.isFinite(home.latitude) || !Number.isFinite(home.longitude)) {
    errors.push('home.latitude / home.longitude に自宅の緯度・経度を数値で設定してください。');
  } else {
    if (home.latitude < -90 || home.latitude > 90) {
      errors.push(`home.latitude が範囲外です: ${home.latitude}`);
    }
    if (home.longitude < -180 || home.longitude > 180) {
      errors.push(`home.longitude が範囲外です: ${home.longitude}`);
    }
    // 日本国内かどうかの目安（国外なら距離減衰式の適用外なので警告）
    const inJapan = home.latitude >= 20 && home.latitude <= 46
      && home.longitude >= 122 && home.longitude <= 154;
    if (!inJapan) {
      warnings.push(
        `自宅の座標(${home.latitude}, ${home.longitude})が日本国内の範囲外です。` +
        ' 緯度と経度を逆に書いていないか確認してください。'
      );
    }
  }

  // --- 地盤 ---
  if (home.arv !== null && home.arv !== undefined) {
    if (!Number.isFinite(home.arv) || home.arv <= 0) {
      errors.push('home.arv は正の数か null にしてください。');
    } else if (home.arv > 4) {
      warnings.push(`home.arv = ${home.arv} は非常に大きい値です（一般的には 0.7〜2.5 程度）。`);
    }
  } else if (!Number.isFinite(home.vs30) || home.vs30 <= 0) {
    errors.push('home.vs30 は正の数で設定してください（分からなければ 350 程度）。');
  } else if (home.vs30 < 100 || home.vs30 > 1500) {
    warnings.push(`home.vs30 = ${home.vs30} は式の適用範囲(100〜1500 m/s)外です。境界値に丸めて計算します。`);
  }

  // --- 建物 ---
  const b = home.building;
  if (b.enabled) {
    if (!Number.isInteger(b.totalFloors) || b.totalFloors < 1) {
      errors.push('home.building.totalFloors は1以上の整数で設定してください。');
    }
    if (!Number.isInteger(b.myFloor) || b.myFloor < 1) {
      errors.push('home.building.myFloor は1以上の整数で設定してください。');
    }
    if (Number.isInteger(b.totalFloors) && Number.isInteger(b.myFloor) && b.myFloor > b.totalFloors) {
      errors.push(`home.building.myFloor(${b.myFloor}) が totalFloors(${b.totalFloors}) を超えています。`);
    }
    if (!Number.isFinite(b.floorHeightM) || b.floorHeightM <= 0) {
      errors.push('home.building.floorHeightM は正の数で設定してください（一般的なマンションで 3.0 前後）。');
    }
    if (!VALID_STRUCTURES.includes(b.structure)) {
      errors.push(`home.building.structure は ${VALID_STRUCTURES.join(' / ')} のいずれかにしてください。`);
    }
    if (!Number.isFinite(b.topAmplification) || b.topAmplification < 1) {
      errors.push('home.building.topAmplification は 1 以上の数値で設定してください。');
    } else if (b.topAmplification > 5) {
      warnings.push(`home.building.topAmplification = ${b.topAmplification} は過大です（目安は 2〜3）。`);
    }
  }

  // --- しきい値 ---
  const thresholds = ['noticeIntensity', 'alertIntensity', 'dangerIntensity'];
  for (const key of thresholds) {
    if (!Number.isFinite(alert[key])) {
      errors.push(`alert.${key} は数値（計測震度）で設定してください。`);
    }
  }
  if (thresholds.every((k) => Number.isFinite(alert[k]))) {
    if (!(alert.noticeIntensity <= alert.alertIntensity && alert.alertIntensity <= alert.dangerIntensity)) {
      errors.push('alert のしきい値は noticeIntensity ≦ alertIntensity ≦ dangerIntensity の順にしてください。');
    }
  }
  if (!VALID_FAULT_TYPES.includes(alert.faultType)) {
    errors.push(`alert.faultType は ${VALID_FAULT_TYPES.join(' / ')} のいずれかにしてください。`);
  }
  if (!Number.isFinite(alert.safetyMargin)) {
    errors.push('alert.safetyMargin は数値で設定してください。');
  }

  // --- 外部コマンド ---
  for (const key of ['sound', 'speech']) {
    if (alert[key].enabled && !alert[key].command) {
      errors.push(`alert.${key}.enabled が true ですが command が未設定です。`);
    }
  }
  if (alert.gpio.enabled && !alert.gpio.onCommand) {
    errors.push('alert.gpio.enabled が true ですが onCommand が未設定です。');
  }
  if (alert.webhook.enabled) {
    if (!alert.webhook.url) {
      errors.push('alert.webhook.enabled が true ですが url が未設定です。');
    } else if (!/^https?:\/\//.test(alert.webhook.url)) {
      errors.push('alert.webhook.url は http(s):// で始まる URL にしてください。');
    }
  }

  // --- サーバー ---
  if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) {
    errors.push('server.port は 1〜65535 の整数で設定してください。');
  }

  // --- データソース ---
  if (!config.sources.p2p && !config.sources.wolfx) {
    errors.push('sources.p2p と sources.wolfx の少なくとも一方は true にしてください。');
  }

  return { errors, warnings };
}

// ------------------------------------------------------------
// 読み込み
// ------------------------------------------------------------

/**
 * 設定を読み込んで検証する。
 * @returns {{config: object, path: string, usingExample: boolean, warnings: string[]}}
 * @throws {Error} 設定に致命的な誤りがある場合
 */
function load() {
  let filePath = CONFIG_PATH;
  let usingExample = false;

  if (!fs.existsSync(filePath)) {
    if (!fs.existsSync(EXAMPLE_PATH)) {
      throw new Error(`設定ファイルが見つかりません: ${CONFIG_PATH}`);
    }
    filePath = EXAMPLE_PATH;
    usingExample = true;
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    throw new Error(`設定ファイルの JSON を解析できませんでした (${filePath}): ${e.message}`);
  }

  const config = applyEnvOverrides(deepMerge(DEFAULTS, raw));
  const { errors, warnings } = validate(config);

  if (errors.length > 0) {
    throw new Error(
      `設定ファイル(${filePath})に問題があります:\n` +
      errors.map((e) => `  - ${e}`).join('\n')
    );
  }

  return { config, path: filePath, usingExample, warnings };
}

module.exports = { load, validate, deepMerge, DEFAULTS, CONFIG_PATH, EXAMPLE_PATH };
