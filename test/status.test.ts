// JPYC の settle が進行中 (202) ・不明のときの、OpenPay への決済の状態の問い合わせ (フェーズ C2b)。
// 問い合わせてよい条件 (この要求が予約の token を受け取った)、確定と読む応答 (reservation: 'matched' のときだけ)、
// 待ちと打ち切り、予約・ヘッダー・記録。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/consult/route';
import { selectedAdapter } from '@/lib/adapters';
import type { Adapter } from '@/lib/adapters/types';
import { resetClaims } from '@/lib/claims';
import { resetAcceptsCache } from '@/lib/listing';
import { STATUS_TIMEOUT_MS } from '@/lib/openpay';
import { STATUS_POLL_CUTOFF_MS, STATUS_POLL_DELAYS_MS, STATUS_POLL_WINDOW_MS } from '@/lib/purchase';
import { resetArcProblemLog, resetUsdcFaceCache } from '@/lib/usdcFace';

import {
  OPENPAY, attacker, buyer, jpycPaymentHeader, listing, merchant, resource, resourceId, response, usdcFaceWithArc,
  usdcMerchant, usdcV1PaymentHeader,
  adapterEnv,
} from './fixtures';

vi.mock('@/lib/adapters', () => ({ selectedAdapter: vi.fn() }));

type Endpoint =
  | 'discovery' | 'requirements' | 'facilitator verify' | 'facilitator settle' | 'facilitator status' | 'relay verify'
  | 'relay settle';
const ENDPOINT_BY_URL: Record<string, Endpoint> = {
  [`${OPENPAY}/api/discovery/${resourceId}`]: 'discovery',
  [`${OPENPAY}/api/x402/relay/requirements?resourceId=${resourceId}`]: 'requirements',
  [`${OPENPAY}/api/facilitator/verify`]: 'facilitator verify',
  [`${OPENPAY}/api/facilitator/settle`]: 'facilitator settle',
  [`${OPENPAY}/api/facilitator/status`]: 'facilitator status',
  [`${OPENPAY}/api/x402/relay/verify`]: 'relay verify',
  [`${OPENPAY}/api/x402/relay/settle`]: 'relay settle',
};

const TOKEN = `x402r1_${'cd'.repeat(32)}`;
// The transaction in the 202, and the one a matched status check reports. They differ here only to show which one the
// receipt header takes; OpenPay records the transaction its settle first sent and answers unmatched for a replacement.
const SENT = `0x${'11'.repeat(32)}`;
const SETTLED = `0x${'22'.repeat(32)}`;
const OTHER_PAYER = `0x${'44'.repeat(20)}`;

type Answer = [unknown, number] | ((body: Record<string, unknown>) => Promise<[unknown, number]>);
// Leave a key out of the body by passing OMIT.
const OMIT = Symbol('omit');
const pending202 = (transaction: unknown = SENT): [unknown, number] => [{
  success: false, errorReason: 'pending', ...(transaction === OMIT ? {} : { transaction }), network: 'eip155:137', payer: buyer,
}, 202];
// What OpenPay answers when this token's settle sent the transaction that settled the payment.
const settled = (txHash: unknown = SETTLED): [unknown, number] =>
  [{ ok: true, state: 'settled', ...(txHash === OMIT ? {} : { txHash }), reservation: 'matched' }, 200];
