'use strict';

// ============================================================
// 警報の出力
//
//   Raspberry Pi 本体側で鳴らす・光らせる・外部へ飛ばす処理をまとめる。
//   ブラウザ側の警報は server.js から Socket.IO で送るのでここでは扱わない。
//
//   出力先はすべて任意で、config.json で有効にしたものだけ動く。
//     sound   … スピーカーで警報音を鳴らす（aplay など）
//     speech  … 内容を読み上げる（espeak-ng など）
//     gpio    … ブザー・LED を鳴らす／光らせる（gpioset, pinctrl など）
//     webhook … スマートフォンなどへ HTTP で飛ばす（ntfy など）
//
//   どの出力も失敗してもプロセスを落とさない。
//   一つ壊れても他の手段で警報が届くようにするため。
// ============================================================

const { execFile } = require('child_process');

// 外部コマンドが固まったときに残り続けないよう上限を設ける
const COMMAND_TIMEOUT_MS = 15000;

/**
 * 警報の本文を組み立てる。読み上げにも Webhook にも同じ文面を使う。
 * @param {object} result HomeAlertEvaluator の評価結果
 */
function buildMessage(result) {
  const est = result.estimate;
  const scale = result.scale ? result.scale.label : '不明';
  const parts = [];

  parts.push(result.level === 'danger' ? '緊急地震速報。強い揺れに警戒。' : '緊急地震速報。');
  parts.push(`震源は${result.hypocenterName}、マグニチュード${result.magnitude}。`);
  parts.push(`${result.homeName}の予想は${scale}。`);

  if (est && Number.isFinite(est.secondsUntilS)) {
    const sec = Math.round(est.secondsUntilS);
    parts.push(sec > 0 ? `主要動まで約${sec}秒。` : '主要動はまもなく到達します。');
  }

  if (est && est.building.applied) {
    parts.push(`${est.building.floor}階での揺れの目安です。`);
    if (est.longPeriodClass && est.longPeriodClass.class >= 2) {
      parts.push(`長周期地震動 ${est.longPeriodClass.class} 相当。大きくゆっくり長く揺れるおそれ。`);
    }
  }

  return parts.join('');
}

/** Webhook 用の1行サマリ。 */
function buildSummary(result) {
  const scale = result.scale ? result.scale.label : '震度不明';
  const est = result.estimate;
  const sec = est && Number.isFinite(est.secondsUntilS) ? Math.max(0, Math.round(est.secondsUntilS)) : null;
  const dist = est ? Math.round(est.epicentralDistanceKm) : null;

  return [
    `【${result.levelLabel}】${result.homeName} 予想${scale}`,
    `震源: ${result.hypocenterName} M${result.magnitude} 深さ${result.depth}km`,
    dist === null ? null : `震央距離 約${dist}km`,
    sec === null ? null : `主要動まで 約${sec}秒`,
    est && est.building.applied ? `${est.building.floor}階/${est.building.totalFloors}階の推定` : null,
  ].filter(Boolean).join(' / ');
}

class Notifier {
  /**
   * @param {object} config  設定全体
   * @param {object} [logger] console 互換のロガー
   */
  constructor(config, logger = console) {
    this.config = config;
    this.log = logger;
    this.gpioOffTimer = null;
  }

  setConfig(config) {
    this.config = config;
  }

  /** 外部コマンドを実行する。失敗しても例外を投げず false を返す。 */
  _run(label, command, args) {
    return new Promise((resolve) => {
      if (!command) {
        resolve(false);
        return;
      }
      execFile(command, args || [], { timeout: COMMAND_TIMEOUT_MS }, (err, _stdout, stderr) => {
        if (err) {
          const hint = err.code === 'ENOENT'
            ? `コマンドが見つかりません（${command} をインストールするか config.json を修正してください）`
            : err.message;
          this.log.error(`[警報:${label}] 実行に失敗しました: ${hint}`);
          if (stderr) this.log.error(`[警報:${label}] stderr: ${String(stderr).trim()}`);
          resolve(false);
          return;
        }
        resolve(true);
      });
    });
  }

