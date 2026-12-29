import { UpstreamFailure } from './failure';
import type { Adapter } from './types';

// 汎用 HTTP アダプタ: UPSTREAM_URL に ?q=... を付けて GET し、JSON をそのまま中継する。
// coo-icp 以外の上流に転用するための口。
// 待つ上限は、purchase.ts の上流の打ち切り (125 秒) より短くする (打ち切りは、アダプタが終わらないときの備え)。
export const HTTP_TIMEOUT_MS = 30_000;

export const httpAdapter: Adapter = async ({ q }) => {
  const upstream = process.env.UPSTREAM_URL;
  if (!upstream) throw new Error('UPSTREAM_URL is not set');
  const url = new URL(upstream);
  url.searchParams.set('q', q);
  const signal = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  // 元の例外は捨てる。JSON.parse の文面には本文の断片が入る。時間切れのあとの失敗は、何であれ timeout とする。
  const failure = (reason: 'network' | 'invalid_json') => (signal.aborted
    ? new UpstreamFailure('timeout', 'upstream timed out')
    : new UpstreamFailure(reason, `upstream ${reason}`));

  let res: Response;
  try {
    res = await fetch(url, { signal, cache: 'no-store' });
  } catch {
    throw failure('network');
  }
  if (!res.ok) throw new UpstreamFailure(`http_${res.status}`, 'upstream responded ' + res.status);
  try {
    return await res.json();
  } catch (error) {
    // 本文の途中で通信が切れたときは TypeError、JSON として読めないときは SyntaxError。
    throw failure(error instanceof SyntaxError ? 'invalid_json' : 'network');
  }
};
