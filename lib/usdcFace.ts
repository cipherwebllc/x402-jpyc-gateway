// USDC (Base / Arc) の決済条件 (OpenPay relay の requirements) のキャッシュと、買い手に見せる形。

import { OPENPAY_ORIGIN, READ_TIMEOUT_MS, termsMaxAgeMs } from './openpay';
import { decodePaymentSignature } from './paymentHeader';
import { arcFaceProblem, sameJson, sellerConfig, validateUsdcFace } from './sellerPins';
import { TermsCache, type TermsRead } from './termsCache';
import type { SellerConfig, UsdcFace } from './types';
// Arc problems already logged, so a dropped Arc face does not log on every request.
const loggedArcProblems = new Set<string>();

async function readUsdcFace(resourceId: string): Promise<TermsRead> {
  let res: Response;
  try {
    res = await fetch(
      OPENPAY_ORIGIN + '/api/x402/relay/requirements?resourceId=' + encodeURIComponent(resourceId),
      { cache: 'no-store', signal: AbortSignal.timeout(READ_TIMEOUT_MS) },
    );
  } catch {
    return { kind: 'unavailable', reason: 'OpenPay USDC requirements unavailable (request failed)' };
  }
  // 404 は USDC 面の無効化 / リレー停止の確かな知らせ。止めた USDC 面をキャッシュから出し続けない。
  if (res.status === 404) return { kind: 'gone', reason: 'OpenPay USDC requirements not found (HTTP 404)' };
  if (!res.ok) return { kind: 'unavailable', reason: `OpenPay USDC requirements unavailable (HTTP ${res.status})` };
  try {
    return { kind: 'ok', value: await res.json() };
  } catch {
    return { kind: 'unavailable', reason: 'invalid USDC requirements response' };
  }
}

// 検証済みの決済条件だけをキャッシュする。USDC の verify / settle はこの値を使う。
const usdcFaceCache = new TermsCache<UsdcFace>({
  read: readUsdcFace,
  timedOut: 'OpenPay USDC requirements unavailable (request timed out)',
});

export function resetUsdcFaceCache(): void {
  usdcFaceCache.reset();
}

export function resetArcProblemLog(): void {
  loggedArcProblems.clear();
}

// Returns the face to serve: Arc money mismatches throw (both rails stop, like the Base face);
// Arc signing-domain mismatches drop only the Arc face, logged once per reason.
function servedUsdcFace(face: UsdcFace, config: SellerConfig): UsdcFace {
  if (face.arc === undefined) return face;
  const problem = arcFaceProblem(face, config);
  if (problem === null) return face;
  if (!loggedArcProblems.has(problem)) {
    loggedArcProblems.add(problem);
    // Only caller-defined reasons: never log remote bodies, wallets, URLs, or payment data.
    console.error(`[openpay-x402] ${problem}; Arc face disabled`);
  }
  const served = { ...face };
  delete served.arc;
  return served;
}

/** The PAYMENT-REQUIRED header to send: Base + Arc when the Arc face is served, else Base only. */
export function paymentRequiredHeaderFor(face: UsdcFace | null): string | undefined {
  return face?.arc?.paymentRequiredHeader ?? face?.paymentRequiredHeader;
}

/** True only when the buyer's v2 payment accepted exactly the served Arc terms. */
export function isArcPayment(face: UsdcFace, paymentSignatureHeader: string): boolean {
  if (!face.arc) return false;
  const payload = decodePaymentSignature(paymentSignatureHeader);
  const accepted = typeof payload === 'object' && payload !== null
    ? (payload as { accepted?: unknown }).accepted : undefined;
  return sameJson(accepted, face.arc.v2Accept);
}

// forPayment を省略したときは支払い扱い (厳しい側の 5 分) にする。
// 取れない (404・失敗) ときは null (JPYC だけを出す)。pin が合わないときは throw (両方の rail を止める)。
export async function usdcFace(options: { forPayment?: boolean } = {}): Promise<UsdcFace | null> {
  const config = sellerConfig();
  if (!config.expectedUsdcRecipient) return null;
  const maxAgeMs = termsMaxAgeMs(options.forPayment);
  const result = await usdcFaceCache.get(config.resourceId, maxAgeMs, (value) => {
    validateUsdcFace(value, config);
    // Arc の金額・ヘッダーの不一致もキャッシュに入れる前に断る (入れてしまうと、OpenPay が直しても 5 分 / 30 分
    // 両方の rail が止まる)。servedUsdcFace は値を書き換えない。
    servedUsdcFace(value, config);
    return value;
  });
  if (result.kind === 'rejected') throw result.error;
  if (result.kind !== 'ok') return null;
  // キャッシュのヒットでも、待っていた取得の結果でも、要求ごとに pin を確かめ直す (年齢より先に: 偽の値は古くても断る)。
  validateUsdcFace(result.value, config);
  const served = servedUsdcFace(structuredClone(result.value), config);
  if (Date.now() - result.startedAt >= maxAgeMs) return null;
  return served;
}
