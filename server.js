'use strict';

// ============================================================
// 緊急地震速報ダッシュボード + 自宅警報 - サーバー
//
// 二つのデータソースから緊急地震速報を受け取り、
//   1. ダッシュボードへ中継する（従来機能）
//   2. 自宅地点の予想震度を計算し、揺れそうなら警報を出す（本機能）
// の両方を行う。
//
// データソース:
//   P2P地震情報 JSON API v2  … 地震情報(551) と 緊急地震速報 警報(556)
//   Wolfx Open API jma_eew   … 緊急地震速報（予報・警報の両方）
//
// P2P の受信 code:
//   551 : 地震情報（気象庁発表）
//   552 : 津波予報
//   554 : 緊急地震速報 検出（チャイム相当）
//   555 : 各地域ピア数（定期配信 → 死活監視に利用）
//   556 : 緊急地震速報 警報（エリア別予測震度付き）
//   561 : 地震感知情報（ユーザー報告）
//  9611 : 地震感知情報 解析結果
// ============================================================

const express    = require('express');
const http       = require('http');
const https      = require('https');
const path       = require('path');
const { Server } = require('socket.io');
const WebSocket  = require('ws');

const configLoader = require('./config');
const { HomeAlertEvaluator } = require('./lib/evaluator');
const { Notifier } = require('./lib/notifier');
const { WolfxClient } = require('./lib/wolfx');
const eewParser = require('./lib/eew');

// ============================================================
// 設定の読み込み
//   ここで落ちる場合は config.json の内容に問題がある。
//   自宅の座標が間違ったまま動き続けるより、起動時に気づけた方がよい。
// ============================================================
let loaded;
try {
  loaded = configLoader.load();
} catch (e) {
  console.error('========================================');
  console.error(' 設定の読み込みに失敗しました');
  console.error('========================================');
  console.error(e.message);
  console.error('');
  console.error('config.example.json をコピーして config.json を作り、');
  console.error('自宅の緯度・経度と階数を設定してください。');
  process.exit(1);
}

const CONFIG = loaded.config;

if (loaded.usingExample) {
  console.warn('[設定] config.json が見つからないため config.example.json を使用しています。');
  console.warn('[設定] 自宅の座標がサンプル値のままです。必ず config.json を作成してください。');
}
loaded.warnings.forEach((w) => console.warn(`[設定] 注意: ${w}`));

const evaluator = new HomeAlertEvaluator(CONFIG);
const notifier  = new Notifier(CONFIG);

const app    = express();
const server = http.createServer(app);
const io     = new Server(server);

app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================
// P2P地震情報 WebSocket API の設定
// ============================================================
const P2P_WS_URL = 'wss://api.p2pquake.net/v2/ws';

// APIサーバーは約10分で強制切断する。
// それより前にプロアクティブ再接続するためのインターバル（9分）
const PROACTIVE_RECONNECT_MS = 9 * 60 * 1000;

// 死活監視: code 555（ピア数）が届かなくなったと判定するタイムアウト（5分）
// code 555 は実測で数十秒〜数分に1回届く
const HEARTBEAT_TIMEOUT_MS = 5 * 60 * 1000;

// 重複受信を防ぐための受信済み id セット（直近200件分保持）
const receivedIds  = new Set();
const MAX_ID_CACHE = 200;

/**
 * 受信済み id を記録する。
 * キャッシュが上限を超えたら最も古い要素を削除する。
 */
function trackId(id) {
  if (receivedIds.size >= MAX_ID_CACHE) {
    const oldest = receivedIds.values().next().value;
    receivedIds.delete(oldest);
  }
  receivedIds.add(id);
}

// ============================================================
// 自宅警報の処理
// ============================================================

// 直近の評価結果（ブラウザ接続時に現在の状況を渡すため保持する）
let lastHomeAlert = null;

// 警報表示を自動で引っ込めるまでの時間
const HOME_ALERT_TTL_MS = 3 * 60 * 1000;

// 主要動が通過してからこの時間を過ぎた警報は、あとから開いた画面には出さない
const HOME_ALERT_REPLAY_GRACE_MS = 60 * 1000;

