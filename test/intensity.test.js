'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const geo = require('../lib/geo');
const I = require('../lib/intensity');

// テストで使う自宅の想定: 東京都心・軟弱地盤・30階建ての25階
const HOME = {
  name: '自宅',
  latitude: 35.6812,
  longitude: 139.7671,
  vs30: 200,
  arv: null,
  building: {
    enabled: true,
    totalFloors: 30,
    myFloor: 25,
    floorHeightM: 3.0,
    structure: 'rc',
    topAmplification: 2.5,
    longPeriod: true,
    longPeriodMaxGain: 1.2,
  },
};

// ------------------------------------------------------------
test('geo: 東京〜大阪の距離がおよそ 400km になる', () => {
  const d = geo.epicentralDistanceKm(35.6812, 139.7671, 34.6937, 135.5023);
  assert.ok(d > 390 && d < 420, `想定外の距離: ${d}`);
});

test('geo: 同一地点の距離は 0', () => {
  assert.equal(geo.epicentralDistanceKm(35, 139, 35, 139), 0);
});

test('geo: 震源距離は震央距離と深さの三平方', () => {
  assert.equal(geo.hypocentralDistanceKm(30, 40), 50);
});

test('geo: 真北の方位角は 0 度、真東は 90 度', () => {
  assert.ok(Math.abs(geo.bearingDeg(35, 139, 36, 139)) < 0.01);
  assert.ok(Math.abs(geo.bearingDeg(35, 139, 35, 140) - 90) < 0.5);
  assert.equal(geo.bearingLabel(0), '北');
  assert.equal(geo.bearingLabel(180), '南');
});

// ------------------------------------------------------------
test('地盤増幅: AVS30=600 で増幅度がほぼ 1.0（工学的基盤そのもの）', () => {
  const arv = I.arvFromVs30(600);
  assert.ok(Math.abs(arv - 1.0) < 0.02, `ARV=${arv}`);
});

test('地盤増幅: 軟らかい地盤ほど大きく増幅する', () => {
  assert.ok(I.arvFromVs30(150) > I.arvFromVs30(300));
  assert.ok(I.arvFromVs30(300) > I.arvFromVs30(600));
});

test('地盤増幅: 適用範囲外の値は境界に丸められる', () => {
  assert.equal(I.arvFromVs30(50), I.arvFromVs30(100));
  assert.equal(I.arvFromVs30(3000), I.arvFromVs30(1500));
});

// ------------------------------------------------------------
test('距離減衰: 遠いほど PGV が小さくなる', () => {
  const near = I.pgvOnBedrock(7.0, 20, 20);
  const far  = I.pgvOnBedrock(7.0, 20, 200);
  assert.ok(near > far);
});

test('距離減衰: マグニチュードが大きいほど PGV が大きくなる', () => {
  assert.ok(I.pgvOnBedrock(7.0, 20, 100) > I.pgvOnBedrock(6.0, 20, 100));
});

test('距離減衰: 地震タイプ補正が効く（スラブ内 > 内陸 > プレート間）', () => {
  const args = [7.0, 40, 100];
  assert.ok(I.pgvOnBedrock(...args, 'intraplate') > I.pgvOnBedrock(...args, 'crustal'));
  assert.ok(I.pgvOnBedrock(...args, 'crustal') > I.pgvOnBedrock(...args, 'interplate'));
});

test('距離減衰: 距離 0 でも発散しない', () => {
  const v = I.pgvOnBedrock(7.0, 10, 0);
  assert.ok(Number.isFinite(v) && v > 0);
});

// ------------------------------------------------------------
test('震度換算: PGV=1cm/s で計測震度 2.68', () => {
  assert.ok(Math.abs(I.pgvToIntensity(1) - 2.68) < 1e-9);
});

test('震度換算: PGV が 0 以下なら 0 を返す', () => {
  assert.equal(I.pgvToIntensity(0), 0);
  assert.equal(I.pgvToIntensity(-1), 0);
});

test('震度階級: 気象庁の境界値どおりに区分される', () => {
  const expectations = [
    [0.4, 0,  '震度0'],
    [0.5, 10, '震度1'],
    [2.4, 20, '震度2'],
    [2.5, 30, '震度3'],
    [3.5, 40, '震度4'],
    [4.5, 45, '震度5弱'],
    [5.0, 50, '震度5強'],
    [5.5, 55, '震度6弱'],
    [6.0, 60, '震度6強'],
    [6.5, 70, '震度7'],
    [7.9, 70, '震度7'],
  ];
  for (const [intensity, code, label] of expectations) {
    const s = I.intensityToScale(intensity);
    assert.equal(s.code, code, `計測震度 ${intensity} → code`);
    assert.equal(s.label, label, `計測震度 ${intensity} → label`);
  }
});

