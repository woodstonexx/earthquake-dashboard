'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const eewParser = require('../lib/eew');
const { HomeAlertEvaluator } = require('../lib/evaluator');
const { deepMerge, DEFAULTS, validate } = require('../config');
const { buildMessage, buildSummary } = require('../lib/notifier');

// ------------------------------------------------------------
// テスト用の設定（東京都心・30階建ての25階）
// ------------------------------------------------------------
function makeConfig(overrides = {}) {
  return deepMerge(DEFAULTS, deepMerge({
    home: {
      name: '自宅',
      latitude: 35.6812,
      longitude: 139.7671,
      vs30: 200,
      building: {
        enabled: true,
        totalFloors: 30,
        myFloor: 25,
        floorHeightM: 3.0,
        structure: 'rc',
        topAmplification: 2.5,
      },
    },
    alert: { safetyMargin: 0 },
  }, overrides));
}

/** 正規化済み EEW を組み立てる小道具。 */
function makeEew(overrides = {}) {
  return {
    source: 'test',
    eventId: 'EV1',
    serial: 1,
    hypocenterName: 'テスト震源',
    latitude: 36.5,
    longitude: 139.8,
    depth: 20,
    magnitude: 7.0,
    originTime: new Date('2026-01-01T00:00:00+09:00'),
    announcedTime: new Date('2026-01-01T00:00:05+09:00'),
    isWarn: true,
    isFinal: false,
    isCancel: false,
    isTraining: false,
    isAssumption: false,
    maxIntensityLabel: null,
    raw: {},
    ...overrides,
  };
}

const NOW = new Date('2026-01-01T00:00:10+09:00').getTime();

// ============================================================
// EEW の正規化
// ============================================================

test('parseJstDate: タイムゾーン無しの文字列を日本時間として解釈する', () => {
  const d = eewParser.parseJstDate('2026/01/01 12:34:56');
  assert.equal(d.toISOString(), '2026-01-01T03:34:56.000Z');
});

test('parseJstDate: ミリ秒付きも解釈できる', () => {
  const d = eewParser.parseJstDate('2026/01/01 12:34:56.789');
  assert.equal(d.toISOString(), '2026-01-01T03:34:56.789Z');
});

test('parseJstDate: 解釈できない文字列は null', () => {
  assert.equal(eewParser.parseJstDate(''), null);
  assert.equal(eewParser.parseJstDate(null), null);
  assert.equal(eewParser.parseJstDate('なにか'), null);
});

test('fromP2P: code 556 を正規化できる', () => {
  const normalized = eewParser.fromP2P({
    id: 'abc',
    code: 556,
    time: '2026/01/01 00:00:05.000',
    cancelled: false,
    issue: { source: '東京', time: '2026/01/01 00:00:05.000', type: 'EEW', eventId: '20260101000000', serial: '2' },
    earthquake: {
      originTime: '2026/01/01 00:00:00',
      hypocenter: { name: '茨城県南部', latitude: 36.1, longitude: 140.1, depth: 50, magnitude: 6.5 },
    },
    areas: [],
  });

  assert.equal(normalized.source, 'p2p');
  assert.equal(normalized.eventId, '20260101000000');
  assert.equal(normalized.serial, 2);
  assert.equal(normalized.hypocenterName, '茨城県南部');
  assert.equal(normalized.magnitude, 6.5);
  assert.equal(normalized.depth, 50);
  assert.equal(normalized.isWarn, true);
  assert.equal(normalized.originTime.toISOString(), '2025-12-31T15:00:00.000Z');
  assert.ok(eewParser.isEstimatable(normalized));
});

test('fromP2P: 不明値（-200 / -1）は null になり推定対象外になる', () => {
  const normalized = eewParser.fromP2P({
    code: 556,
    id: 'x',
    issue: {},
    earthquake: { hypocenter: { name: '不明', latitude: -200, longitude: -200, depth: -1, magnitude: -1 } },
  });
  assert.equal(normalized.latitude, null);
  assert.equal(normalized.depth, null);
  assert.equal(normalized.magnitude, null);
  assert.equal(eewParser.isEstimatable(normalized), false);
});

test('fromP2P: 対象外の code は null を返す', () => {
  assert.equal(eewParser.fromP2P({ code: 551 }), null);
  assert.equal(eewParser.fromP2P(null), null);
});

