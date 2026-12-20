// JPYC の出品 (OpenPay discovery) のキャッシュと、このリクエスト用の accepts。
// accepts の resource だけを実際のリクエスト URL に差し替える
// (金銭フィールドはカタログ掲載値のまま — 改ざん検知と両立させるため)。

import { OPENPAY_ORIGIN, READ_TIMEOUT_MS, termsMaxAgeMs } from './openpay';
import {
  rejectSellerRequirements,
  rethrowSellerRequirements,
  sellerConfig,
  supportedJpycAccepts,
  validateJpycListing,
} from './sellerPins';
import { TermsCache, type TermsRead } from './termsCache';
import type { CatalogItem, PaymentRequirements } from './types';

async function readListing(resourceId: string): Promise<TermsRead> {
  let res: Response;
  try {
    res = await fetch(OPENPAY_ORIGIN + '/api/discovery/' + encodeURIComponent(resourceId), {
      cache: 'no-store',
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
  } catch {
    return { kind: 'unavailable', reason: 'OpenPay temporarily unavailable (discovery request failed)' };
  }
  // 404 は出品が消えた確かな知らせ。購入できない出品の 402 をキャッシュから出し続けない。
  if (res.status === 404) return { kind: 'gone', reason: 'OpenPay listing not found or not public (HTTP 404)' };
  if (res.status >= 500) return { kind: 'unavailable', reason: `OpenPay temporarily unavailable (HTTP ${res.status})` };
  if (!res.ok) return { kind: 'unavailable', reason: `OpenPay discovery request failed (HTTP ${res.status})` };
  try {
    return { kind: 'ok', value: await res.json() };
  } catch {
    return { kind: 'unavailable', reason: 'invalid discovery response' };
  }
}

// 検証済みの掲載値だけをキャッシュする (支払いあり 5 分 / なし 30 分で使う)。
const listingCache = new TermsCache<CatalogItem>({
  read: readListing,
  timedOut: 'OpenPay temporarily unavailable (discovery request timed out)',
});

export function resetAcceptsCache(): void {
  listingCache.reset();
}

async function listingAccepts(maxAgeMs: number): Promise<PaymentRequirements[]> {
  const config = sellerConfig();
  const result = await listingCache.get(config.resourceId, maxAgeMs, (value) => {
    validateJpycListing(value, config);
    return value;
  });
  if (result.kind === 'rejected') throw result.error;
  // 取れなかった理由は、取得のときに 1 回だけ記録した。
  if (result.kind !== 'ok') rethrowSellerRequirements(result.reason);
  // キャッシュのヒットでも、待っていた取得の結果でも、要求ごとに pin を確かめ直す。
  validateJpycListing(result.value, config);
  // 掲載値の年齢は取得の開始時刻から数える。応答が遅れた分だけ新しく見せない。
  if (Date.now() - result.startedAt >= maxAgeMs) {
    rejectSellerRequirements('OpenPay discovery response too old');
  }
  return supportedJpycAccepts(result.value, config);
}

// resource だけをリクエスト URL (クエリ込み) に差し替えた accepts を返す。
// 買い手は accept.resource と自分が叩いた URL の一致を検証するため resource は
// 差し替えが必要だが、金銭フィールド (network/asset/payTo/maxAmountRequired 等) は
// カタログ掲載値と照合されるので絶対に触らない。
// forPayment を省略したときは支払い扱い (厳しい側の 5 分) にする。
export async function acceptsFor(
  requestUrl: string,
  options: { forPayment?: boolean } = {},
): Promise<PaymentRequirements[]> {
  const accepts = await listingAccepts(termsMaxAgeMs(options.forPayment));
  // sellerConfig() が確かめたのは discovery を待つ前。待つ間に消えた場合もここで止める。
  const configuredResource = process.env.MY_RESOURCE_URL;
  if (!configuredResource) {
    throw new Error('MY_RESOURCE_URL is not set');
  }

  const configuredUrl = new URL(configuredResource);
  const actualRequestUrl = new URL(requestUrl);
  configuredUrl.hash = '';
  configuredUrl.search = actualRequestUrl.search;
  const resource = configuredUrl.toString();

  return accepts.map((a) => ({ ...structuredClone(a), resource }));
}
