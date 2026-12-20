// 決済条件 (JPYC の出品・USDC の決済条件) の取得とキャッシュ。lib/listing.ts と lib/usdcFace.ts がそれぞれ 1 つずつ持つ
// (世代もキャッシュごと。USDC の 409 で JPYC の出品まで捨てない)。
//
// - 同じ世代・同じ resourceId の取得は 1 本だけ。同時の要求は、その 1 本の結果を待つ。
// - 取れて pin を通った値だけを、取得の開始時刻つきでキャッシュに入れる (時刻は Date.now。鮮度 5 分 / 30 分を測る)。
// - 取れなかったとき (404 も含む) は 5 秒だけ取りに行かず、同じ答えを返す (保留)。pin が合わない値は保留しない。
// - reset() は世代を進め、キャッシュと保留を消す (relay の 409 のあと)。reset の前に始めた取得の結果は、キャッシュに
//   入れず、待っていた要求にも渡さない。待っていた要求は、新しい世代でもう 1 回だけ取り直す。

import { READ_TIMEOUT_MS } from './openpay';

/** 取得に失敗したあと、取りに行かない時間。 */
export const FAILURE_HOLD_MS = 5_000;
/** 1 本の取得を待つ上限。読み取り自体の上限 (5 秒) が効かなかったときの備え。同時の要求が全員で待つので、ここで切る。 */
export const TERMS_READ_LIMIT_MS = READ_TIMEOUT_MS + 1_000;
/** 1 回の get() で待つ取得の数の上限 (待つあいだに reset されたら、新しい世代でもう 1 回だけ取り直す)。 */
export const TERMS_READ_ATTEMPTS = 2;
const CHANGED_WHILE_READING = 'payment terms changed while reading';

/** 1 回の読み取りの結果 (読み取りは例外を投げない)。reason は記録に書く固定の言葉 (相手の本文を入れない)。 */
export type TermsRead =
  | { kind: 'ok'; value: unknown }
  | { kind: 'gone'; reason: string }
  | { kind: 'unavailable'; reason: string };

export type TermsResult<T> =
  | { kind: 'ok'; value: T; startedAt: number }
  | { kind: 'gone'; reason: string }
  | { kind: 'unavailable'; reason: string }
  /** 取れた値が pin を通らなかった。理由は accept が記録済み。待っていた要求はみな同じ例外で断る。 */
  | { kind: 'rejected'; error: unknown };

type Flight<T> = { key: string; generation: number; done: Promise<TermsResult<T>> };
/** pin を確かめて値を返す。合わなければ理由を記録して throw する。 */
export type Accept<T> = (value: unknown) => T;

export class TermsCache<T> {
  private generation = 0;
  private entry: { key: string; value: T; startedAt: number } | null = null;
  private flight: Flight<T> | null = null;
  // 期限は単調な時計 (performance.now) と壁時計 (Date.now) の両方で持ち、どちらかが過ぎたら取り直す。壁時計が戻っても
  // 保留は延びず、インスタンスの凍結中に単調な時計が止まる環境でも、次の要求まで保留が残らない。
  private hold: { key: string; until: number; wallUntil: number; result: TermsResult<T> } | null = null;

  constructor(private readonly options: {
    read(key: string): Promise<TermsRead>;
    /** 待つ上限を過ぎたときの理由。 */
    timedOut: string;
  }) {}

  reset(): void {
    this.generation += 1;
    this.entry = null;
    this.hold = null;
  }

  /**
   * 開始時刻から maxAgeMs 以内のキャッシュか、取得の結果を返す。ok の値はキャッシュと共有なので、呼び出し側は
   * 書き換えずに複製して使い、pin も自分で確かめ直す (キャッシュのヒットと同じく、要求ごとに毎回)。
   * accept は、この要求が取得を始めたときに、取れた値をキャッシュに入れてよいかを決める (取得の前に読んだ設定で確かめる)。
   */
  async get(key: string, maxAgeMs: number, accept: Accept<T>): Promise<TermsResult<T>> {
    for (let attempt = 0; attempt < TERMS_READ_ATTEMPTS; attempt += 1) {
      const entry = this.entry;
      // ヒットで時刻を延ばさない。支払いの 5 分は取得の開始から数える。
      if (entry?.key === key && Date.now() - entry.startedAt < maxAgeMs) {
        return { kind: 'ok', value: entry.value, startedAt: entry.startedAt };
      }
      const hold = this.hold;
      if (hold?.key === key && performance.now() < hold.until && Date.now() < hold.wallUntil) return hold.result;
      const generation = this.generation;
      const flight = this.flight?.key === key && this.flight.generation === generation
        ? this.flight : this.start(key, generation, accept);
      const result = await flight.done;
      if (this.generation === generation) return result;
      // 待つあいだに reset された。reset の前の結果は渡さず、新しい世代で取り直す。
    }
    // 待つあいだに 2 回 reset された (ほかの要求の relay の 409 が続いた)。保留はしない (今の世代の取得の結果ではない)。
    console.error(`[openpay-x402] ${CHANGED_WHILE_READING}`);
    return { kind: 'unavailable', reason: CHANGED_WHILE_READING };
  }

  private start(key: string, generation: number, accept: Accept<T>): Flight<T> {
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<TermsRead>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'unavailable', reason: this.options.timedOut }), TERMS_READ_LIMIT_MS);
    });
    const done = Promise.race([this.options.read(key), limit])
      .finally(() => clearTimeout(timer))
      .then((read) => this.settle(key, generation, startedAt, read, accept));
    const flight: Flight<T> = { key, generation, done };
    this.flight = flight;
    const clear = () => {
      if (this.flight === flight) this.flight = null;
    };
    void done.then(clear, clear);
    return flight;
  }

  // 世代の確かめとキャッシュへの書き込みのあいだに await を挟まない (ここは同期)。
  private settle(key: string, generation: number, startedAt: number, read: TermsRead, accept: Accept<T>): TermsResult<T> {
    const current = this.generation === generation;
    if (read.kind === 'ok') {
      let value: T;
      try {
        value = accept(read.value);
      } catch (error) {
        return { kind: 'rejected', error };
      }
      if (current) this.entry = { key, value, startedAt };
      return { kind: 'ok', value, startedAt };
    }
    // 取れなかった理由は、取得 1 回につき 1 行 (待っていた要求ごと・保留中の要求ごとには書かない)。
    console.error(`[openpay-x402] ${read.reason}`);
    const result: TermsResult<T> = read;
    if (current) {
      // 404 は「もう売っていない」の確かな知らせ。キャッシュから出し続けない。ほかの失敗では今のキャッシュを残す。
      if (read.kind === 'gone' && this.entry?.key === key) this.entry = null;
      this.hold = { key, until: performance.now() + FAILURE_HOLD_MS, wallUntil: Date.now() + FAILURE_HOLD_MS, result };
    }
    return result;
  }
}