/**
 * あとから接続してきた画面へ再送する警報を組み立てる。
 *
 * 揺れがとっくに収まっているのに全画面警報が出ると、
 * 今まさに来ているのか過ぎたのかが分からず紛らわしい。
 * 主要動の到達から1分以上経っていれば再送しない。
 *
 * @returns {object|null} 再送するものが無ければ null
 */
function buildHomeAlertReplay(alert, now) {
  if (!alert) return null;

  const elapsedMs = now - alert.receivedAt;
  if (elapsedMs >= HOME_ALERT_TTL_MS) return null;

  const est = alert.estimate;
  const elapsedSec = elapsedMs / 1000;

  const secondsUntilS = est.secondsUntilS === null ? null : est.secondsUntilS - elapsedSec;
  const stillRelevant = secondsUntilS === null
    ? elapsedMs < HOME_ALERT_REPLAY_GRACE_MS
    : secondsUntilS > -HOME_ALERT_REPLAY_GRACE_MS / 1000;

  if (!stillRelevant) return null;

  return {
    ...alert,
    replay: true,
    estimate: {
      ...est,
      secondsUntilS,
      secondsUntilP: est.secondsUntilP === null ? null : est.secondsUntilP - elapsedSec,
    },
  };
}

/**
 * 正規化済み EEW を評価し、必要なら警報を出す。
 * P2P からも Wolfx からもここへ集約する。
 */
async function handleEEW(eew) {
  const result = evaluator.evaluate(eew);

  // --- 取消報 ---
  if (result.cancelled) {
    console.log(`[自宅判定] 取消報を受信しました (eventId: ${eew.eventId})`);
    lastHomeAlert = null;
    io.emit('homeAlertClear', { eventId: eew.eventId, reason: 'cancelled' });
    await notifier.stopGpio();
    return result;
  }

  // --- 判定対象外 ---
  if (result.skipped) {
    console.log(
      `[自宅判定] 対象外 (${result.skipReason}) ` +
      `source=${eew.source} eventId=${eew.eventId} M=${eew.magnitude ?? '?'}`
    );
    return result;
  }

  const est = result.estimate;
  const sec = Number.isFinite(est.secondsUntilS) ? Math.round(est.secondsUntilS) : null;
  console.log(
    `[自宅判定] ${eew.source} 第${result.serial ?? '?'}報 ` +
    `${result.hypocenterName} M${result.magnitude} 深さ${result.depth}km / ` +
    `震央距離 ${est.epicentralDistanceKm.toFixed(0)}km / ` +
    `地表 ${est.groundScale.label}(${est.groundIntensity.toFixed(2)}) → ` +
    `居住階 ${est.floorScale.label}(${est.floorIntensity.toFixed(2)}) / ` +
    `主要動まで ${sec === null ? '不明' : `${sec}秒`} / ` +
    `レベル=${result.level} 発報=${result.shouldNotify}(${result.notifyReason})`
  );

  // レベルが none 以外なら、鳴らさない場合でも画面には出す
  if (result.level !== 'none') {
    lastHomeAlert = { ...result, receivedAt: Date.now() };
    io.emit('homeAlert', result);
  }

  if (result.shouldNotify) {
    const { message, summary } = await notifier.fire(result);
    io.emit('homeAlertSpoken', { eventId: result.eventId, message, summary });
  }

  return result;
}

// ============================================================
// 起動時の履歴取得（REST API）
// ============================================================
const HISTORY_API_URL = 'https://api.p2pquake.net/v2/history?codes=551&limit=10';

// サーバー側で保持する過去の地震履歴（最新10件）
// ブラウザ接続時にまとめて送るためにメモリに保持する
let cachedHistory = [];

/**
 * REST API から地震情報の履歴を取得してキャッシュに格納する。
 * 起動時に1回だけ呼ぶ。
 */
