'use strict';

// ============================================================
// 「自宅は揺れるか？」の判定
//
//   正規化済み EEW を受け取り、自宅地点の推定震度を計算して
//   警報レベルを決める。緊急地震速報は同じ地震について
//   第1報・第2報…と続報が届くので、
//     - 同じ地震で何度も鳴らさない
//     - ただし推定が上振れしたら鳴らし直す（エスカレーション）
//   という制御もここで行う。
// ============================================================

const { estimateAtHome } = require('./intensity');
const { isEstimatable } = require('./eew');

// 警報レベル（弱い順）。数値が大きいほど深刻。
const LEVELS = {
  none:   { rank: 0, key: 'none',   label: '影響なし' },
  notice: { rank: 1, key: 'notice', label: '注意' },
  alert:  { rank: 2, key: 'alert',  label: '警戒' },
  danger: { rank: 3, key: 'danger', label: '危険' },
};

// 外部出力（ブザー・音声・Webhook）を鳴らす下限レベル
const NOTIFY_MIN_RANK = LEVELS.alert.rank;

// 続報を追跡する上限。これを超えたら古いイベントから捨てる
const MAX_TRACKED_EVENTS = 200;
// 最後の更新からこの時間が過ぎたイベントは追跡対象から外す
const EVENT_TTL_MS = 30 * 60 * 1000;

// 発生時刻がこの範囲で一致すれば同じ地震とみなす（データソース間の突き合わせ用）
const SAME_EVENT_ORIGIN_TOLERANCE_MS = 5000;

class HomeAlertEvaluator {
  constructor(config) {
    this.config = config;
    /** @type {Map<string, {level:string, intensity:number, notifiedAt:number, updatedAt:number}>} */
    this.events = new Map();
  }

  /** 設定を差し替える（設定リロード用）。 */
  setConfig(config) {
    this.config = config;
  }

  /** 追跡中のイベント情報を捨てる（テスト・再起動相当）。 */
  reset() {
    this.events.clear();
  }

  /**
   * 古くなった追跡情報を削除する。
   * Map は挿入順を保つので、先頭から順に見て期限切れを消す。
   */
  _pruneEvents(now) {
    for (const [id, state] of this.events) {
      if (now - state.updatedAt > EVENT_TTL_MS) {
        this.events.delete(id);
      }
    }
    while (this.events.size > MAX_TRACKED_EVENTS) {
      this.events.delete(this.events.keys().next().value);
    }
  }

  /**
   * この速報がどの地震の続報かを表すキーを決める。
   *
   * P2P と Wolfx を併用する場合、同じ地震でも eventId の形式が揃う保証がない。
   * どちらの API も気象庁の電文をもとにしているので発生時刻は一致するため、
   * 追跡中のイベントに近い発生時刻のものがあればそれと同じ地震とみなす。
   * 続報で発生時刻が数秒ぶん修正されることもあるので、多少の幅を持たせている。
   */
  _resolveKey(eew) {
    if (this.events.has(eew.eventId)) return eew.eventId;

    const originMs = eew.originTime ? eew.originTime.getTime() : null;
    if (originMs === null) return eew.eventId;

    for (const [key, state] of this.events) {
      if (state.originMs !== null && Math.abs(state.originMs - originMs) <= SAME_EVENT_ORIGIN_TOLERANCE_MS) {
        return key;
      }
    }
    return eew.eventId;
  }

  /** 計測震度から警報レベルを決める。 */
  _levelFor(intensity) {
    const { noticeIntensity, alertIntensity, dangerIntensity } = this.config.alert;
    if (intensity >= dangerIntensity) return LEVELS.danger;
    if (intensity >= alertIntensity)  return LEVELS.alert;
    if (intensity >= noticeIntensity) return LEVELS.notice;
    return LEVELS.none;
  }

