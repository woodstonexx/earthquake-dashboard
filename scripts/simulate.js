'use strict';

// ============================================================
// 揺れ推定のシミュレーター（コマンドライン）
//
//   実際の地震を待たずに、任意の震源で自宅がどう揺れると
//   推定されるかを確認する。しきい値を決めるときに使う。
//
//   使い方:
//     node scripts/simulate.js --lat 38.1 --lon 142.9 --depth 24 --mag 9.0
//     node scripts/simulate.js --preset tohoku
//     node scripts/simulate.js --floors           # 階ごとの一覧を出す
//     node scripts/simulate.js --preset all       # 代表的な地震を一括で試す
// ============================================================

const configLoader = require('../config');
const { estimateAtHome } = require('../lib/intensity');

// 過去の代表的な地震（速報値ではなく確定値だが、感覚をつかむには十分）
const PRESETS = {
  tohoku:   { name: '東北地方太平洋沖地震 (2011)', lat: 38.104, lon: 142.861, depth: 24, mag: 9.0 },
  noto:     { name: '能登半島地震 (2024)',          lat: 37.498, lon: 137.271, depth: 16, mag: 7.6 },
  kumamoto: { name: '熊本地震 本震 (2016)',         lat: 32.755, lon: 130.762, depth: 12, mag: 7.3 },
  chiba:    { name: '千葉県北西部 (2021)',          lat: 35.581, lon: 139.949, depth: 75, mag: 5.9 },
  osaka:    { name: '大阪府北部 (2018)',            lat: 34.844, lon: 135.622, depth: 13, mag: 6.1 },
  tokyo:    { name: '首都直下 想定 M7.3',           lat: 35.700, lon: 139.800, depth: 30, mag: 7.3 },
  nankai:   { name: '南海トラフ 想定 M8.7',         lat: 33.000, lon: 136.000, depth: 20, mag: 8.7 },
};

/** `--key value` 形式の引数を素朴に解釈する。 */
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

function printUsage() {
  console.log(`
使い方:
  node scripts/simulate.js [オプション]

オプション:
  --lat <緯度>      震央の緯度
  --lon <経度>      震央の経度
  --depth <km>      震源の深さ（既定: 20）
  --mag <M>         マグニチュード（既定: 7.0）
  --preset <名前>   プリセットを使う（${Object.keys(PRESETS).join(' / ')} / all）
  --floors          階ごとの推定震度を一覧表示する
  --help            この説明を表示する
`);
}

/** 1件分の推定結果を整形して出力する。 */
function printResult(title, home, quake, config) {
  const r = estimateAtHome(home, quake, {
    faultType: config.alert.faultType,
    safetyMargin: config.alert.safetyMargin,
    faultExtentCorrection: config.alert.faultExtentCorrection !== false,
  });

  const { noticeIntensity, alertIntensity, dangerIntensity, useBuildingIntensity } = config.alert;
  const judged = useBuildingIntensity && r.building.applied ? r.floorIntensity : r.groundIntensity;
  const level =
    judged >= dangerIntensity ? '危険' :
    judged >= alertIntensity  ? '警戒' :
    judged >= noticeIntensity ? '注意' : '影響なし';

  console.log(`── ${title}`);
  console.log(`   震源      : M${quake.magnitude} 深さ${quake.depth}km (${quake.latitude}, ${quake.longitude})`);
  console.log(`   震央距離  : ${r.epicentralDistanceKm.toFixed(0)} km（${r.bearingLabel}の方角）`);
  console.log(`   地盤増幅  : ${r.arv.toFixed(2)} 倍 → 地表 PGV ${r.surfacePgv.toFixed(1)} cm/s`);
  console.log(`   地表の震度: ${r.groundScale.label}（計測震度 ${r.groundIntensity.toFixed(2)}）`);

  if (r.building.applied) {
    console.log(
      `   ${String(r.building.floor).padStart(2)}階の揺れ: ${r.floorScale.label}` +
      `（計測震度 ${r.floorIntensity.toFixed(2)}）` +
      ` 増幅 ${r.building.amplification.toFixed(2)}倍` +
      `（階数のみなら ${r.building.floorFactor.toFixed(2)}倍 / 長周期の上乗せ ${r.building.longPeriodFactor.toFixed(2)}倍）`
    );
    if (r.longPeriodClass) {
      console.log(`   長周期    : ${r.longPeriodClass.label}（目安 / Sva ${r.longPeriodClass.sva.toFixed(0)} cm/s）`);
    }
  }

  console.log(`   主要動まで: ${r.sTravelSec.toFixed(0)} 秒（P波 ${r.pTravelSec.toFixed(0)} 秒）`);
  console.log(`   判定      : ${level}`);
  console.log('');

  return r;
}