function fetchHistory() {
  console.log('[履歴] REST API から過去の地震情報を取得中...');

  https.get(HISTORY_API_URL, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        const items = JSON.parse(body);

        // フロントエンドが期待する形式に整形して保存する
        cachedHistory = items
          .filter((item) => item.code === 551 && item.earthquake)
          .map((item) => ({
            code:       551,
            id:         item.id,
            earthquake: item.earthquake,
            points:     (item.points || [])
              .slice()
              .sort((a, b) => b.scale - a.scale), // 震度の高い順
          }));

        console.log(`[履歴] ${cachedHistory.length} 件取得しました`);
      } catch (e) {
        console.error('[履歴] JSON パース失敗:', e.message);
      }
    });
  }).on('error', (err) => {
    // 履歴取得失敗はログだけ出して続行（致命的ではない）
    console.error('[履歴] REST API へのリクエスト失敗:', err.message);
  });
}

// ============================================================
// 接続管理（P2P地震情報）
// ============================================================
let p2pWs               = null;   // WebSocket インスタンス
let reconnectTimer      = null;   // 切断後の再接続タイマー
let proactiveTimer      = null;   // 10分強制切断対策の先行再接続タイマー
let heartbeatTimer      = null;   // 死活監視タイマー
let lastHeartbeatAt     = null;   // 最後に code 555 を受信した時刻

/**
 * 死活監視タイマーをリセットする。
 * HEARTBEAT_TIMEOUT_MS 以内に code 555 が届かない場合、強制再接続する。
 */
function resetHeartbeatTimer() {
  clearTimeout(heartbeatTimer);
  heartbeatTimer = setTimeout(() => {
    console.warn(
      `[死活監視] ${HEARTBEAT_TIMEOUT_MS / 1000}秒間 code 555 を受信できませんでした。` +
      ' 強制再接続します...'
    );
    io.emit('p2pStatus', { connected: false, reason: 'heartbeat_timeout' });
    forceReconnect();
  }, HEARTBEAT_TIMEOUT_MS);
}

/**
 * 既存の接続を閉じて再接続する（強制再接続用）
 */
function forceReconnect() {
  clearTimeout(proactiveTimer);
  clearTimeout(heartbeatTimer);
  if (p2pWs) {
    // close イベントで connectP2P が呼ばれるため、単純に terminate する
    p2pWs.terminate();
    p2pWs = null;
  } else {
    connectP2P();
  }
}

/**
 * P2P地震情報 API へ WebSocket 接続する。
 * 切断時は指数バックオフで自動再接続する。
 */