// Settled, but not by this token's settle (or OpenPay could not tell this time).
const SETTLED_UNMATCHED: [unknown, number] = [{ ok: true, state: 'settled', txHash: SETTLED, reservation: 'unmatched' }, 200];
const INDETERMINATE: [unknown, number] = [{ ok: true, state: 'indeterminate', reservation: 'unmatched' }, 200];
const UNUSED: [unknown, number] = [{ ok: true, state: 'unused', reservation: 'unmatched' }, 200];
const NO_RESPONSE: Answer = async () => { throw new TypeError('fetch failed'); };
const DEFAULT_ANSWERS: Record<Endpoint, Answer> = {
  discovery: [listing, 200],
  requirements: [usdcFaceWithArc(), 200],
  'facilitator verify': [{ isValid: true, reservationToken: TOKEN }, 200],
  'facilitator settle': pending202(),
  'facilitator status': INDETERMINATE,
  'relay verify': [{ isValid: true }, 200],
  'relay settle': [null, 500],
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const paid = (headers: Record<string, string>, q = 'hello') => new Request(`${resource}?q=${q}`, { headers });
const jpyc = (n = 1, authorization: Record<string, unknown> = {}) => ({ 'X-PAYMENT': jpycPaymentHeader(n, authorization) });
const receiptOf = (res: Response) =>
  JSON.parse(Buffer.from(res.headers.get('X-PAYMENT-RESPONSE')!, 'base64').toString('utf8'));

describe('status checks after a JPYC settle that is pending or unknown', () => {
  let answers: Partial<Record<Endpoint, Answer>>;
  // Answers used once each, in order, before falling back to answers / DEFAULT_ANSWERS.
  let queued: Partial<Record<Endpoint, Answer[]>>;
  let posts: Array<{ endpoint: Endpoint; body: Record<string, unknown>; at: number }>;
  let adapter: ReturnType<typeof vi.fn<Adapter>>;
  let logs: string[];

  const postsTo = (endpoint: Endpoint) => posts.filter((post) => post.endpoint === endpoint);
  const startsAfterSettle = () => {
    const settleAt = postsTo('facilitator settle')[0].at;
    return postsTo('facilitator status').map((post) => post.at - settleAt);
  };

  /** Runs the request while moving the fake clock; returns the response and the fake time it took. */
  async function run(request: Request): Promise<{ res: Response; took: number }> {
    const startedAt = performance.now();
    let done = false;
    const pending = GET(request).finally(() => { done = true; });
    while (!done) await vi.advanceTimersByTimeAsync(100);
    const res = await pending;
    return { res, took: performance.now() - startedAt };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    resetClaims();
    resetAcceptsCache();
    resetUsdcFaceCache();
    resetArcProblemLog();
    vi.stubEnv('MY_RESOURCE_URL', resource);
    vi.stubEnv('MY_RESOURCE_ID', resourceId);
    vi.stubEnv('EXPECTED_RECIPIENT', merchant);
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', usdcMerchant);
    for (const [name, value] of Object.entries(adapterEnv)) vi.stubEnv(name, value);
    logs = [];
    const record = (...args: unknown[]) => { logs.push(args.join(' ')); };
    vi.spyOn(console, 'error').mockImplementation(record);
    vi.spyOn(console, 'warn').mockImplementation(record);
    vi.spyOn(console, 'log').mockImplementation(record);
    answers = {};
    queued = {};
    posts = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const endpoint = ENDPOINT_BY_URL[String(input)];
      if (!endpoint) throw new Error(`unexpected fetch ${String(input)}`);
      const body = init?.method === 'POST' ? JSON.parse(String(init.body)) : {};
      if (init?.method === 'POST') posts.push({ endpoint, body, at: performance.now() });
      const answer = queued[endpoint]?.shift() ?? answers[endpoint] ?? DEFAULT_ANSWERS[endpoint];
      const [replyBody, status] = typeof answer === 'function' ? await answer(body) : answer;
      return response(replyBody, status);
    }));
    adapter = vi.fn<Adapter>(async ({ q }) => ({ answer: q }));
    vi.mocked(selectedAdapter).mockReset().mockReturnValue(adapter);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe('when it asks', () => {
    it('asks after a 202 that carries a transaction, and delivers the answer once the payment is settled', async () => {
      queued['facilitator status'] = [settled()];

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/json');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ answer: 'hello' });
      // The transaction the status check reports, not the one in the 202; no signed receipt.
      expect(receiptOf(res)).toEqual({ success: true, transaction: SETTLED, network: 'eip155:137', payer: buyer });
      expect(adapter).toHaveBeenCalledTimes(1);
      expect(postsTo('facilitator settle')).toHaveLength(1);
      // The same body as verify, plus the reservation token verify returned (as settle got it).
      const [status] = postsTo('facilitator status');
      expect(status.body).toEqual({ ...postsTo('facilitator verify')[0].body, reservationToken: TOKEN });
      expect(postsTo('facilitator settle')[0].body).toMatchObject({ reservationToken: TOKEN });
      expect(logs).toEqual(['[openpay-x402] settle pending, settled per status check (jpyc)']);
    });

    it.each<[string, Answer, string]>([
      ['HTTP 500', [null, 500], 'HTTP 500'],
      ['no response', NO_RESPONSE, 'no response'],
    ])('asks after a settle with no clear outcome (%s)', async (_, settle) => {
      answers['facilitator settle'] = settle;
      queued['facilitator status'] = [settled()];

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(200);
      expect(receiptOf(res)).toEqual({ success: true, transaction: SETTLED, network: 'eip155:137', payer: buyer });
      expect(logs).toEqual(['[openpay-x402] settle outcome unknown, settled per status check (jpyc)']);
    });

    it.each<[string, unknown]>([
      ['no token', { isValid: true }],
      ['a malformed token', { isValid: true, reservationToken: 42 }],
    ])('does not ask when this request holds no reservation token (%s)', async (_, verify) => {
      answers['facilitator verify'] = [verify, 200];
      answers['facilitator status'] = settled();

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'settlement_pending' });
      expect(postsTo('facilitator status')).toEqual([]);
    });

    it('does not deliver a payment that was settled for another request (no token, OpenPay storage unavailable)', async () => {
      // Another instance verifies a payment that was already settled for another q. OpenPay cannot reserve it
      // (no token), and settle answers 503. The status check would say "settled", but that was not this request.
      answers['facilitator verify'] = [{ isValid: true }, 200];
      answers['facilitator settle'] = [{ success: false, errorReason: 'storage_unavailable' }, 503];
      answers['facilitator status'] = settled();

      const { res } = await run(paid(jpyc(), 'other'));

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'settlement_unknown' });
      expect(postsTo('facilitator status')).toEqual([]);
    });

    it.each<[string, [unknown, number]]>([
      ['a null transaction (the authorization was used elsewhere)', pending202(null)],
      ['no transaction', pending202(OMIT)],
      ['a transaction of the wrong shape', pending202('0x1234')],
      ['no body', [null, 202]],
    ])('asks after a 202 with %s too, and delivers only on matched', async (_, settle) => {
      answers['facilitator settle'] = settle;
      answers['facilitator status'] = SETTLED_UNMATCHED;

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(502);
      expect(postsTo('facilitator status')).toHaveLength(3);
      if (settle[0] === null) expect(res.headers.get('X-PAYMENT-RESPONSE')).toBeNull();
      else expect(receiptOf(res)).toMatchObject({ success: false, errorReason: 'pending' });

      answers['facilitator status'] = settled();
      const second = await run(paid(jpyc(2)));
      expect(second.res.status).toBe(200);
      expect(receiptOf(second.res)).toEqual({ success: true, transaction: SETTLED, network: 'eip155:137', payer: buyer });
    });

    it('never asks for USDC (the relay has no status check)', async () => {
      answers['facilitator status'] = settled();

      const { res } = await run(paid({ 'X-PAYMENT': usdcV1PaymentHeader() }));

      expect(res.status).toBe(500);
      expect(postsTo('relay settle')).toHaveLength(1);
      expect(postsTo('facilitator status')).toEqual([]);
    });

    it.each<[string, [unknown, number], number]>([
      ['settled', [{ success: true, transaction: SENT }, 200], 200],
      ['rejected', [{ success: false, errorReason: 'invalid_signature' }, 200], 402],
    ])('does not ask after a settle that was %s', async (_, settle, status) => {
      answers['facilitator settle'] = settle;

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(status);
      expect(postsTo('facilitator status')).toEqual([]);
    });
  });

  describe('what it reads as settled', () => {
    it('keeps asking while the payment is unused or indeterminate, and delivers on a later settled', async () => {
      queued['facilitator status'] = [UNUSED, INDETERMINATE, settled()];

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(200);
      expect(postsTo('facilitator status')).toHaveLength(3);
    });

    it('keeps the first response when three checks do not confirm the payment', async () => {
      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'settlement_pending' });
      expect(receiptOf(res)).toEqual({
        success: false, errorReason: 'pending', transaction: SENT, network: 'eip155:137', payer: buyer,
      });
      expect(postsTo('facilitator status')).toHaveLength(3);
      expect(logs).toEqual([
        '[openpay-x402] status check did not confirm settlement (jpyc, indeterminate)',
        '[openpay-x402] settle pending, content not delivered (jpyc, HTTP 202)',
      ]);
    });

    const MATCHED = { ok: true, state: 'settled', txHash: SETTLED, reservation: 'matched' };
    it.each<[string, Answer, string]>([
      ['settled but unmatched (another settle sent it, or OpenPay could not tell)', SETTLED_UNMATCHED, 'unmatched'],
      ['settled with no reservation (an OpenPay that ignores the token)',
        [{ ok: true, state: 'settled', txHash: SETTLED }, 200], 'unmatched'],
      ['reservation "Matched" (another spelling)', [{ ...MATCHED, reservation: 'Matched' }, 200], 'unmatched'],
      ['matched but unused', [{ ...MATCHED, state: 'unused' }, 200], 'unused'],
      ['matched but indeterminate', [{ ...MATCHED, state: 'indeterminate' }, 200], 'indeterminate'],
      ['ok as a string', [{ ...MATCHED, ok: 'true' }, 200], 'no answer'],
      ['no ok', [{ state: 'settled', txHash: SETTLED, reservation: 'matched' }, 200], 'no answer'],
      ['ok false', [{ ...MATCHED, ok: false }, 200], 'no answer'],
      ['HTTP 202', [MATCHED, 202], 'no answer'],
      ['HTTP 500', [MATCHED, 500], 'no answer'],
      ['a redirect', [MATCHED, 302], 'no answer'],
      ['a short txHash', settled('0x1234'), 'no answer'],
      ['no txHash', settled(OMIT), 'no answer'],
      ['an unknown state', [{ ...MATCHED, state: 'confirmed' }, 200], 'no answer'],
      ['a body that is not an object', [['settled'], 200], 'no answer'],
      ['no response', NO_RESPONSE, 'no answer'],
    ])('does not read %s as settled, and keeps asking', async (_, status, reason) => {
      answers['facilitator status'] = status;

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(502);
      expect(postsTo('facilitator status')).toHaveLength(3);
      expect(logs[0]).toBe(`[openpay-x402] status check did not confirm settlement (jpyc, ${reason})`);
    });

    it('does not take unmatched as final: asks again and delivers on a later matched', async () => {
      // OpenPay answers unmatched also when its store or RPC fails for a moment.
      queued['facilitator status'] = [SETTLED_UNMATCHED, SETTLED_UNMATCHED, settled()];

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(200);
      expect(postsTo('facilitator status')).toHaveLength(3);
    });

    it('stops after one check at a 429 (the per-IP limit)', async () => {
      answers['facilitator status'] = [{ ok: false, error: 'rate_limited' }, 429];

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(502);
      expect(postsTo('facilitator status')).toHaveLength(1);
      expect(logs[0]).toBe('[openpay-x402] status check did not confirm settlement (jpyc, rate limited)');
    });

    it.each([400, 404, 413])('stops after one check when OpenPay refuses it (HTTP %i)', async (code) => {
      answers['facilitator status'] = [{ ok: false, error: 'signature_invalid' }, code];

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(502);
      expect(postsTo('facilitator status')).toHaveLength(1);
      expect(logs[0]).toBe('[openpay-x402] status check did not confirm settlement (jpyc, refused)');
    });
  });

  describe('timing', () => {
    it('waits 2, 5 and 10 seconds before the checks, and answers right after the last one', async () => {
      const { took } = await run(paid(jpyc()));

      expect(STATUS_POLL_DELAYS_MS).toEqual([2_000, 5_000, 10_000]);
      expect(startsAfterSettle()).toEqual([2_000, 7_000, 17_000]);
      expect(took).toBe(17_000);
    });

    it('starts no check more than 30 seconds after settle ends: checks of 20 seconds leave room for two', async () => {
      answers['facilitator status'] = async () => { await sleep(STATUS_TIMEOUT_MS); return INDETERMINATE; };

      const { took } = await run(paid(jpyc()));

      expect(STATUS_POLL_WINDOW_MS).toBe(30_000);
      expect(startsAfterSettle()).toEqual([2_000, 27_000]);
      expect(took).toBe(47_000);
    });

    it('may start a check exactly 30 seconds after settle ends, and then ends 20 seconds later', async () => {
      const durations = [6_000, 7_000, 20_000];
      answers['facilitator status'] = async () => { await sleep(durations.shift()!); return INDETERMINATE; };

      const { took } = await run(paid(jpyc()));

      expect(startsAfterSettle()).toEqual([2_000, 13_000, 30_000]);
      expect(took).toBe(50_000);
    });

    it('starts no check more than 270 seconds after the request arrived', async () => {
      // A settle that ends 245 s in: the first check starts at 247 s and takes 20 s; the next would start at 272 s.
      // (The steps before settle take no time here, so the settle is sent when the request arrives.)
      answers['facilitator settle'] = async () => { await sleep(245_000); return pending202(); };
      answers['facilitator status'] = async () => { await sleep(STATUS_TIMEOUT_MS); return INDETERMINATE; };

      const { took } = await run(paid(jpyc()));

      expect(STATUS_POLL_CUTOFF_MS).toBe(270_000);
      expect(startsAfterSettle()).toEqual([247_000]);
      expect(took).toBe(267_000);
    });

    it('counts the 270 seconds from when the request arrived, not from when settle started', async () => {
      // The upstream call takes 100 s and settle 145 s, so settle ends 245 s in. Counted from the request, the next check
      // (272 s) is too late; counted from settle's start (100 s), it would still be allowed (within 30 s of settle's end).
      adapter.mockImplementationOnce(async ({ q }) => { await sleep(100_000); return { answer: q }; });
      answers['facilitator settle'] = async () => { await sleep(145_000); return pending202(); };
      answers['facilitator status'] = async () => { await sleep(STATUS_TIMEOUT_MS); return INDETERMINATE; };

      const { took } = await run(paid(jpyc()));

      expect(startsAfterSettle()).toEqual([147_000]);
      expect(took).toBe(267_000);
    });

    it('sends no check at all when settle ends too late, and says so in the log', async () => {
      answers['facilitator settle'] = async () => { await sleep(269_000); return pending202(); };

      const { res, took } = await run(paid(jpyc()));

      expect(res.status).toBe(502);
      expect(postsTo('facilitator status')).toEqual([]);
      expect(took).toBe(269_000);
      expect(logs[0]).toBe('[openpay-x402] status check did not confirm settlement (jpyc, not sent)');
    });

    describe('the 20-second limit on each check', () => {
      // AbortSignal.timeout is native, so the fake clock does not move it. Here it fires on the fake clock instead.
      let limits: Array<{ ms: number; signal: AbortSignal }>;
      const aborted = (signal: AbortSignal) => new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('The operation timed out', 'TimeoutError')));
      });

      beforeEach(() => {
        limits = [];
        vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
          const controller = new AbortController();
          setTimeout(() => controller.abort(), ms);
          limits.push({ ms, signal: controller.signal });
          return controller.signal;
        });
      });

      it.each<[string, (signal: AbortSignal) => Promise<Response>]>([
        ['no response', (signal) => aborted(signal)],
        ['headers but no body', async (signal) =>
          ({ status: 200, ok: true, json: () => aborted(signal) }) as unknown as Response],
      ])('gives up on a check at 20 seconds (%s) and goes on', async (_, stall) => {
        const fetchMock = vi.mocked(fetch);
        const normal = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (input, init) => {
          if (ENDPOINT_BY_URL[String(input)] !== 'facilitator status') return normal(input, init);
          posts.push({ endpoint: 'facilitator status', body: JSON.parse(String(init!.body)), at: performance.now() });
          return stall(init!.signal!);
        });

        const { res, took } = await run(paid(jpyc()));

        expect(res.status).toBe(502);
        expect(startsAfterSettle()).toEqual([2_000, 27_000]);
        expect(took).toBe(47_000);
        const statusLimits = limits.slice(-2);
        expect(statusLimits.map((limit) => limit.ms)).toEqual([STATUS_TIMEOUT_MS, STATUS_TIMEOUT_MS]);
        expect(STATUS_TIMEOUT_MS).toBe(20_000);
        expect(logs[0]).toBe('[openpay-x402] status check did not confirm settlement (jpyc, no answer)');
      });
    });

    it('leaves no timer behind', async () => {
      queued['facilitator status'] = [UNUSED, settled()];
      await run(paid(jpyc()));
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('the payment claim and other requests', () => {
    it('keeps the payment claimed while checking and afterwards (the same payment again is 409)', async () => {
      answers['facilitator status'] = async () => { await sleep(STATUS_TIMEOUT_MS); return INDETERMINATE; };
      let done = false;
      const first = GET(paid(jpyc())).finally(() => { done = true; });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(postsTo('facilitator status')).toHaveLength(1);

      expect((await GET(paid(jpyc()))).status).toBe(409);

      while (!done) await vi.advanceTimersByTimeAsync(1_000);
      expect((await first).status).toBe(502);
      expect((await GET(paid(jpyc()))).status).toBe(409);
      expect(adapter).toHaveBeenCalledTimes(1);
    });

    it('keeps the payment claimed after delivering on matched (the same payment again is 409, the upstream ran once)', async () => {
      queued['facilitator status'] = [settled()];
      expect((await run(paid(jpyc()))).res.status).toBe(200);

      expect((await run(paid(jpyc()))).res.status).toBe(409);
      expect(adapter).toHaveBeenCalledTimes(1);
      expect(postsTo('facilitator settle')).toHaveLength(1);
    });

    it('keeps two payments checked at the same time apart (each sends its own token)', async () => {
      const second = `0x${'33'.repeat(32)}`;
      const tokenOf = (from: string) => (from === buyer ? TOKEN : `x402r1_${'ef'.repeat(32)}`);
      const fromOf = (body: Record<string, unknown>) =>
        (body.paymentPayload as { payload: { authorization: { from: string } } }).payload.authorization.from;
      answers['facilitator verify'] = async (body) => [{ isValid: true, reservationToken: tokenOf(fromOf(body)) }, 200];
      answers['facilitator status'] = async (body) => {
        const from = fromOf(body);
        await sleep(from === buyer ? 3_000 : 1_000);
        // OpenPay answers matched only for the token of this payment's own settle.
        if (body.reservationToken !== tokenOf(from)) return SETTLED_UNMATCHED;
        return settled(from === buyer ? SETTLED : second);
      };

      const [one, two] = await Promise.all([
        run(paid(jpyc(1), 'one')),
        run(paid(jpyc(2, { from: OTHER_PAYER }), 'two')),
      ]);

      expect(await one.res.json()).toEqual({ answer: 'one' });
      expect(receiptOf(one.res)).toEqual({ success: true, transaction: SETTLED, network: 'eip155:137', payer: buyer });
      expect(await two.res.json()).toEqual({ answer: 'two' });
      expect(receiptOf(two.res)).toEqual({ success: true, transaction: second, network: 'eip155:137', payer: OTHER_PAYER });
    });

    it('sends no check and keeps the first response when the seller pin no longer matches', async () => {
      answers['facilitator settle'] = async () => {
        vi.stubEnv('EXPECTED_RECIPIENT', attacker);
        return pending202();
      };

      const { res } = await run(paid(jpyc()));

      expect(res.status).toBe(502);
      expect(receiptOf(res)).toMatchObject({ transaction: SENT });
      expect(postsTo('facilitator status')).toEqual([]);
      expect(logs.slice(0, 2)).toEqual([
        '[openpay-x402] JPYC recipient mismatch',
        '[openpay-x402] status check did not confirm settlement (jpyc, not sent)',
      ]);

      vi.stubEnv('EXPECTED_RECIPIENT', merchant);
      answers['facilitator settle'] = pending202();
      expect((await run(paid(jpyc()))).res.status).toBe(409);
    });

    it('logs no transaction, token, question or payment', async () => {
      queued['facilitator status'] = [UNUSED, settled()];
      const header = jpyc()['X-PAYMENT'];

      await run(paid(jpyc(), 'secret-question'));
      answers['facilitator status'] = INDETERMINATE;
      await run(paid(jpyc(2), 'secret-question'));

      expect(logs.length).toBeGreaterThan(0);
      for (const line of logs) {
        for (const secret of [SENT, SETTLED, TOKEN, 'secret-question', header, buyer]) {
          expect(line).not.toContain(secret);
        }
      }
    });
  });
});