test('fromWolfx: jma_eew を正規化できる（Magunitude 表記に対応）', () => {
  const normalized = eewParser.fromWolfx({
    type: 'jma_eew',
    EventID: '20260101000000',
    Serial: 3,
    Hypocenter: '石川県能登地方',
    Latitude: 37.5,
    Longitude: 137.2,
    Magunitude: 7.6,
    Depth: 16,
    MaxIntensity: '7',
    OriginTime: '2026/01/01 00:00:00',
    AnnouncedTime: '2026/01/01 00:00:08',
    isWarn: true,
    isFinal: false,
    isCancel: false,
    isTraining: false,
  });

  assert.equal(normalized.source, 'wolfx');
  assert.equal(normalized.magnitude, 7.6);
  assert.equal(normalized.serial, 3);
  assert.equal(normalized.maxIntensityLabel, '震度7');
  assert.ok(eewParser.isEstimatable(normalized));
});

test('fromWolfx: Magnitude 表記でも読める', () => {
  const normalized = eewParser.fromWolfx({
    type: 'jma_eew', EventID: 'x', Latitude: 37, Longitude: 137, Magnitude: 6.1, Depth: 10,
  });
  assert.equal(normalized.magnitude, 6.1);
});

test('fromWolfx: jma_eew 以外は null', () => {
  assert.equal(eewParser.fromWolfx({ type: 'heartbeat' }), null);
});

// ============================================================
// 判定ロジック
// ============================================================

test('判定: 遠い小さな地震は「影響なし」になる', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  const r = ev.evaluate(makeEew({ latitude: 32.75, longitude: 130.76, magnitude: 5.0, depth: 10 }), NOW);
  assert.equal(r.level, 'none');
  assert.equal(r.shouldNotify, false);
});

test('判定: 近くの大きな地震は警報レベルになる', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  const r = ev.evaluate(makeEew({ latitude: 35.70, longitude: 139.80, magnitude: 7.3, depth: 30 }), NOW);
  assert.equal(r.level, 'danger');
  assert.equal(r.shouldNotify, true);
  assert.equal(r.notifyReason, 'first_alert');
});

test('判定: マグニチュードが小さすぎる速報は計算せず切り捨てる', () => {
  const ev = new HomeAlertEvaluator(makeConfig({ alert: { minMagnitude: 5.0 } }));
  const r = ev.evaluate(makeEew({ magnitude: 4.0 }), NOW);
  assert.equal(r.skipped, true);
  assert.equal(r.skipReason, 'below_min_magnitude');
});

test('判定: 訓練報は既定で無視する', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  const r = ev.evaluate(makeEew({ isTraining: true }), NOW);
  assert.equal(r.skipped, true);
  assert.equal(r.skipReason, 'training');
});

test('判定: includeTraining を有効にすれば訓練報も評価する', () => {
  const ev = new HomeAlertEvaluator(makeConfig({ alert: { includeTraining: true } }));
  const r = ev.evaluate(makeEew({ isTraining: true, latitude: 35.7, longitude: 139.8, magnitude: 7.3 }), NOW);
  assert.equal(r.skipped, false);
  assert.equal(r.shouldNotify, true);
});

test('判定: 震源が欠けている速報は推定できない', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  const r = ev.evaluate(makeEew({ magnitude: null }), NOW);
  assert.equal(r.skipped, true);
  assert.equal(r.skipReason, 'insufficient_hypocenter');
});

test('判定: 取消報は警報解除として扱われる', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  ev.evaluate(makeEew({ latitude: 35.7, longitude: 139.8, magnitude: 7.3 }), NOW);
  const r = ev.evaluate(makeEew({ isCancel: true }), NOW + 1000);
  assert.equal(r.cancelled, true);
  assert.equal(ev.events.size, 0);
});

test('判定: 高層階補正の有無で結論が変わりうる', () => {
  const quake = { latitude: 36.3, longitude: 139.8, magnitude: 6.6, depth: 30 };

  const withBuilding = new HomeAlertEvaluator(makeConfig())
    .evaluate(makeEew(quake), NOW);
  const groundOnly = new HomeAlertEvaluator(makeConfig({ alert: { useBuildingIntensity: false } }))
    .evaluate(makeEew({ ...quake, eventId: 'EV2' }), NOW);

  assert.ok(withBuilding.intensity > groundOnly.intensity);
  assert.equal(withBuilding.intensity, withBuilding.estimate.floorIntensity);
  assert.equal(groundOnly.intensity, groundOnly.estimate.groundIntensity);
});

// ------------------------------------------------------------
// 続報の扱い
// ------------------------------------------------------------