function connectP2P(retryDelay = 3000) {
  // 既に接続中 or 接続試行中なら何もしない
  if (p2pWs && (
    p2pWs.readyState === WebSocket.OPEN ||
    p2pWs.readyState === WebSocket.CONNECTING
  )) {
    return;
  }

  console.log(`[P2P] 接続中... ${P2P_WS_URL}`);
  p2pWs = new WebSocket(P2P_WS_URL);

  // ---------- open ----------
  p2pWs.on('open', () => {
    console.log('[P2P] 接続しました');
    retryDelay = 3000; // バックオフをリセット

    // ブラウザへ接続状態を通知
    io.emit('p2pStatus', { connected: true });

    // 死活監視タイマー開始
    lastHeartbeatAt = Date.now();
    resetHeartbeatTimer();

    // 10分強制切断の前（9分後）にプロアクティブ再接続をスケジュール
    clearTimeout(proactiveTimer);
    proactiveTimer = setTimeout(() => {
      console.log('[P2P] 10分制限対策: プロアクティブ再接続を実行します');
      forceReconnect();
    }, PROACTIVE_RECONNECT_MS);
  });

  // ---------- message ----------
  p2pWs.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      console.warn('[P2P] JSON パース失敗:', raw);
      return;
    }

    const code = data.code;

    // ------ code 555: 各地域ピア数（死活監視ハートビート） ------
    if (code === 555) {
      lastHeartbeatAt = Date.now();
      resetHeartbeatTimer(); // タイマーを延長
      console.log(`[死活監視] code 555 受信 (ピア数更新) 最終受信: ${new Date(lastHeartbeatAt).toLocaleTimeString('ja-JP')}`);
      // ブラウザへ死活ステータスを通知（表示には使わないが接続確認用）
      io.emit('p2pStatus', { connected: true, lastHeartbeat: lastHeartbeatAt });
      return;
    }

    // ------ ブラウザへ中継する対象: 551, 554, 556 ------
    // 551: 地震情報
    // 554: 緊急地震速報 検出（先行通知）
    // 556: 緊急地震速報 警報（エリア別詳細）
    if (code !== 551 && code !== 554 && code !== 556) {
      return;
    }

    // 重複チェック（同一 id は無視）
    const id = data._id || data.id;
    if (id && receivedIds.has(id)) {
      console.log(`[P2P] 重複受信をスキップ (id: ${id})`);
      return;
    }
    if (id) trackId(id);

    // ログ出力
    if (code === 554) {
      console.log('[P2P] code 554 受信: 緊急地震速報 検出');
    } else if (code === 556) {
      const hypo = data.earthquake && data.earthquake.hypocenter;
      console.log(
        '[P2P] code 556 受信: 緊急地震速報 警報' +
        ` 震央: ${hypo ? hypo.name : '不明'}` +
        ` M${hypo ? hypo.magnitude : '?'}`
      );
    } else if (code === 551) {
      const hypo = data.earthquake && data.earthquake.hypocenter;
      console.log(
        `[P2P] code 551 受信: ${hypo ? hypo.name : '不明'}` +
        ` M${hypo ? hypo.magnitude : '?'}` +
        ` 最大震度コード: ${data.earthquake ? data.earthquake.maxScale : '?'}`
      );
    }

    // ------ 自宅の揺れを判定する（code 556 のみ） ------
    if (code === 556 && CONFIG.sources.p2p) {
      const normalized = eewParser.fromP2P(data);
      if (normalized) {
        handleEEW(normalized).catch((e) => {
          console.error('[自宅判定] 処理中にエラー:', e.message);
        });
      }
    }

    // ブラウザへ中継
    // フロントエンドは code 554/556 両方を EEW として表示するよう
    // code 556 を 554 に正規化して送る（画面側の変更を最小化するため）
    const payload = code === 556
      ? Object.assign({}, data, { code: 554 })
      : data;

    io.emit('earthquake', payload);

    // code 551（地震情報）をサーバー側キャッシュにも追記する
    // WebSocket 経由の最新データで履歴を常に最新に保つ
    if (code === 551) {
      const entry = {
        code:       551,
        id:         data.id,
        earthquake: data.earthquake,
        points:     (data.points || [])
          .slice()
          .sort((a, b) => b.scale - a.scale),
      };
      // 先頭に追加して最大10件を維持
      cachedHistory.unshift(entry);
      if (cachedHistory.length > 10) cachedHistory.pop();
    }
  });

  // ---------- error ----------
  p2pWs.on('error', (err) => {
    console.error('[P2P] WebSocket エラー:', err.message);
  });

  // ---------- close ----------
  p2pWs.on('close', (wsCode, reason) => {
    console.warn(`[P2P] 切断されました (WS code: ${wsCode}) 理由: ${reason || 'なし'}`);

    // 各タイマーをクリア
    clearTimeout(proactiveTimer);
    clearTimeout(heartbeatTimer);

    // ブラウザへ切断を通知
    io.emit('p2pStatus', { connected: false });

    // 指数バックオフで再接続（最大60秒）
    console.log(`[P2P] ${retryDelay / 1000} 秒後に再接続します...`);
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      connectP2P(Math.min(retryDelay * 2, 60000));
    }, retryDelay);
  });
}

// ============================================================
// Wolfx（予報を含む緊急地震速報）
// ============================================================
let wolfxClient = null;