// ------------------------------------------------------------
test('建物周期: RC造は高さの 0.02 倍、鉄骨造は 0.03 倍', () => {
  assert.ok(Math.abs(I.naturalPeriodSec(90, 'rc') - 1.8) < 1e-9);
  assert.ok(Math.abs(I.naturalPeriodSec(90, 's') - 2.7) < 1e-9);
  // 未知の構造種別は RC 扱いにフォールバックする
  assert.equal(I.naturalPeriodSec(90, 'unknown'), I.naturalPeriodSec(90, 'rc'));
});

test('建物応答: 1階はほぼ地表と同じ、最上階は topAmplification 倍', () => {
  const b = { totalFloors: 30, myFloor: 30, floorHeightM: 3, topAmplification: 2.5, longPeriod: false };
  const top = I.buildingAmplification(b, { magnitude: 7, distanceKm: 100 });
  assert.ok(Math.abs(top.factor - 2.5) < 1e-9);

  const first = I.buildingAmplification({ ...b, myFloor: 1 }, { magnitude: 7, distanceKm: 100 });
  assert.ok(first.factor > 1 && first.factor < 1.1, `1階の倍率: ${first.factor}`);
});

test('建物応答: 上の階ほど増幅が大きい', () => {
  const b = { totalFloors: 30, floorHeightM: 3, topAmplification: 2.5, longPeriod: false };
  const q = { magnitude: 7, distanceKm: 100 };
  const f5  = I.buildingAmplification({ ...b, myFloor: 5 }, q).factor;
  const f15 = I.buildingAmplification({ ...b, myFloor: 15 }, q).factor;
  const f25 = I.buildingAmplification({ ...b, myFloor: 25 }, q).factor;
  assert.ok(f5 < f15 && f15 < f25);
});

test('建物応答: 遠くの大地震では長周期の追加増幅がかかる', () => {
  const b = { totalFloors: 40, myFloor: 35, floorHeightM: 3, topAmplification: 2.5, longPeriod: true };
  const near = I.buildingAmplification(b, { magnitude: 8.5, distanceKm: 30 });
  const far  = I.buildingAmplification(b, { magnitude: 8.5, distanceKm: 400 });
  assert.ok(Math.abs(near.longPeriodFactor - 1) < 1e-9, '近距離では追加増幅なし');
  assert.ok(far.longPeriodFactor > 1.1, `遠距離の追加増幅: ${far.longPeriodFactor}`);
});

test('建物応答: 低層建物には長周期の追加増幅がかからない', () => {
  const low = { totalFloors: 5, myFloor: 5, floorHeightM: 3, topAmplification: 1.5, longPeriod: true };
  const r = I.buildingAmplification(low, { magnitude: 9.0, distanceKm: 400 });
  assert.equal(r.longPeriodFactor, 1);
});

// ------------------------------------------------------------
test('断層補正: M が大きいほど補正量が大きく、M6 程度では小さい', () => {
  assert.ok(I.faultExtentCorrectionKm(6.0) < 5);
  assert.ok(I.faultExtentCorrectionKm(9.0) > 50);
  assert.ok(I.faultExtentCorrectionKm(9.0) > I.faultExtentCorrectionKm(7.0));
});

// ------------------------------------------------------------
// 実際に起きた地震で、推定値が観測された震度から大きく外れないことを確認する。
// 速報値からの推定なので ±1 階級程度の誤差は許容する。
// ------------------------------------------------------------
test('実例: 東北地方太平洋沖地震（東京都心の観測は震度5強）', () => {
  const r = I.estimateAtHome(HOME, {
    latitude: 38.104, longitude: 142.861, depth: 24, magnitude: 9.0,
  });
  assert.ok(r.groundIntensity > 4.0 && r.groundIntensity < 5.5,
    `地表の計測震度が想定外: ${r.groundIntensity}`);
  // 高層階では地表よりはっきり大きく揺れる
  assert.ok(r.floorIntensity > r.groundIntensity + 0.5);
  // 長周期地震動も相応の階級になる
  assert.ok(r.longPeriodClass && r.longPeriodClass.class >= 2);
});