/** 階ごとの推定震度を一覧表示する。 */
function printFloorTable(home, quake, config) {
  const b = home.building;
  if (!b || !b.enabled) {
    console.log('建物の設定が無効なため、階ごとの一覧は表示できません。');
    return;
  }

  console.log('階ごとの推定震度:');
  console.log('   階   増幅倍率   計測震度   震度階級');

  const step = b.totalFloors > 20 ? Math.ceil(b.totalFloors / 12) : 1;
  for (let f = 1; f <= b.totalFloors; f += step) {
    const r = estimateAtHome({ ...home, building: { ...b, myFloor: f } }, quake, {
      faultType: config.alert.faultType,
      safetyMargin: config.alert.safetyMargin,
      faultExtentCorrection: config.alert.faultExtentCorrection !== false,
    });
    const mark = f === b.myFloor ? ' ← 居住階' : '';
    console.log(
      `   ${String(f).padStart(2)}   ` +
      `${r.building.amplification.toFixed(2).padStart(6)}倍   ` +
      `${r.floorIntensity.toFixed(2).padStart(6)}   ` +
      `${r.floorScale.label}${mark}`
    );
  }
  console.log('');
}

// ------------------------------------------------------------
function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printUsage();
    return;
  }

  let loaded;
  try {
    loaded = configLoader.load();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }

  const config = loaded.config;
  const home = config.home;

  console.log('========================================');
  console.log(` 自宅: ${home.name} (${home.latitude}, ${home.longitude})`);
  if (home.building.enabled) {
    console.log(` 建物: ${home.building.totalFloors}階建て ${home.building.structure.toUpperCase()}造 / 居住 ${home.building.myFloor}階`);
  }
  console.log(` 設定: ${loaded.path}`);
  console.log(` しきい値: 注意 ${config.alert.noticeIntensity} / 警戒 ${config.alert.alertIntensity} / 危険 ${config.alert.dangerIntensity}`);
  console.log('========================================\n');

  // --- プリセットの一括実行 ---
  if (args.preset === 'all') {
    for (const p of Object.values(PRESETS)) {
      printResult(p.name, home, {
        latitude: p.lat, longitude: p.lon, depth: p.depth, magnitude: p.mag,
      }, config);
    }
    return;
  }

  // --- 震源の決定 ---
  let quake;
  let title;

  if (args.preset) {
    const p = PRESETS[args.preset];
    if (!p) {
      console.error(`不明なプリセット: ${args.preset}`);
      console.error(`使えるのは: ${Object.keys(PRESETS).join(', ')}, all`);
      process.exit(1);
    }
    title = p.name;
    quake = { latitude: p.lat, longitude: p.lon, depth: p.depth, magnitude: p.mag };
  } else if (args.lat !== undefined && args.lon !== undefined) {
    quake = {
      latitude: Number(args.lat),
      longitude: Number(args.lon),
      depth: args.depth === undefined ? 20 : Number(args.depth),
      magnitude: args.mag === undefined ? 7.0 : Number(args.mag),
    };
    title = '指定した震源';
    if (!Number.isFinite(quake.latitude) || !Number.isFinite(quake.longitude)) {
      console.error('--lat / --lon には数値を指定してください。');
      process.exit(1);
    }
  } else {
    // 何も指定がなければ全プリセットを回す（初回にいちばん分かりやすい）
    for (const p of Object.values(PRESETS)) {
      printResult(p.name, home, {
        latitude: p.lat, longitude: p.lon, depth: p.depth, magnitude: p.mag,
      }, config);
    }
    console.log('個別に試すには --lat / --lon / --depth / --mag を指定してください（--help で説明）。');
    return;
  }

  printResult(title, home, quake, config);

  if (args.floors) {
    printFloorTable(home, quake, config);
  }
}

main();
