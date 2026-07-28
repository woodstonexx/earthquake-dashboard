'use strict';

// ============================================================
// Wolfx Open API（jma_eew）WebSocket クライアント
//
//   P2P地震情報の code 556 は「警報」だけが流れてくるため、
//   震度4程度にとどまる予報は受け取れない。
//   高層階では地表が震度3〜4でも体感はもっと大きくなるので、
//   予報も含めて受け取れるこのソースを併用する。
//
//   サーバーから定期的にハートビートが届くので、
//   一定時間途切れたら回線が死んだとみなして張り直す。
// ============================================================

const EventEmitter = require('events');
const WebSocket = require('ws');

const WOLFX_WS_URL = 'wss://ws-api.wolfx.jp/jma_eew';

// ハートビートがこの時間届かなければ再接続する
const HEARTBEAT_TIMEOUT_MS = 3 * 60 * 1000;

// 再接続の待ち時間（指数バックオフ）
const INITIAL_RETRY_MS = 3000;
const MAX_RETRY_MS = 60000;

/**
 * @fires WolfxClient#open        接続完了
 * @fires WolfxClient#close       切断
 * @fires WolfxClient#heartbeat   ハートビート受信
 * @fires WolfxClient#eew         EEW メッセージ（生 JSON）
 */
class WolfxClient extends EventEmitter {
  constructor({ url = WOLFX_WS_URL, logger = console } = {}) {
    super();
    this.url = url;
    this.log = logger;

    this.ws = null;
    this.stopped = false;
    this.retryDelay = INITIAL_RETRY_MS;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.lastHeartbeatAt = null;
  }

  get connected() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  connect() {
    if (this.stopped) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.log.log(`[Wolfx] 接続中... ${this.url}`);
    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.on('open', () => {
      this.log.log('[Wolfx] 接続しました');
      this.retryDelay = INITIAL_RETRY_MS;
      this.lastHeartbeatAt = Date.now();
      this._resetHeartbeatTimer();

      // 接続直後に最新の1件を要求する。
      // 起動時点ですでに進行中の地震があれば拾える。
      try {
        ws.send('query');
      } catch {
        // 送信できなくても以降のプッシュ受信には影響しないので無視する
      }

      this.emit('open');
    });

    ws.on('message', (raw) => {
      let data;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        // Wolfx は稀に "pong" のような素のテキストも返すため、
        // JSON でなければハートビート扱いにして先へ進む
        this.lastHeartbeatAt = Date.now();
        this._resetHeartbeatTimer();
        return;
      }

      if (data.type === 'heartbeat' || data.type === 'pong') {
        this.lastHeartbeatAt = Date.now();
        this._resetHeartbeatTimer();
        this.emit('heartbeat', this.lastHeartbeatAt);
        return;
      }

      if (data.type === 'jma_eew') {
        // EEW の受信自体も生存の証拠として扱う
        this.lastHeartbeatAt = Date.now();
        this._resetHeartbeatTimer();
        this.emit('eew', data);
      }
    });

    ws.on('error', (err) => {
      this.log.error(`[Wolfx] WebSocket エラー: ${err.message}`);
    });

    ws.on('close', (code) => {
      clearTimeout(this.heartbeatTimer);
      if (this.ws === ws) this.ws = null;
      this.emit('close', code);

      if (this.stopped) return;
      this.log.warn(`[Wolfx] 切断されました (code: ${code}) ${this.retryDelay / 1000} 秒後に再接続します`);
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => {
        this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS);
        this.connect();
      }, this.retryDelay);
    });
  }

  _resetHeartbeatTimer() {
    clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      this.log.warn(`[Wolfx] ${HEARTBEAT_TIMEOUT_MS / 1000}秒間 応答がありません。再接続します`);
      if (this.ws) {
        this.ws.terminate(); // close イベント経由で再接続される
      } else {
        this.connect();
      }
    }, HEARTBEAT_TIMEOUT_MS);
  }

  /** 再接続を止めて切断する。 */
  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.heartbeatTimer);
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

module.exports = { WolfxClient, WOLFX_WS_URL };