  /**
   * EEW を評価する。
   *
   * @param {object} eew  lib/eew.js で正規化した EEW
   * @param {number} [now] 現在時刻（ミリ秒）。テストのために差し替え可能
   * @returns {object} 評価結果
   *   skipped        … 判定対象外だったか
   *   skipReason     … 対象外の理由
   *   level          … none / notice / alert / danger
   *   shouldNotify   … 外部出力（音・GPIO・Webhook）を実行すべきか
   *   notifyReason   … 出力する / しない理由
   *   estimate       … 推定結果（intensity.js の戻り値）
   */
  evaluate(eew, now = Date.now()) {
    const { alert, home } = this.config;
    this._pruneEvents(now);

    const base = {
      eventId: eew.eventId,
      serial: eew.serial,
      source: eew.source,
      hypocenterName: eew.hypocenterName,
      magnitude: eew.magnitude,
      depth: eew.depth,
      isWarn: eew.isWarn,
      isFinal: eew.isFinal,
      isCancel: eew.isCancel,
      isTraining: eew.isTraining,
      originTime: eew.originTime ? eew.originTime.toISOString() : null,
      evaluatedAt: now,
      homeName: home.name,
      skipped: false,
      skipReason: null,
      level: LEVELS.none.key,
      levelLabel: LEVELS.none.label,
      shouldNotify: false,
      notifyReason: null,
      estimate: null,
    };

    // 同じ地震の続報をまとめるためのキー（データソースが違っても揃うようにする）
    const key = this._resolveKey(eew);
    const originMs = eew.originTime ? eew.originTime.getTime() : null;

    // --- 取消報: 画面をすぐ平常に戻したいので通知対象にする ---
    if (eew.isCancel) {
      this.events.delete(key);
      return { ...base, skipped: true, skipReason: 'cancelled', cancelled: true };
    }

    // --- 訓練報・仮定震源 ---
    if (eew.isTraining && !alert.includeTraining) {
      return { ...base, skipped: true, skipReason: 'training' };
    }
    if (eew.isAssumption && !alert.includeTraining) {
      return { ...base, skipped: true, skipReason: 'assumption' };
    }

    // --- 震源情報が揃っていなければ推定できない ---
    if (!isEstimatable(eew)) {
      return { ...base, skipped: true, skipReason: 'insufficient_hypocenter' };
    }

    // --- 小さすぎる地震は計算せず切り捨てる ---
    if (eew.magnitude < alert.minMagnitude) {
      return { ...base, skipped: true, skipReason: 'below_min_magnitude' };
    }

    // --- 自宅地点の揺れを推定する ---
    const estimate = estimateAtHome(home, {
      latitude: eew.latitude,
      longitude: eew.longitude,
      depth: eew.depth,
      magnitude: eew.magnitude,
      originTime: eew.originTime,
    }, {
      faultType: alert.faultType,
      safetyMargin: alert.safetyMargin,
      faultExtentCorrection: alert.faultExtentCorrection !== false,
      now,
    });

    // 判定に使う震度: 高層階補正ありなら体感震度、なしなら地表震度
    const intensity = alert.useBuildingIntensity && estimate.building.applied
      ? estimate.floorIntensity
      : estimate.groundIntensity;

    const level = this._levelFor(intensity);
    const scale = alert.useBuildingIntensity && estimate.building.applied
      ? estimate.floorScale
      : estimate.groundScale;

    const result = {
      ...base,
      level: level.key,
      levelLabel: level.label,
      intensity,
      scale,
      estimate,
    };

    // --- 外部出力するかどうかの判定 ---
    const prev = this.events.get(key);
    const prevRank = prev ? LEVELS[prev.level].rank : -1;

    if (level.rank < NOTIFY_MIN_RANK) {
      // しきい値未満。以降の続報で上振れする可能性があるので状態だけ記録しておく
      this.events.set(key, {
        level: level.key,
        intensity,
        originMs,
        notifiedAt: prev ? prev.notifiedAt : 0,
        updatedAt: now,
      });
      return { ...result, shouldNotify: false, notifyReason: 'below_threshold' };
    }

    let shouldNotify = false;
    let notifyReason;

    if (!prev || prevRank < NOTIFY_MIN_RANK) {
      // この地震で初めてしきい値を超えた
      shouldNotify = true;
      notifyReason = 'first_alert';
    } else if (level.rank > prevRank) {
      // 続報でレベルが上がった（例: 警戒 → 危険）
      shouldNotify = true;
      notifyReason = 'level_escalated';
    } else if (
      alert.reAlertOnEscalation &&
      intensity >= prev.intensity + alert.escalationStepIntensity &&
      now - prev.notifiedAt >= alert.cooldownSec * 1000
    ) {
      // 同じレベルのままでも推定震度がはっきり上振れした
      shouldNotify = true;
      notifyReason = 'intensity_escalated';
    } else {
      notifyReason = 'duplicate_suppressed';
    }

    this.events.set(key, {
      level: level.key,
      // 上振れ判定の基準は「これまでの最大値」にする。
      // 続報で推定が下がったあと再び戻っただけで鳴らさないため。
      intensity: prev ? Math.max(prev.intensity, intensity) : intensity,
      originMs,
      notifiedAt: shouldNotify ? now : (prev ? prev.notifiedAt : 0),
      updatedAt: now,
    });

    return { ...result, shouldNotify, notifyReason };
  }
}

module.exports = { HomeAlertEvaluator, LEVELS, NOTIFY_MIN_RANK };