test('実例: 能登半島地震（東京都心の観測は震度3）', () => {
  const r = I.estimateAtHome(HOME, {
    latitude: 37.5, longitude: 137.2, depth: 16, magnitude: 7.6,
  });
  assert.ok(r.groundIntensity > 2.5 && r.groundIntensity < 4.5,
    `地表の計測震度が想定外: ${r.groundIntensity}`);
});

test('実例: 熊本地震は東京ではほとんど揺れない', () => {
  const r = I.estimateAtHome(HOME, {
    latitude: 32.75, longitude: 130.76, depth: 12, magnitude: 7.3,
  });
  assert.ok(r.groundIntensity < 1.5, `地表の計測震度が想定外: ${r.groundIntensity}`);
});

test('実例: 都心直下 M7.3 は震度6弱前後になる', () => {
  const r = I.estimateAtHome(HOME, {
    latitude: 35.70, longitude: 139.80, depth: 30, magnitude: 7.3,
  });
  assert.ok(r.groundIntensity > 5.0 && r.groundIntensity < 6.5,
    `地表の計測震度が想定外: ${r.groundIntensity}`);
});

// ------------------------------------------------------------
test('推定: 主要動までの残り秒数が原点時刻から正しく計算される', () => {
  const originTime = new Date('2026-01-01T00:00:00+09:00');
  const now = originTime.getTime() + 5000; // 発生5秒後に評価する

  const r = I.estimateAtHome(HOME, {
    latitude: 36.5812, longitude: 139.7671, depth: 10, magnitude: 6.5, originTime,
  }, { now });

  // 震央距離はおよそ 100km、S波は 3.5km/s なのでおよそ 29 秒かかる
  assert.ok(Math.abs(r.sTravelSec - r.hypocentralDistanceKm / 3.5) < 1e-9);
  // 5秒経過しているぶん残りは短くなる
  assert.ok(Math.abs(r.secondsUntilS - (r.sTravelSec - 5)) < 1e-6);
  // P波のほうが先に着く
  assert.ok(r.pTravelSec < r.sTravelSec);
});

test('推定: 発生時刻が無ければ到達予想は null になる', () => {
  const r = I.estimateAtHome(HOME, {
    latitude: 36.5, longitude: 139.8, depth: 10, magnitude: 6.0,
  });
  assert.equal(r.secondsUntilS, null);
  assert.equal(r.sArrivalMs, null);
});

test('推定: safetyMargin が推定震度に上乗せされる', () => {
  const quake = { latitude: 36.2, longitude: 139.8, depth: 20, magnitude: 6.8 };
  const plain  = I.estimateAtHome(HOME, quake, { safetyMargin: 0 });
  const margin = I.estimateAtHome(HOME, quake, { safetyMargin: 0.5 });
  assert.ok(Math.abs(margin.groundIntensity - plain.groundIntensity - 0.5) < 1e-9);
  assert.ok(Math.abs(margin.floorIntensity - plain.floorIntensity - 0.5) < 1e-9);
});

test('推定: 建物補正を無効にすると体感震度が地表震度と一致する', () => {
  const home = { ...HOME, building: { ...HOME.building, enabled: false } };
  const r = I.estimateAtHome(home, {
    latitude: 36.2, longitude: 139.8, depth: 20, magnitude: 6.8,
  });
  assert.equal(r.building.applied, false);
  assert.equal(r.floorIntensity, r.groundIntensity);
  assert.equal(r.longPeriodClass, null);
});

test('推定: arv を直接指定すると vs30 より優先される', () => {
  const quake = { latitude: 36.2, longitude: 139.8, depth: 20, magnitude: 6.8 };
  const r = I.estimateAtHome({ ...HOME, arv: 2.0 }, quake);
  assert.equal(r.arv, 2.0);
});

test('推定: 震央距離は断層補正の影響を受けない（表示用の値は素のまま）', () => {
  const quake = { latitude: 38.104, longitude: 142.861, depth: 24, magnitude: 9.0 };
  const withCorrection = I.estimateAtHome(HOME, quake, { faultExtentCorrection: true });
  const without = I.estimateAtHome(HOME, quake, { faultExtentCorrection: false });

  assert.equal(withCorrection.epicentralDistanceKm, without.epicentralDistanceKm);
  assert.equal(withCorrection.sTravelSec, without.sTravelSec);
  // 補正ありのほうが減衰計算上は近くなるので、震度は大きく出る
  assert.ok(withCorrection.groundIntensity > without.groundIntensity);
});