  /** スピーカーで警報音を鳴らす。 */
  async _playSound() {
    const cfg = this.config.alert.sound;
    if (!cfg.enabled) return;
    await this._run('サウンド', cfg.command, cfg.args);
  }

  /**
   * 警報内容を読み上げる。
   * args の中の "{{text}}" が読み上げ文に置き換わる。
   * 置換対象が無ければ末尾に本文を足す。
   */
  async _speak(text) {
    const cfg = this.config.alert.speech;
    if (!cfg.enabled) return;

    const args = (cfg.args || []).map((a) => String(a).replace('{{text}}', text));
    if (!(cfg.args || []).some((a) => String(a).includes('{{text}}'))) {
      args.push(text);
    }
    await this._run('読み上げ', cfg.command, args);
  }

  /**
   * ブザー・LED を作動させ、一定時間後に自動で止める。
   * 警報が重なった場合は停止タイマーを引き直して鳴動を延長する。
   */
  async _fireGpio() {
    const cfg = this.config.alert.gpio;
    if (!cfg.enabled) return;

    clearTimeout(this.gpioOffTimer);
    await this._run('GPIO-ON', cfg.onCommand, cfg.onArgs);

    this.gpioOffTimer = setTimeout(() => {
      this.gpioOffTimer = null;
      this._run('GPIO-OFF', cfg.offCommand, cfg.offArgs);
    }, Math.max(1, cfg.durationSec) * 1000);
  }

  /** GPIO を即座に停止する（終了処理・手動停止用）。 */
  async stopGpio() {
    const cfg = this.config.alert.gpio;
    clearTimeout(this.gpioOffTimer);
    this.gpioOffTimer = null;
    if (!cfg.enabled) return;
    await this._run('GPIO-OFF', cfg.offCommand, cfg.offArgs);
  }

  /** Webhook（ntfy など）へ通知を送る。 */
  async _postWebhook(result, summary) {
    const cfg = this.config.alert.webhook;
    if (!cfg.enabled || !cfg.url) return;

    const isJson = /json/i.test(cfg.contentType || '');
    const body = isJson
      ? JSON.stringify({
          level: result.level,
          home: result.homeName,
          scale: result.scale ? result.scale.label : null,
          intensity: result.intensity,
          hypocenter: result.hypocenterName,
          magnitude: result.magnitude,
          depth: result.depth,
          secondsUntilS: result.estimate ? result.estimate.secondsUntilS : null,
          summary,
        })
      : summary;

    try {
      const res = await fetch(cfg.url, {
        method: cfg.method || 'POST',
        headers: { 'Content-Type': cfg.contentType || 'text/plain', ...(cfg.headers || {}) },
        body,
        signal: AbortSignal.timeout(cfg.timeoutMs || 4000),
      });
      if (!res.ok) {
        this.log.error(`[警報:Webhook] 送信先が ${res.status} を返しました`);
      }
    } catch (e) {
      this.log.error(`[警報:Webhook] 送信に失敗しました: ${e.message}`);
    }
  }

  /**
   * 警報を出力する。
   * 各出力は互いに待たずに並行して走らせる（読み上げの数秒でブザーが遅れないように）。
   *
   * @param {object} result HomeAlertEvaluator の評価結果
   * @returns {Promise<{message:string, summary:string}>}
   */
  async fire(result) {
    const message = buildMessage(result);
    const summary = buildSummary(result);

    this.log.warn(`[警報] ${summary}`);

    await Promise.allSettled([
      this._fireGpio(),
      this._playSound().then(() => this._speak(message)),
      this._postWebhook(result, summary),
    ]);

    return { message, summary };
  }
}

module.exports = { Notifier, buildMessage, buildSummary };
