'use strict';

// ============================================================
// 緊急地震速報ダッシュボード - サーバー（P2P地震情報 API 実接続版）
// P2P地震情報 WebSocket API からリアルタイムデータを受信し、
// Socket.IO でブラウザへ中継する
//
// 受信する code の種類:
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
const { Server } = require('socket.io');
const WebSocket  = require('ws');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server);

// 静的ファイルの配信（public/ ディレクトリ）
app.use(express.static('public'));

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
// 起動時の履歴取得（REST API）
// ============================================================
const HISTORY_API_URL = 'https://api.p2pquake.net/v2/history?codes=551&limit=20';

// サーバー側で保持する過去の地震履歴（最新20件）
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
// 接続管理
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
      console.log(`[P2P] code 554 受信: 緊急地震速報 検出`);
    } else if (code === 556) {
      const hypo = data.earthquake && data.earthquake.hypocenter;
      console.log(
        `[P2P] code 556 受信: 緊急地震速報 警報` +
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
      // 先頭に追加して最大20件を維持
      cachedHistory.unshift(entry);
      if (cachedHistory.length > 20) cachedHistory.pop();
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
// サーバー起動
// ============================================================
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`========================================`);
  console.log(` 緊急地震速報ダッシュボード サーバー起動`);
  console.log(` URL: http://localhost:${PORT}`);
  console.log(` データソース: P2P地震情報 WebSocket API`);
  console.log(`  死活監視: code 555（ピア数）を利用`);
  console.log(`  ハートビートタイムアウト: ${HEARTBEAT_TIMEOUT_MS / 60000}分`);
  console.log(`  プロアクティブ再接続: ${PROACTIVE_RECONNECT_MS / 60000}分ごと`);
  console.log(`========================================`);

  // 起動時に REST API から過去の地震履歴を取得する
  fetchHistory();

  // サーバー起動後すぐに P2P API へ接続開始
  connectP2P();
});