test('続報: 同じ地震で同じ内容なら二度目は鳴らさない', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  const quake = { latitude: 35.7, longitude: 139.8, magnitude: 7.3, depth: 30 };

  const first  = ev.evaluate(makeEew({ ...quake, serial: 1 }), NOW);
  const second = ev.evaluate(makeEew({ ...quake, serial: 2 }), NOW + 2000);

  assert.equal(first.shouldNotify, true);
  assert.equal(second.shouldNotify, false);
  assert.equal(second.notifyReason, 'duplicate_suppressed');
});

test('続報: レベルが上がったら鳴らし直す', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  // 第1報は「警戒」相当、第2報でマグニチュードが上方修正されて「危険」へ
  const first  = ev.evaluate(makeEew({ latitude: 36.4, longitude: 139.8, magnitude: 6.3, depth: 30, serial: 1 }), NOW);
  const second = ev.evaluate(makeEew({ latitude: 36.4, longitude: 139.8, magnitude: 7.5, depth: 30, serial: 2 }), NOW + 3000);

  assert.equal(first.level, 'alert');
  assert.equal(second.level, 'danger');
  assert.equal(second.shouldNotify, true);
  assert.equal(second.notifyReason, 'level_escalated');
});

test('続報: 同じレベルでも推定が大きく上振れしたら鳴らし直す', () => {
  const ev = new HomeAlertEvaluator(makeConfig({
    alert: { escalationStepIntensity: 0.3, cooldownSec: 5 },
  }));
  const first  = ev.evaluate(makeEew({ latitude: 36.4, longitude: 139.8, magnitude: 5.8, depth: 30, serial: 1 }), NOW);
  const second = ev.evaluate(makeEew({ latitude: 36.4, longitude: 139.8, magnitude: 6.2, depth: 30, serial: 2 }), NOW + 10000);

  assert.equal(first.level, 'alert');
  assert.equal(second.level, 'alert');
  assert.ok(second.intensity - first.intensity >= 0.3);
  assert.equal(second.shouldNotify, true);
  assert.equal(second.notifyReason, 'intensity_escalated');
});

test('続報: 上振れしてもクールダウン中は鳴らし直さない', () => {
  const ev = new HomeAlertEvaluator(makeConfig({
    alert: { escalationStepIntensity: 0.3, cooldownSec: 30 },
  }));
  ev.evaluate(makeEew({ latitude: 36.4, longitude: 139.8, magnitude: 5.8, depth: 30, serial: 1 }), NOW);
  const second = ev.evaluate(makeEew({ latitude: 36.4, longitude: 139.8, magnitude: 6.2, depth: 30, serial: 2 }), NOW + 2000);

  assert.equal(second.level, 'alert');
  assert.equal(second.shouldNotify, false);
  assert.equal(second.notifyReason, 'duplicate_suppressed');
});

test('続報: 推定が下がってまた戻っただけでは鳴らし直さない', () => {
  const ev = new HomeAlertEvaluator(makeConfig({
    alert: { escalationStepIntensity: 0.3, cooldownSec: 0 },
  }));
  const at = (m, s, t) => ev.evaluate(
    makeEew({ latitude: 36.4, longitude: 139.8, magnitude: m, depth: 30, serial: s }), NOW + t,
  );

  const first = at(6.2, 1, 0);      // 第1報で発報
  at(5.8, 2, 5000);                 // 第2報で下方修正
  const third = at(6.2, 3, 10000);  // 第3報で元に戻っただけ

  assert.equal(first.shouldNotify, true);
  assert.equal(third.level, 'alert');
  assert.equal(third.shouldNotify, false);
});

test('続報: しきい値未満から上振れして初めて超えた場合は鳴らす', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  const first  = ev.evaluate(makeEew({ latitude: 36.8, longitude: 139.8, magnitude: 5.2, depth: 30, serial: 1 }), NOW);
  const second = ev.evaluate(makeEew({ latitude: 36.8, longitude: 139.8, magnitude: 7.4, depth: 30, serial: 2 }), NOW + 4000);

  assert.equal(first.shouldNotify, false);
  assert.equal(second.shouldNotify, true);
  assert.equal(second.notifyReason, 'first_alert');
});

test('続報: 別の地震なら独立して発報する', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  const quake = { latitude: 35.7, longitude: 139.8, magnitude: 7.3, depth: 30 };
  const a = ev.evaluate(makeEew({ ...quake, eventId: 'EV-A' }), NOW);
  const b = ev.evaluate(makeEew({
    ...quake,
    eventId: 'EV-B',
    originTime: new Date('2026-01-01T00:10:00+09:00'), // 10分後に起きた別の地震
  }), NOW + 600000);

  assert.equal(a.shouldNotify, true);
  assert.equal(b.shouldNotify, true);
});

