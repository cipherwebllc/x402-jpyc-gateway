// 上流の失敗の種類。サーバーログに書いてよいのは、この閉じた一覧の言葉と、http アダプタの上流の HTTP の状態
// (http_503 など) だけ。例外の文面・name・SDK の code には上流の本文や q が入りうるので、そこからは作らない。
const REASONS = [
  // coo-icp: canister が send_message を断った理由。busy は、同じ identity の要求が動いているときと、canister 全体の
  // 上限 (同時の数・1 分の回数・保存の量) のときがあり、canister の応答からは区別できない。
  'invalid', 'failed', 'busy', 'cleared', 'in_progress', 'conflict',
  // coo-icp: このインスタンスの待ち行列があふれた / 空きを待つうちに期限が来た / 使える identity が残っていない /
  // 呼び出しの途中で期限が来た。
  'queue_full', 'queue_timeout', 'no_identity', 'deadline',
  // coo-icp: SDK の呼び出しが失敗した (agent の作成・clear_conversation・send_message)。
  'agent_error', 'clear_error', 'send_error',
  // http: 時間切れ / 通信の失敗 / 本文が JSON でない。
  'timeout', 'network', 'invalid_json',
  // アダプタの結果を JSON にできない。
  'not_serializable',
] as const;
type Reason = (typeof REASONS)[number];

const LOGGABLE: ReadonlySet<string> = new Set(REASONS);
const HTTP_STATUS = /^http_[1-5][0-9]{2}$/;

/** 種類の分かっている上流の失敗。message はこのコードが書く固定の言葉にし、上流の本文や q を入れない。 */
export class UpstreamFailure extends Error {
  readonly upstreamFailure: Reason | `http_${number}`;

  constructor(reason: Reason | `http_${number}`, message: string) {
    super(message);
    this.upstreamFailure = reason;
  }
}

/** ログに書く失敗の種類。一覧にないもの (種類の分からない例外を含む) は、すべて 'error'。例外は投げない。 */
export function upstreamFailureReason(error: unknown): string {
  // instanceof では見ない。値を一覧と照らすので、どこで作られた例外でも、一覧にない文字列は通らない。
  let reason: unknown;
  try {
    reason = (error as { upstreamFailure?: unknown } | null | undefined)?.upstreamFailure;
  } catch {
    // 読むだけで投げる getter や Proxy。ここで投げると 502 を返せない。
  }
  return typeof reason === 'string' && (LOGGABLE.has(reason) || HTTP_STATUS.test(reason)) ? reason : 'error';
}