function connectWolfx() {
  wolfxClient = new WolfxClient();

  wolfxClient.on('open', () => {
    io.emit('wolfxStatus', { connected: true });
  });

  wolfxClient.on('close', () => {
    io.emit('wolfxStatus', { connected: false });
  });

  wolfxClient.on('heartbeat', (at) => {
    io.emit('wolfxStatus', { connected: true, lastHeartbeat: at });
  });

  wolfxClient.on('eew', (data) => {
    const normalized = eewParser.fromWolfx(data);
    if (!normalized) return;

    console.log(
      `[Wolfx] EEW 受信: ${normalized.hypocenterName} M${normalized.magnitude}` +
      ` 第${normalized.serial ?? '?'}報` +
      ` ${normalized.isWarn ? '警報' : '予報'}${normalized.isFinal ? '(最終)' : ''}`
    );

    handleEEW(normalized).catch((e) => {
      console.error('[自宅判定] 処理中にエラー:', e.message);
    });
  });

  wolfxClient.connect();
}

// ============================================================
// HTTP API
// ============================================================

// 自宅設定の要約をブラウザへ渡す（画面のヘッダー表示に使う）
app.get('/api/home', (req, res) => {
  const b = CONFIG.home.building;
  res.json({
    name: CONFIG.home.name,
    building: b.enabled
      ? { enabled: true, myFloor: b.myFloor, totalFloors: b.totalFloors, structure: b.structure }
      : { enabled: false },
    thresholds: {
      notice: CONFIG.alert.noticeIntensity,
      alert:  CONFIG.alert.alertIntensity,
      danger: CONFIG.alert.dangerIntensity,
    },
    useBuildingIntensity: CONFIG.alert.useBuildingIntensity,
    sources: CONFIG.sources,
    allowTestAlert: CONFIG.server.allowTestAlert,
  });
});

/**
 * 動作確認用のテスト発報。
 * 実際の地震を待たずに、警報の音・ブザー・画面表示を一通り確認できる。
 * 本番運用で誤って叩かれないよう config.server.allowTestAlert で無効にできる。
 */