test('続報: データソースが違って eventId が揃わなくても発生時刻で同じ地震とみなす', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  const quake = { latitude: 35.7, longitude: 139.8, magnitude: 7.3, depth: 30 };

  const fromP2p = ev.evaluate(makeEew({
    ...quake, source: 'p2p', eventId: '20260101000000',
  }), NOW);

  // 同じ地震を Wolfx からも受け取る。eventId の形式が違い、発生時刻も1秒ずれている
  const fromWolfx = ev.evaluate(makeEew({
    ...quake,
    source: 'wolfx',
    eventId: 'wolfx-999',
    originTime: new Date('2026-01-01T00:00:01+09:00'),
  }), NOW + 1500);

  assert.equal(fromP2p.shouldNotify, true);
  assert.equal(fromWolfx.shouldNotify, false, '同じ地震なので二重には鳴らさない');
  assert.equal(ev.events.size, 1);
});

test('続報: 発生時刻が無ければ eventId だけで判定する', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  const quake = { latitude: 35.7, longitude: 139.8, magnitude: 7.3, depth: 30, originTime: null };
  const a = ev.evaluate(makeEew({ ...quake, eventId: 'EV-A' }), NOW);
  const b = ev.evaluate(makeEew({ ...quake, eventId: 'EV-B' }), NOW + 1000);
  assert.equal(a.shouldNotify, true);
  assert.equal(b.shouldNotify, true);
});

test('続報: 古いイベントの追跡情報は時間経過で破棄される', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  ev.evaluate(makeEew({ latitude: 35.7, longitude: 139.8, magnitude: 7.3, depth: 30 }), NOW);
  assert.equal(ev.events.size, 1);
  // 1時間後の別イベント評価時に掃除される
  ev.evaluate(makeEew({ eventId: 'EV-OTHER', magnitude: 3.0 }), NOW + 60 * 60 * 1000);
  assert.equal(ev.events.has('EV1'), false);
});

// ============================================================
// 通知文の組み立て
// ============================================================

test('通知文: 予想震度・震源・猶予秒数が含まれる', () => {
  const ev = new HomeAlertEvaluator(makeConfig());
  const result = ev.evaluate(
    makeEew({ latitude: 36.4, longitude: 139.8, magnitude: 7.5, depth: 30, hypocenterName: '栃木県南部' }),
    NOW,
  );

  const message = buildMessage(result);
  assert.match(message, /緊急地震速報/);
  assert.match(message, /栃木県南部/);
  assert.match(message, /震度/);
  assert.match(message, /主要動まで約\d+秒/);

  const summary = buildSummary(result);
  assert.match(summary, /栃木県南部/);
  assert.match(summary, /M7\.5/);
  assert.match(summary, /25階\/30階/);
});

// ============================================================
// 設定のバリデーション
// ============================================================

test('設定: 緯度経度が無ければエラーになる', () => {
  const { errors } = validate(deepMerge(DEFAULTS, {}));
  assert.ok(errors.some((e) => e.includes('latitude')));
});

test('設定: 居住階が総階数を超えていればエラーになる', () => {
  const cfg = makeConfig({ home: { building: { myFloor: 40, totalFloors: 30 } } });
  const { errors } = validate(cfg);
  assert.ok(errors.some((e) => e.includes('myFloor')));
});

test('設定: しきい値の大小が逆ならエラーになる', () => {
  const cfg = makeConfig({ alert: { noticeIntensity: 5.0, alertIntensity: 3.0, dangerIntensity: 4.0 } });
  const { errors } = validate(cfg);
  assert.ok(errors.some((e) => e.includes('しきい値')));
});

test('設定: 緯度と経度を取り違えていれば警告が出る', () => {
  const cfg = makeConfig({ home: { latitude: 139.7, longitude: 35.6 } });
  const { errors, warnings } = validate(cfg);
  // 緯度 139.7 は範囲外なのでエラー、加えて日本国外の警告も出る
  assert.ok(errors.length > 0 || warnings.length > 0);
});

test('設定: 正しい設定ならエラーも警告も出ない', () => {
  const { errors, warnings } = validate(makeConfig());
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test('設定: 出力を有効にしたのにコマンド未設定ならエラーになる', () => {
  const cfg = makeConfig({ alert: { sound: { enabled: true, command: null } } });
  const { errors } = validate(cfg);
  assert.ok(errors.some((e) => e.includes('sound')));
});

test('設定: Webhook の URL 形式を検証する', () => {
  const cfg = makeConfig({ alert: { webhook: { enabled: true, url: 'ntfy.sh/topic' } } });
  const { errors } = validate(cfg);
  assert.ok(errors.some((e) => e.includes('webhook.url')));
});