app.post('/api/test-alert', async (req, res) => {
  if (!CONFIG.server.allowTestAlert) {
    res.status(403).json({ error: 'テスト発報は config.server.allowTestAlert で無効化されています。' });
    return;
  }

  const body = req.body || {};
  const magnitude = Number.isFinite(body.magnitude) ? body.magnitude : 7.0;
  const depth     = Number.isFinite(body.depth) ? body.depth : 20;
  // 指定がなければ自宅の北 80km を震央にする（緯度1度 ≒ 111km）
  const latitude  = Number.isFinite(body.latitude)  ? body.latitude  : CONFIG.home.latitude + 80 / 111;
  const longitude = Number.isFinite(body.longitude) ? body.longitude : CONFIG.home.longitude;

  const testEew = {
    source: 'test',
    eventId: `TEST-${Date.now()}`,
    serial: 1,
    hypocenterName: body.hypocenterName || 'テスト震源',
    latitude,
    longitude,
    depth,
    magnitude,
    // 主要動到達までのカウントダウンも確認できるよう「今」発生したことにする
    originTime: new Date(),
    announcedTime: new Date(),
    isWarn: true,
    isFinal: false,
    isCancel: false,
    isTraining: false,
    isAssumption: false,
    maxIntensityLabel: null,
    raw: { test: true },
  };

  console.log('[テスト] テスト発報を実行します');
  try {
    const result = await handleEEW(testEew);
    res.json({ ok: true, result });
  } catch (e) {
    console.error('[テスト] 発報中にエラー:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

/** 鳴りっぱなしのブザーを止める。 */
app.post('/api/stop-alert', async (req, res) => {
  await notifier.stopGpio();
  lastHomeAlert = null;
  io.emit('homeAlertClear', { reason: 'manual' });
  res.json({ ok: true });
});

// ============================================================
// Socket.IO 接続処理
// ============================================================
io.on('connection', (socket) => {
  console.log(`[Socket.IO] クライアントが接続しました: ${socket.id}`);

  // 接続直後に P2P API の現在の接続状態をクライアントへ通知する
  const isConnected = p2pWs && p2pWs.readyState === WebSocket.OPEN;
  socket.emit('p2pStatus', {
    connected: isConnected,
    lastHeartbeat: lastHeartbeatAt,
  });

  socket.emit('wolfxStatus', {
    enabled: CONFIG.sources.wolfx,
    connected: Boolean(wolfxClient && wolfxClient.connected),
    lastHeartbeat: wolfxClient ? wolfxClient.lastHeartbeatAt : null,
  });

  // 進行中の警報があれば、あとから開いた画面にも反映する。
  // カウントダウンはブラウザ側で「受信してからの経過時間」を引いて表示するため、
  // 送る前に、評価してから今までに経過したぶんを差し引いておく。
  const replay = buildHomeAlertReplay(lastHomeAlert, Date.now());
  if (replay) {
    socket.emit('homeAlert', replay);
  }

  // 起動時に取得済みの履歴をまとめて送信する（空の画面を防ぐ）
  if (cachedHistory.length > 0) {
    console.log(`[履歴] クライアント ${socket.id} へ ${cachedHistory.length} 件の履歴を送信`);
    socket.emit('historyLoad', cachedHistory);
  }

  socket.on('disconnect', () => {
    console.log(`[Socket.IO] クライアントが切断しました: ${socket.id}`);
  });
});

// ============================================================
// 終了処理
//   停止時に GPIO を確実に落とす（ブザーが鳴りっぱなしになるのを防ぐ）
// ============================================================
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[終了] ${signal} を受信しました。停止します...`);

  if (wolfxClient) wolfxClient.stop();
  if (p2pWs) p2pWs.close();
  clearTimeout(reconnectTimer);
  clearTimeout(proactiveTimer);
  clearTimeout(heartbeatTimer);

  await notifier.stopGpio();
  server.close(() => process.exit(0));

  // ソケットが残っていても一定時間で強制終了する
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ============================================================
// サーバー起動
// ============================================================
const PORT = CONFIG.server.port;
server.listen(PORT, () => {
  const b = CONFIG.home.building;
  console.log('========================================');
  console.log(' 緊急地震速報ダッシュボード + 自宅警報');
  console.log('========================================');
  console.log(` URL: http://localhost:${PORT}`);
  console.log(` 設定ファイル: ${loaded.path}`);
  console.log(` 自宅: ${CONFIG.home.name} (${CONFIG.home.latitude}, ${CONFIG.home.longitude})`);
  if (b.enabled) {
    console.log(` 建物: ${b.totalFloors}階建て ${b.structure.toUpperCase()}造 / 居住 ${b.myFloor}階`);
  } else {
    console.log(' 建物: 高層階補正なし（地表の震度で判定）');
  }
  console.log(
    ` しきい値: 注意 ${CONFIG.alert.noticeIntensity} /` +
    ` 警戒 ${CONFIG.alert.alertIntensity} /` +
    ` 危険 ${CONFIG.alert.dangerIntensity} （計測震度）`
  );
  console.log(` 判定基準: ${CONFIG.alert.useBuildingIntensity ? '居住階の体感震度' : '地表の震度'}`);
  console.log(' データソース:');
  console.log(`   P2P地震情報 (警報のみ): ${CONFIG.sources.p2p ? '有効' : '無効'}`);
  console.log(`   Wolfx (予報も受信)    : ${CONFIG.sources.wolfx ? '有効' : '無効'}`);
  console.log(' 警報出力:');
  console.log(`   サウンド: ${CONFIG.alert.sound.enabled ? CONFIG.alert.sound.command : '無効'}`);
  console.log(`   読み上げ: ${CONFIG.alert.speech.enabled ? CONFIG.alert.speech.command : '無効'}`);
  console.log(`   GPIO    : ${CONFIG.alert.gpio.enabled ? CONFIG.alert.gpio.onCommand : '無効'}`);
  console.log(`   Webhook : ${CONFIG.alert.webhook.enabled ? CONFIG.alert.webhook.url : '無効'}`);
  console.log('========================================');

  // 起動時に REST API から過去の地震履歴を取得する
  fetchHistory();

  // データソースへ接続する
  connectP2P();
  if (CONFIG.sources.wolfx) {
    connectWolfx();
  }
});
