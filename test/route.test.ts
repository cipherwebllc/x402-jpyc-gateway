import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Adapter } from '@/lib/adapters/types';
import { selectedAdapter } from '@/lib/adapters';
import { resetClaims } from '@/lib/claims';
import { resetAcceptsCache } from '@/lib/listing';
import { resetArcProblemLog, resetUsdcFaceCache } from '@/lib/usdcFace';

vi.mock('@/lib/adapters', () => ({
  selectedAdapter: vi.fn(),
}));

import { GET } from '@/app/api/consult/route';

import {
  OPENPAY, resource, resourceId, merchant, usdcMerchant, attacker,
  catalogAccept, listing, paymentPayload, paymentHeader,
  paymentRequiredHeader, usdcAccept, usdcFace, v2Accept, response,
  arcV2Accept, arcHeaderFor, arcPaymentRequiredHeader, usdcFaceWithArc, paymentSignatureFor,
  jpycPayment, jpycPaymentHeader, usdcAuthorization, usdcV1PaymentHeader,
  adapterEnv,
} from './fixtures';

function url(path = '?q=hello'): string {
  return `https://untrusted-request-host.example/api/consult${path}`;
}

function request(path = '?q=hello', payment = paymentHeader): Request {
  return new Request(url(path), { headers: { 'X-PAYMENT': payment } });
}

type FacilitatorState = {
  usdc?: boolean;
  discovery?: unknown;
  discoveryStatus?: number;
  verify?: unknown;
  settle?: unknown;
  requirements?: unknown;
  requirementsStatus?: number;
  requirementsThrows?: boolean;
  relayVerify?: unknown;
  relaySettle?: unknown;
  relayVerifyStatus?: number;
  relaySettleStatus?: number;
  relayVerifyThrows?: boolean;
  relaySettleThrows?: boolean;
  /** Emulate the relay's rail rule: a pin of one rail with a payment on another gets 409. */
  enforceRailPins?: boolean;
};

function railConflict(init?: RequestInit): boolean {
  const body = JSON.parse(String(init?.body)) as {
    paymentRequirements?: Record<string, unknown>;
    paymentSignatureHeader?: string;
  };
  if (!body.paymentRequirements || !body.paymentSignatureHeader) return false;
  const accepted = (JSON.parse(Buffer.from(body.paymentSignatureHeader, 'base64').toString('utf8')) as {
    accepted?: { network?: string };
  }).accepted;
  const pinIsArc = !('maxAmountRequired' in body.paymentRequirements);
  const paidOnArc = accepted?.network === 'eip155:5042';
  return pinIsArc !== paidOnArc;
}

function fetchFor(state: FacilitatorState = {}, events?: string[]) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = String(input);
    if (target === `${OPENPAY}/api/discovery/${resourceId}`) {
      return response(
        state.discovery ?? listing,
        state.discoveryStatus,
      );
    }
    if (target === `${OPENPAY}/api/x402/relay/requirements?resourceId=${resourceId}`) {
      if (state.requirementsThrows) throw new Error('requirements unavailable');
      return response(state.requirements ?? usdcFace, state.requirementsStatus ?? (state.usdc ? 200 : 404));
    }
    if (target === `${OPENPAY}/api/x402/relay/verify`) {
      events?.push('relay verify');
      if (state.enforceRailPins && railConflict(init)) return response({ error: 'requirements_mismatch' }, 409);
      if (state.relayVerifyThrows) throw new Error('relay verify unavailable');
      return response(state.relayVerify ?? { isValid: true }, state.relayVerifyStatus);
    }
    if (target === `${OPENPAY}/api/x402/relay/settle`) {
      events?.push('relay settle');
      if (state.enforceRailPins && railConflict(init)) return response({ error: 'requirements_mismatch' }, 409);
      if (state.relaySettleThrows) throw new Error('relay settle unavailable');
      return response(
        state.relaySettle ?? { success: true, transaction: '0xusdcsettled', network: 'base' },
        state.relaySettleStatus,
      );
    }
    if (target === `${OPENPAY}/api/facilitator/verify`) {
      return response(state.verify ?? { isValid: true });
    }
    if (target === `${OPENPAY}/api/facilitator/settle`) {
      return response(state.settle ?? { success: true, transaction: '0xsettled' });
    }
    throw new Error(`unexpected fetch ${target} ${JSON.stringify(init)}`);
  });
}

function callsTo(fetchMock: ReturnType<typeof vi.fn>, endpoint: 'verify' | 'settle') {
  return fetchMock.mock.calls.filter(([input]) =>
    String(input).endsWith(`/api/facilitator/${endpoint}`),
  );
}

function relayCallsTo(
  fetchMock: ReturnType<typeof vi.fn>,
  endpoint: 'requirements' | 'verify' | 'settle',
) {
  return fetchMock.mock.calls.filter(([input]) =>
    String(input).includes(`/api/x402/relay/${endpoint}`),
  );
}

function expectNoStore(res: Response): void {
  expect(res.headers.get('cache-control')).toBe('no-store');
}

describe('GET /api/consult', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let adapter: ReturnType<typeof vi.fn<Adapter>>;

  beforeEach(() => {
    resetClaims();
    resetAcceptsCache();
    resetUsdcFaceCache();
    resetArcProblemLog();
    vi.stubEnv('MY_RESOURCE_URL', resource);
    vi.stubEnv('MY_RESOURCE_ID', resourceId);
    vi.stubEnv('EXPECTED_RECIPIENT', merchant);
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', usdcMerchant);
    for (const [name, value] of Object.entries(adapterEnv)) vi.stubEnv(name, value);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock = fetchFor();
    vi.stubGlobal('fetch', fetchMock);
    adapter = vi.fn<Adapter>();
    adapter.mockResolvedValue({ answer: 'answer' });
    vi.mocked(selectedAdapter).mockReturnValue(adapter);
  });

  afterEach(() => {
    resetAcceptsCache();
    resetUsdcFaceCache();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it.each(['?q=hello', ''])('returns a resource-rewritten 402 without payment (%s)', async (path) => {
    const res = await GET(new Request(url(path)));
    const body = (await res.json()) as {
      x402Version: number;
      accepts: Array<typeof catalogAccept>;
      error: string;
    };

    expect(res.status).toBe(402);
    expectNoStore(res);
    expect(body.x402Version).toBe(1);
    expect(body.error).toBe('payment_required');
    expect(body.accepts).toEqual([
      {
        ...catalogAccept,
        resource: `https://gateway.example.com/api/consult${path}`,
      },
    ]);
    expect(body.accepts[0].maxAmountRequired).toBe(catalogAccept.maxAmountRequired);
    expect(body.accepts[0].payTo).toBe(catalogAccept.payTo);
    expect(adapter).not.toHaveBeenCalled();
  });

  it.each(['not valid base64', Buffer.from('not json').toString('base64')])(
    'rejects a malformed payment payload',
    async (header) => {
      const res = await GET(request('?q=hello', header));

      expect(res.status).toBe(402);
      expectNoStore(res);
      expect(await res.json()).toMatchObject({ error: 'invalid_payment_payload' });
      expect(callsTo(fetchMock, 'verify')).toHaveLength(0);
      expect(callsTo(fetchMock, 'settle')).toHaveLength(0);
      expect(adapter).not.toHaveBeenCalled();
    },
  );

  it.each(['', '?q='])('returns 400 for a missing or empty q before payment processing', async (path) => {
    const res = await GET(request(path));

    expect(res.status).toBe(400);
    expectNoStore(res);
    expect(await res.json()).toEqual({ error: 'q_required' });
    expect(callsTo(fetchMock, 'verify')).toHaveLength(0);
    expect(callsTo(fetchMock, 'settle')).toHaveLength(0);
    expect(adapter).not.toHaveBeenCalled();
  });

  it('does not invoke the adapter or settle when verification fails', async () => {
    fetchMock = fetchFor({ verify: { isValid: false, invalidReason: 'authorization_invalid' } });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(request());

    expect(res.status).toBe(402);
    expectNoStore(res);
    expect(await res.json()).toMatchObject({ error: 'authorization_invalid' });
    expect(callsTo(fetchMock, 'verify')).toHaveLength(1);
    expect(callsTo(fetchMock, 'settle')).toHaveLength(0);
    expect(adapter).not.toHaveBeenCalled();
  });

  it('does not settle when the adapter throws', async () => {
    adapter.mockRejectedValue(new Error('upstream unavailable'));

    const res = await GET(request());

    expect(res.status).toBe(502);
    expectNoStore(res);
    expect(await res.json()).toEqual({ error: 'upstream_error' });
    expect(callsTo(fetchMock, 'verify')).toHaveLength(1);
    expect(callsTo(fetchMock, 'settle')).toHaveLength(0);
  });

  it('does not settle when the adapter return value cannot be serialized', async () => {
    adapter.mockResolvedValue({ answer: BigInt(1) });

    const res = await GET(request());

    expect(res.status).toBe(502);
    expectNoStore(res);
    expect(await res.json()).toEqual({ error: 'upstream_error' });
    expect(callsTo(fetchMock, 'verify')).toHaveLength(1);
    expect(callsTo(fetchMock, 'settle')).toHaveLength(0);
  });

  it('does not return the answer when settlement fails', async () => {
    fetchMock = fetchFor({ settle: { success: false, errorReason: 'settlement_declined' } });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(request());
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(402);
    expectNoStore(res);
    expect(body.error).toBe('settlement_declined');
    expect(body.answer).toBeUndefined();
    expect(callsTo(fetchMock, 'settle')).toHaveLength(1);
  });

  it('settles after a serializable answer and returns its payment response', async () => {
    const settlement = { success: true, transaction: '0xsettled' };
    fetchMock = fetchFor({ settle: settlement });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(request());

    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(await res.json()).toEqual({ answer: 'answer' });
    expect(JSON.parse(Buffer.from(res.headers.get('X-PAYMENT-RESPONSE')!, 'base64').toString('utf8'))).toEqual(
      settlement,
    );
  });

  it('returns 500 accepts_unavailable when the pinned listing is not found (404)', async () => {
    fetchMock = fetchFor({ discoveryStatus: 404 });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(request());

    expect(res.status).toBe(500);
    expectNoStore(res);
    expect(await res.json()).toEqual({ error: 'accepts_unavailable' });
    expect(callsTo(fetchMock, 'verify')).toHaveLength(0);
    expect(callsTo(fetchMock, 'settle')).toHaveLength(0);
    expect(adapter).not.toHaveBeenCalled();
  });

  it('sends the exact OpenPay facilitator body with accepts[0]', async () => {
    const res = await GET(request('?q=hello%20world'));
    const rewrittenRequirements = {
      ...catalogAccept,
      resource: 'https://gateway.example.com/api/consult?q=hello%20world',
    };

    expect(res.status).toBe(200);
    for (const endpoint of ['verify', 'settle'] as const) {
      const call = callsTo(fetchMock, endpoint)[0];
      const init = call[1] as RequestInit;
      expect(JSON.parse(String(init.body))).toEqual({
        x402Version: 1,
        paymentPayload,
        paymentRequirements: rewrittenRequirements,
      });
    }
  });

  it('returns a no-store 500 when discovery is non-successful', async () => {
    fetchMock = fetchFor({ discoveryStatus: 503 });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(request());

    expect(res.status).toBe(500);
    expectNoStore(res);
    expect(await res.json()).toEqual({ error: 'accepts_unavailable' });
  });

  it('returns JPYC then verbatim USDC accepts with PAYMENT-REQUIRED when unpaid', async () => {
    fetchMock = fetchFor({ usdc: true });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(new Request(url()));
    const body = (await res.json()) as { accepts: unknown[]; error: string };

    expect(res.status).toBe(402);
    expectNoStore(res);
    expect(res.headers.get('PAYMENT-REQUIRED')).toBe(paymentRequiredHeader);
    expect(body.error).toBe('payment_required');
    expect(body.accepts).toEqual([
      { ...catalogAccept, resource: 'https://gateway.example.com/api/consult?q=hello' },
      usdcAccept,
    ]);
  });

  it('refuses missing MY_RESOURCE_ID before discovery or relay calls', async () => {
    vi.stubEnv('MY_RESOURCE_ID', undefined);
    const res = await GET(new Request(url()));
    const body = (await res.json()) as { accepts: unknown[] };

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'accepts_unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/api/x402/relay/'))).toBe(
      false,
    );
  });

  it.each([
    ['a requirements 404', { requirementsStatus: 404 }],
    ['a requirements fetch exception', { requirementsThrows: true }],
  ])('degrades to JPYC-only after %s', async (_label, state) => {
    fetchMock = fetchFor({ usdc: true, ...state });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(new Request(url()));
    const body = (await res.json()) as { accepts: unknown[] };

    expect(res.status).toBe(402);
    expect(body.accepts).toEqual([
      { ...catalogAccept, resource: 'https://gateway.example.com/api/consult?q=hello' },
    ]);
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(1);
    expect(relayCallsTo(fetchMock, 'verify')).toHaveLength(0);
  });

  it('uses the USDC v2 relay in verify-adapter-settle order', async () => {
    const events: string[] = [];
    const settlement = { success: true, transaction: '0xusdcsettled', network: 'base' };
    fetchMock = fetchFor({ usdc: true, relaySettle: settlement }, events);
    vi.stubGlobal('fetch', fetchMock);
    adapter.mockImplementation(async () => {
      events.push('adapter');
      return { answer: 'answer' };
    });
    const signature = paymentSignatureFor(v2Accept);

    const res = await GET(
      new Request(url(), { headers: { 'PAYMENT-SIGNATURE': signature } }),
    );

    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(await res.json()).toEqual({ answer: 'answer' });
    expect(events).toEqual(['relay verify', 'adapter', 'relay settle']);
    expect(callsTo(fetchMock, 'verify')).toHaveLength(0);
    expect(callsTo(fetchMock, 'settle')).toHaveLength(0);
    for (const endpoint of ['verify', 'settle'] as const) {
      const init = relayCallsTo(fetchMock, endpoint)[0][1] as RequestInit;
      expect(init.headers).toEqual({ 'content-type': 'application/json' });
      expect(JSON.parse(String(init.body))).toEqual({
        resourceId,
        paymentRequirements: usdcAccept,
        paymentSignatureHeader: signature,
      });
    }
    expect(
      JSON.parse(Buffer.from(res.headers.get('X-PAYMENT-RESPONSE')!, 'base64').toString('utf8')),
    ).toEqual(settlement);
  });

  it('uses the USDC v1 relay for an X-PAYMENT payload on the Base network', async () => {
    fetchMock = fetchFor({ usdc: true });
    vi.stubGlobal('fetch', fetchMock);
    const rawPaymentHeader = usdcV1PaymentHeader();

    const res = await GET(request('?q=hello', rawPaymentHeader));

    expect(res.status).toBe(200);
    expect(relayCallsTo(fetchMock, 'verify')).toHaveLength(1);
    expect(relayCallsTo(fetchMock, 'settle')).toHaveLength(1);
    expect(callsTo(fetchMock, 'verify')).toHaveLength(0);
    for (const endpoint of ['verify', 'settle'] as const) {
      const init = relayCallsTo(fetchMock, endpoint)[0][1] as RequestInit;
      expect(JSON.parse(String(init.body))).toEqual({
        resourceId,
        paymentRequirements: usdcAccept,
        paymentHeader: rawPaymentHeader,
      });
    }
  });

  it('keeps an eip155:137 X-PAYMENT payload on the JPYC rail', async () => {
    fetchMock = fetchFor({ usdc: true });
    vi.stubGlobal('fetch', fetchMock);
    const polygonPayload = jpycPayment(7);
    const rawPaymentHeader = Buffer.from(JSON.stringify(polygonPayload)).toString('base64');

    const res = await GET(request('?q=hello', rawPaymentHeader));

    expect(res.status).toBe(200);
    expect(callsTo(fetchMock, 'verify')).toHaveLength(1);
    expect(callsTo(fetchMock, 'settle')).toHaveLength(1);
    expect(relayCallsTo(fetchMock, 'verify')).toHaveLength(0);
    const verifyInit = callsTo(fetchMock, 'verify')[0][1] as RequestInit;
    expect(JSON.parse(String(verifyInit.body))).toMatchObject({ paymentPayload: polygonPayload });
  });

  it.each([
    [{ isValid: false, invalidReason: 'usdc_authorization_invalid' }, 'usdc_authorization_invalid'],
    [{ isValid: false }, 'payment_invalid'],
  ])('does not call the adapter when USDC verification fails', async (relayVerify, error) => {
    fetchMock = fetchFor({ usdc: true, relayVerify });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(
      new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } }),
    );

    expect(res.status).toBe(402);
    expectNoStore(res);
    expect(await res.json()).toMatchObject({ error });
    expect(res.headers.get('PAYMENT-REQUIRED')).toBe(paymentRequiredHeader);
    expect(adapter).not.toHaveBeenCalled();
    expect(relayCallsTo(fetchMock, 'settle')).toHaveLength(0);
  });

  it('does not settle USDC when the adapter throws', async () => {
    fetchMock = fetchFor({ usdc: true });
    vi.stubGlobal('fetch', fetchMock);
    adapter.mockRejectedValue(new Error('upstream unavailable'));

    const res = await GET(
      new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } }),
    );

    expect(res.status).toBe(502);
    expectNoStore(res);
    expect(await res.json()).toEqual({ error: 'upstream_error' });
    expect(relayCallsTo(fetchMock, 'verify')).toHaveLength(1);
    expect(relayCallsTo(fetchMock, 'settle')).toHaveLength(0);
  });

  it('does not return the answer when USDC settlement fails', async () => {
    fetchMock = fetchFor({
      usdc: true,
      relaySettle: { success: false, errorReason: 'usdc_settlement_declined' },
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(
      new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } }),
    );
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(402);
    expectNoStore(res);
    expect(body.error).toBe('usdc_settlement_declined');
    expect(body.answer).toBeUndefined();
    expect(res.headers.get('PAYMENT-REQUIRED')).toBe(paymentRequiredHeader);
    expect(relayCallsTo(fetchMock, 'settle')).toHaveLength(1);
  });

  it.each([
    // verify に応答がなければ、何も動かさずに 503 (請求していない)。
    ['verify', { relayVerifyThrows: true }, 503, 'payment_service_unavailable', 0],
    // settle に応答がなければ、決済されたかどうかが分からない。「失敗」とも「払い直して」とも言わない。
    ['settle', { relaySettleThrows: true }, 500, 'settlement_unknown', 1],
  ] as const)(
    'answers a USDC relay %s with no response without a 402',
    async (_endpoint, state, status, error, adapterCalls) => {
      fetchMock = fetchFor({ usdc: true, ...state });
      vi.stubGlobal('fetch', fetchMock);

      const res = await GET(
        new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } }),
      );

      expect(res.status).toBe(status);
      expectNoStore(res);
      expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
      expect(await res.json()).toEqual({ error });
      expect(adapter).toHaveBeenCalledTimes(adapterCalls);
    },
  );

  it('caches a valid USDC face across unpaid requests', async () => {
    fetchMock = fetchFor({ usdc: true });
    vi.stubGlobal('fetch', fetchMock);

    await GET(new Request(url()));
    await GET(new Request(url('?q=again')));

    expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(1);
  });

  it('holds a missing (404) USDC face for 5 seconds, then reads it again', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10_000);
    fetchMock = fetchFor({ usdc: true, requirementsStatus: 404 });
    vi.stubGlobal('fetch', fetchMock);

    await GET(new Request(url()));
    await GET(new Request(url('?q=again')));
    expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(1);
    clock.mockReturnValue(15_000);
    await GET(new Request(url('?q=later')));
    expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
  });

  it('selects the pinned listing when a newer attacker listing has the same URL', async () => {
    const attackerListing = {
      ...listing,
      id: 'attacker-listing',
      accepts: [{ ...catalogAccept, extra: { openpay: { ...catalogAccept.extra.openpay, merchant: attacker } } }],
    };
    const normalFetch = fetchFor();
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === `${OPENPAY}/api/discovery`) {
        return response({ items: [attackerListing, listing] });
      }
      return normalFetch(input, init);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(new Request(url()));

    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ accepts: [{ extra: { openpay: { merchant } } }] });
    expect(fetchMock).toHaveBeenCalledWith(
      `${OPENPAY}/api/discovery/${resourceId}`,
      { cache: 'no-store', signal: expect.any(AbortSignal) },
    );
    expect(fetchMock.mock.calls.some(([input]) => String(input) === `${OPENPAY}/api/discovery`)).toBe(false);
  });

  it.each(['unpaid', 'JPYC', 'USDC'])('refuses a substituted JPYC recipient for %s requests', async (rail) => {
    fetchMock = fetchFor({
      usdc: true,
      discovery: { ...listing, accepts: [{ ...catalogAccept, extra: { openpay: { ...catalogAccept.extra.openpay, merchant: attacker } } }] },
    });
    vi.stubGlobal('fetch', fetchMock);
    const req = rail === 'unpaid' ? new Request(url()) : rail === 'JPYC' ? request()
      : new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } });

    const res = await GET(req);

    expect(res.status).toBe(500);
    expectNoStore(res);
    expect(await res.json()).toEqual({ error: 'accepts_unavailable' });
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(adapter).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('[openpay-x402] JPYC recipient mismatch');
  });

  it.each(['unpaid', 'JPYC', 'USDC'])('refuses a substituted USDC recipient for %s requests without fallback', async (rail) => {
    fetchMock = fetchFor({ usdc: true, requirements: { ...usdcFace, v1Accepts: { ...usdcAccept, payTo: attacker } } });
    vi.stubGlobal('fetch', fetchMock);
    const req = rail === 'unpaid' ? new Request(url()) : rail === 'JPYC' ? request()
      : new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } });

    const res = await GET(req);

    expect(res.status).toBe(500);
    expectNoStore(res);
    expect(await res.json()).toEqual({ error: 'accepts_unavailable' });
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(adapter).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('[openpay-x402] USDC recipient mismatch');
  });

  it.each([
    [404, 'OpenPay listing not found or not public (HTTP 404)'],
    [500, 'OpenPay temporarily unavailable (HTTP 500)'],
    [503, 'OpenPay temporarily unavailable (HTTP 503)'],
  ])('logs a distinct discovery failure for HTTP %s without changing the public wrapper', async (status, message) => {
    fetchMock = fetchFor({ discoveryStatus: status });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(request());

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'accepts_unavailable' });
    expect(console.error).toHaveBeenCalledExactlyOnceWith(`[openpay-x402] ${message}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(adapter).not.toHaveBeenCalled();
  });

  it.each([undefined, ''])('offers and accepts only JPYC with USDC pin %s', async (pin) => {
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', pin);
    fetchMock = fetchFor({ usdc: true });
    vi.stubGlobal('fetch', fetchMock);
    const res = await GET(new Request(url()));
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ accepts: [{ ...catalogAccept, resource: `${resource}?q=hello` }] });
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    const paid = await GET(request());
    expect(paid.status).toBe(200);
    expect(callsTo(fetchMock, 'verify')).toHaveLength(1);
    expect(callsTo(fetchMock, 'settle')).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/api/x402/relay/'))).toBe(false);
  });

  it.each<HeadersInit>([
    { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) },
    { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept), 'X-PAYMENT': paymentHeader },
    ...['base', 'base-sepolia', 'eip155:8453', 'eip155:84532'].map((network) => ({
      'X-PAYMENT': Buffer.from(JSON.stringify({ network, authorization: 'usdc-payment' })).toString('base64'),
    })),
  ])('rejects USDC payment headers when the USDC pin is unset: %j', async (headers) => {
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', undefined);
    fetchMock = fetchFor({ usdc: true });
    vi.stubGlobal('fetch', fetchMock);
    const res = await GET(new Request(url(), { headers }));
    expect(res.status).toBe(402);
    expectNoStore(res);
    expect(await res.json()).toMatchObject({ error: 'payment_invalid', accepts: [expect.objectContaining({ network: 'eip155:137' })] });
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(adapter).not.toHaveBeenCalled();
  });

  it.each(['verify', 'settle'] as const)('re-pins fresh USDC terms after a relay %s conflict and returns 402 without replay', async (endpoint) => {
    const fresh = structuredClone(usdcFace);
    fresh.v1Accepts.maxAmountRequired = '2000000';
    fresh.v2Accept.amount = '2000000';
    fresh.paymentRequiredHeader = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [fresh.v2Accept] })).toString('base64');
    const state: FacilitatorState = { usdc: true, [endpoint === 'verify' ? 'relayVerifyStatus' : 'relaySettleStatus']: 409 };
    const normalFetch = fetchFor(state);
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const result = await normalFetch(input, init);
      if (String(input).endsWith(`/api/x402/relay/${endpoint}`)) state.requirements = fresh;
      return result;
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } }));

    expect(res.status).toBe(402);
    expectNoStore(res);
    expect(await res.json()).toEqual({
      x402Version: 1,
      error: 'requirements_mismatch',
      accepts: [{ ...catalogAccept, resource: `${resource}?q=hello` }, fresh.v1Accepts],
    });
    expect(res.headers.get('PAYMENT-REQUIRED')).toBe(fresh.paymentRequiredHeader);
    expect(relayCallsTo(fetchMock, 'verify')).toHaveLength(1);
    expect(relayCallsTo(fetchMock, 'settle')).toHaveLength(endpoint === 'verify' ? 0 : 1);
    expect(adapter).toHaveBeenCalledTimes(endpoint === 'verify' ? 0 : 1);
    expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
    const challenge = await GET(new Request(url()));
    expect(challenge.status).toBe(402);
    expect(challenge.headers.get('PAYMENT-REQUIRED')).toBe(fresh.paymentRequiredHeader);
    expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
  });

  it.each(['verify', 'settle'] as const)('refuses a poisoned face refreshed after a relay %s conflict', async (endpoint) => {
    const state: FacilitatorState = { usdc: true, [endpoint === 'verify' ? 'relayVerifyStatus' : 'relaySettleStatus']: 409 };
    const normalFetch = fetchFor(state);
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const result = await normalFetch(input, init);
      if (String(input).endsWith(`/api/x402/relay/${endpoint}`)) {
        state.requirements = { ...usdcFace, v1Accepts: { ...usdcAccept, payTo: attacker } };
      }
      return result;
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await GET(new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: endpoint === 'verify' ? 'payment_verification_failed' : 'payment_settlement_failed' });
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(console.error).toHaveBeenCalledWith('[openpay-x402] USDC recipient mismatch');
    expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
    expect(relayCallsTo(fetchMock, 'verify')).toHaveLength(1);
    expect(relayCallsTo(fetchMock, 'settle')).toHaveLength(endpoint === 'verify' ? 0 : 1);
    expect(adapter).toHaveBeenCalledTimes(endpoint === 'verify' ? 0 : 1);
    const challenge = await GET(new Request(url()));
    expect(challenge.status).toBe(500);
    expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(3);
  });

  describe('discovery cache tiers (unpaid 30 minutes / paid 5 minutes)', () => {
    const T0 = 1_000_000;
    const MIN = 60_000;
    const repricedAccept = {
      ...catalogAccept,
      maxAmountRequired: '2010000000000000000',
      extra: { openpay: { ...catalogAccept.extra.openpay, merchantValue: '2000000000000000000' } },
    };
    const repricedListing = { ...listing, accepts: [repricedAccept] };

    function discoveryCalls(mock: ReturnType<typeof vi.fn>) {
      return mock.mock.calls.filter(([input]) => String(input) === `${OPENPAY}/api/discovery/${resourceId}`);
    }

    async function firstAmount(res: Response): Promise<string> {
      return ((await res.json()) as { accepts: { maxAmountRequired: string }[] }).accepts[0].maxAmountRequired;
    }

    it('does not refetch discovery for unpaid requests within 30 minutes and refetches at 30 minutes', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);

      expect((await GET(new Request(url()))).status).toBe(402);
      now.mockReturnValue(T0 + 30 * MIN - 1);
      expect((await GET(new Request(url('?q=again')))).status).toBe(402);
      expect(discoveryCalls(fetchMock)).toHaveLength(1);

      now.mockReturnValue(T0 + 30 * MIN);
      expect((await GET(new Request(url()))).status).toBe(402);
      expect(discoveryCalls(fetchMock)).toHaveLength(2);
    });

    // A different payment for each paid request (the same payment twice would be refused as reserved).
    it.each([
      ['JPYC X-PAYMENT', (n: number) => request('?q=hello', jpycPaymentHeader(n))],
      ['USDC v1 X-PAYMENT', (n: number) => request('?q=hello', usdcV1PaymentHeader(0x1000 + n))],
      ['USDC v2 PAYMENT-SIGNATURE', (n: number) => new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept, 0x2000 + n) } })],
    ] as const)('reuses a listing under 5 minutes old for a %s payment and refetches at 5 minutes', async (_, paid) => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      fetchMock = fetchFor({ usdc: true });
      vi.stubGlobal('fetch', fetchMock);

      await GET(new Request(url()));
      now.mockReturnValue(T0 + 5 * MIN - 1);
      expect((await GET(paid(1))).status).toBe(200);
      expect(discoveryCalls(fetchMock)).toHaveLength(1);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(1);

      now.mockReturnValue(T0 + 5 * MIN);
      expect((await GET(paid(2))).status).toBe(200);
      expect(discoveryCalls(fetchMock)).toHaveLength(2);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
    });

    it('verifies and settles against the fresh listing while unpaid 402s may still show the cached one', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const state: FacilitatorState = {};
      fetchMock = fetchFor(state);
      vi.stubGlobal('fetch', fetchMock);

      expect(await firstAmount(await GET(new Request(url())))).toBe(catalogAccept.maxAmountRequired);
      state.discovery = repricedListing;
      now.mockReturnValue(T0 + 10 * MIN);

      const probe = await GET(new Request(url()));
      expect(probe.status).toBe(402);
      expect(await firstAmount(probe)).toBe(catalogAccept.maxAmountRequired);
      expect(discoveryCalls(fetchMock)).toHaveLength(1);

      const paid = await GET(request());
      expect(paid.status).toBe(200);
      expect(discoveryCalls(fetchMock)).toHaveLength(2);
      expect(callsTo(fetchMock, 'verify')).toHaveLength(1);
      expect(callsTo(fetchMock, 'settle')).toHaveLength(1);
      for (const endpoint of ['verify', 'settle'] as const) {
        const init = callsTo(fetchMock, endpoint)[0][1] as RequestInit;
        const body = JSON.parse(String(init.body)) as { paymentRequirements: { maxAmountRequired: string } };
        expect(body.paymentRequirements.maxAmountRequired).toBe(repricedAccept.maxAmountRequired);
      }

      const afterPayment = await GET(new Request(url()));
      expect(await firstAmount(afterPayment)).toBe(repricedAccept.maxAmountRequired);
      expect(discoveryCalls(fetchMock)).toHaveLength(2);
    });

    it('treats an empty X-PAYMENT as unpaid and an empty PAYMENT-SIGNATURE as paid', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      fetchMock = fetchFor({ usdc: true });
      vi.stubGlobal('fetch', fetchMock);

      await GET(new Request(url()));
      now.mockReturnValue(T0 + 10 * MIN);

      const emptyPayment = await GET(new Request(url(), { headers: { 'X-PAYMENT': '' } }));
      expect(emptyPayment.status).toBe(402);
      expect(discoveryCalls(fetchMock)).toHaveLength(1);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(1);

      await GET(new Request(url(), { headers: { 'PAYMENT-SIGNATURE': '' } }));
      expect(discoveryCalls(fetchMock)).toHaveLength(2);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
    });

    it('does not refetch the USDC face for unpaid requests within 30 minutes and refetches at 30 minutes', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      fetchMock = fetchFor({ usdc: true });
      vi.stubGlobal('fetch', fetchMock);

      await GET(new Request(url()));
      now.mockReturnValue(T0 + 30 * MIN - 1);
      const res = await GET(new Request(url()));
      expect(res.status).toBe(402);
      expect(res.headers.get('PAYMENT-REQUIRED')).toBe(paymentRequiredHeader);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(1);

      now.mockReturnValue(T0 + 30 * MIN);
      await GET(new Request(url()));
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
    });

    function usdcFaceFor(amount: string) {
      const v1Accepts = { ...usdcAccept, maxAmountRequired: amount };
      const v2 = { ...v2Accept, amount };
      const header = Buffer.from(JSON.stringify({
        x402Version: 2, resource: { url: resource }, accepts: [v2],
      })).toString('base64');
      return { resourceId, v1Accepts, v2Accept: v2, paymentRequiredHeader: header };
    }

    it('relays USDC payments with fresh terms while unpaid 402s may still show the cached ones', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const state: FacilitatorState = { usdc: true };
      fetchMock = fetchFor(state);
      vi.stubGlobal('fetch', fetchMock);
      const repriced = usdcFaceFor('2000000');
      const usdcAmount = async (res: Response) =>
        ((await res.json()) as { accepts: { maxAmountRequired: string }[] }).accepts[1].maxAmountRequired;

      await GET(new Request(url()));
      state.requirements = repriced;
      now.mockReturnValue(T0 + 10 * MIN);

      const probe = await GET(new Request(url()));
      expect(await usdcAmount(probe)).toBe(usdcAccept.maxAmountRequired);
      expect(probe.headers.get('PAYMENT-REQUIRED')).toBe(paymentRequiredHeader);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(1);

      const paid = await GET(new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } }));
      expect(paid.status).toBe(200);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
      for (const endpoint of ['verify', 'settle'] as const) {
        const calls = relayCallsTo(fetchMock, endpoint);
        expect(calls).toHaveLength(1);
        const body = JSON.parse(String((calls[0][1] as RequestInit).body)) as {
          paymentRequirements: { maxAmountRequired: string };
        };
        expect(body.paymentRequirements.maxAmountRequired).toBe('2000000');
      }

      const afterPayment = await GET(new Request(url()));
      expect(await usdcAmount(afterPayment)).toBe('2000000');
      expect(afterPayment.headers.get('PAYMENT-REQUIRED')).toBe(repriced.paymentRequiredHeader);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
    });

    it('stops a USDC payment during a relay outage without charging, while unpaid 402s keep the validated face', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const state: FacilitatorState = { usdc: true };
      fetchMock = fetchFor(state);
      vi.stubGlobal('fetch', fetchMock);

      await GET(new Request(url()));
      now.mockReturnValue(T0 + 10 * MIN);
      state.requirementsStatus = 503;

      const paid = await GET(new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } }));
      expect(paid.status).toBe(402);
      expect(paid.headers.get('PAYMENT-REQUIRED')).toBeNull();
      const body = (await paid.json()) as { accepts: unknown[]; error: string };
      expect(body.error).toBe('payment_invalid');
      expect(body.accepts).toHaveLength(1);
      expect(relayCallsTo(fetchMock, 'verify')).toHaveLength(0);
      expect(relayCallsTo(fetchMock, 'settle')).toHaveLength(0);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);

      now.mockReturnValue(T0 + 11 * MIN);
      const probe = await GET(new Request(url()));
      expect(probe.headers.get('PAYMENT-REQUIRED')).toBe(paymentRequiredHeader);
      expect(((await probe.json()) as { accepts: unknown[] }).accepts).toHaveLength(2);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
    });

    it('drops the cached USDC face when the relay reports it gone (404)', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      // The 5-second hold on failed reads runs on the monotonic clock; let it follow this test's clock.
      vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
      const state: FacilitatorState = { usdc: true };
      fetchMock = fetchFor(state);
      vi.stubGlobal('fetch', fetchMock);

      await GET(new Request(url()));
      now.mockReturnValue(T0 + 10 * MIN);
      state.requirementsStatus = 404;
      expect((await GET(new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } }))).status).toBe(402);

      now.mockReturnValue(T0 + 11 * MIN);
      const probe = await GET(new Request(url()));
      expect(probe.headers.get('PAYMENT-REQUIRED')).toBeNull();
      expect(((await probe.json()) as { accepts: unknown[] }).accepts).toHaveLength(1);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(3);
    });

    it('revalidates the USDC recipient pin on every unpaid cache hit', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      fetchMock = fetchFor({ usdc: true });
      vi.stubGlobal('fetch', fetchMock);

      await GET(new Request(url()));
      now.mockReturnValue(T0 + 10 * MIN);
      vi.stubEnv('EXPECTED_USDC_RECIPIENT', attacker);
      const res = await GET(new Request(url()));

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'accepts_unavailable' });
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(1);
    });

    it('fails a paid request closed when the refetch fails and keeps the validated listing for unpaid 402s', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const state: FacilitatorState = {};
      fetchMock = fetchFor(state);
      vi.stubGlobal('fetch', fetchMock);

      await GET(new Request(url()));
      now.mockReturnValue(T0 + 10 * MIN);
      state.discoveryStatus = 503;

      const paid = await GET(request());
      expect(paid.status).toBe(500);
      expect(await paid.json()).toEqual({ error: 'accepts_unavailable' });
      expect(callsTo(fetchMock, 'verify')).toHaveLength(0);
      expect(callsTo(fetchMock, 'settle')).toHaveLength(0);
      expect(adapter).not.toHaveBeenCalled();
      expect(discoveryCalls(fetchMock)).toHaveLength(2);

      now.mockReturnValue(T0 + 20 * MIN);
      expect((await GET(new Request(url()))).status).toBe(402);
      expect(discoveryCalls(fetchMock)).toHaveLength(2);
    });

    it('drops the cached listing when OpenPay reports it gone (404)', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
      const state: FacilitatorState = {};
      fetchMock = fetchFor(state);
      vi.stubGlobal('fetch', fetchMock);

      await GET(new Request(url()));
      now.mockReturnValue(T0 + 10 * MIN);
      state.discoveryStatus = 404;
      expect((await GET(request())).status).toBe(500);

      now.mockReturnValue(T0 + 11 * MIN);
      const probe = await GET(new Request(url()));
      expect(probe.status).toBe(500);
      expect(discoveryCalls(fetchMock)).toHaveLength(3);
    });
  });

  describe('Arc (Circle Gateway) face', () => {
    const arcPayment = () =>
      new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(arcV2Accept) } });

    function relayBody(endpoint: 'verify' | 'settle', i = 0): Record<string, unknown> {
      return JSON.parse(String((relayCallsTo(fetchMock, endpoint)[i][1] as RequestInit).body));
    }

    function useFace(face: unknown, state: FacilitatorState = {}) {
      fetchMock = fetchFor({ usdc: true, requirements: face, ...state });
      vi.stubGlobal('fetch', fetchMock);
    }

    it('serves the Base + Arc header while keeping the v1 body to JPYC and Base USDC', async () => {
      useFace(usdcFaceWithArc());
      const res = await GET(new Request(url()));
      const body = (await res.json()) as { accepts: unknown[] };

      expect(res.status).toBe(402);
      expect(res.headers.get('PAYMENT-REQUIRED')).toBe(arcPaymentRequiredHeader);
      expect(body.accepts).toEqual([
        { ...catalogAccept, resource: 'https://gateway.example.com/api/consult?q=hello' },
        usdcAccept,
      ]);
    });

    it('relays an Arc payment with the Arc pin and answers with both payment response headers', async () => {
      useFace(usdcFaceWithArc());
      const res = await GET(arcPayment());

      expect(res.status).toBe(200);
      for (const endpoint of ['verify', 'settle'] as const) {
        expect(relayBody(endpoint)).toEqual({
          resourceId,
          paymentRequirements: arcV2Accept,
          paymentSignatureHeader: paymentSignatureFor(arcV2Accept),
        });
      }
      expect(res.headers.get('PAYMENT-RESPONSE')).toBe(res.headers.get('X-PAYMENT-RESPONSE'));
      expect(res.headers.get('PAYMENT-RESPONSE')).not.toBeNull();
      expect(callsTo(fetchMock, 'verify')).toHaveLength(0);
    });

    it('recognises the Arc terms regardless of key order', async () => {
      useFace(usdcFaceWithArc());
      const reordered = Object.fromEntries(Object.entries(arcV2Accept).reverse());
      const res = await GET(new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(reordered) } }));
      expect(res.status).toBe(200);
      expect(relayBody('verify').paymentRequirements).toEqual(arcV2Accept);
    });

    it('keeps Base payments on the Base pin while Arc is served, with PAYMENT-RESPONSE for the v2 buyer', async () => {
      useFace(usdcFaceWithArc());
      const res = await GET(new Request(url(), { headers: { 'PAYMENT-SIGNATURE': paymentSignatureFor(v2Accept) } }));
      expect(res.status).toBe(200);
      expect(relayBody('verify').paymentRequirements).toEqual(usdcAccept);
      expect(res.headers.get('PAYMENT-RESPONSE')).not.toBeNull();
      expect(res.headers.get('PAYMENT-RESPONSE')).toBe(res.headers.get('X-PAYMENT-RESPONSE'));
    });

    it('recovers when OpenPay enables Arc after the gateway cached a Base-only face', async () => {
      const state: FacilitatorState = { usdc: true, requirements: usdcFace, enforceRailPins: true };
      fetchMock = fetchFor(state);
      vi.stubGlobal('fetch', fetchMock);
      await GET(new Request(url()));
      state.requirements = usdcFaceWithArc();

      const stale = await GET(arcPayment());
      expect(stale.status).toBe(402);
      expect((await stale.json()) as { error: string }).toMatchObject({ error: 'requirements_mismatch' });
      expect(stale.headers.get('PAYMENT-REQUIRED')).toBe(arcPaymentRequiredHeader);
      expect(relayBody('verify').paymentRequirements).toEqual(usdcAccept);
      expect(adapter).not.toHaveBeenCalled();

      const retried = await GET(arcPayment());
      expect(retried.status).toBe(200);
      expect(relayBody('verify', 1).paymentRequirements).toEqual(arcV2Accept);
    });

    it('recognises an unpadded PAYMENT-SIGNATURE like the relay does', async () => {
      useFace(usdcFaceWithArc(), { enforceRailPins: true });
      let padded = '';
      for (let filler = ''; !padded.endsWith('='); filler += 'x') {
        padded = Buffer.from(JSON.stringify({
          x402Version: 2,
          accepted: arcV2Accept,
          payload: { authorization: usdcAuthorization(0x2001), signature: '0x00', filler },
        })).toString('base64');
      }
      const unpadded = padded.replace(/=+$/, '');
      const res = await GET(new Request(url(), { headers: { 'PAYMENT-SIGNATURE': unpadded } }));
      expect(res.status).toBe(200);
      expect(relayBody('verify').paymentRequirements).toEqual(arcV2Accept);
    });

    it('never runs the adapter for an Arc payment while the Arc face is dropped, and logs the reason once', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      useFace(usdcFaceWithArc({ ...arcV2Accept, extra: { ...arcV2Accept.extra, verifyingContract: attacker } }), {
        enforceRailPins: true,
      });
      for (let i = 0; i < 3; i += 1) {
        const res = await GET(arcPayment());
        expect(res.status).toBe(402);
        expect(res.headers.get('PAYMENT-REQUIRED')).toBe(paymentRequiredHeader);
      }
      expect(adapter).not.toHaveBeenCalled();
      expect(errors.mock.calls.filter(([line]) => String(line).includes('Arc face disabled'))).toHaveLength(1);
    });

    it('rejects a v1 X-PAYMENT that names an Arc network without calling any facilitator', async () => {
      useFace(usdcFaceWithArc());
      const v1 = Buffer.from(JSON.stringify({ network: 'eip155:5042', authorization: 'x' })).toString('base64');
      const res = await GET(request('?q=hello', v1));

      expect(res.status).toBe(402);
      expect((await res.json()) as { error: string }).toMatchObject({ error: 'payment_invalid' });
      expect(res.headers.get('PAYMENT-REQUIRED')).toBe(arcPaymentRequiredHeader);
      expect(relayCallsTo(fetchMock, 'verify')).toHaveLength(0);
      expect(callsTo(fetchMock, 'verify')).toHaveLength(0);
    });

    it('passes the relay reason through and skips the adapter when a signature was already used', async () => {
      useFace(usdcFaceWithArc(), { relayVerify: { isValid: false, invalidReason: 'authorization_already_used' } });
      const res = await GET(arcPayment());

      expect(res.status).toBe(402);
      expect((await res.json()) as { error: string }).toMatchObject({ error: 'authorization_already_used' });
      expect(res.headers.get('PAYMENT-REQUIRED')).toBe(arcPaymentRequiredHeader);
      expect(adapter).not.toHaveBeenCalled();
      expect(relayCallsTo(fetchMock, 'settle')).toHaveLength(0);
    });

    it('re-pins after a relay 409 and answers with the fresh Base + Arc header', async () => {
      useFace(usdcFaceWithArc(), { relayVerifyStatus: 409, relayVerify: { error: 'requirements_mismatch' } });
      const res = await GET(arcPayment());

      expect(res.status).toBe(402);
      expect((await res.json()) as { error: string }).toMatchObject({ error: 'requirements_mismatch' });
      expect(res.headers.get('PAYMENT-REQUIRED')).toBe(arcPaymentRequiredHeader);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(2);
    });

    it.each([
      ['a swapped signing contract', { ...arcV2Accept, extra: { ...arcV2Accept.extra, verifyingContract: attacker } }],
      ['another signing domain name', { ...arcV2Accept, extra: { ...arcV2Accept.extra, name: 'USD Coin' } }],
      ['a too short validity window', { ...arcV2Accept, maxTimeoutSeconds: 300 }],
    ])('drops only the Arc face for %s and keeps selling on Base and JPYC', async (_, arcAccept) => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      useFace(usdcFaceWithArc(arcAccept));

      const probe = await GET(new Request(url()));
      expect(probe.status).toBe(402);
      expect(probe.headers.get('PAYMENT-REQUIRED')).toBe(paymentRequiredHeader);

      const paid = await GET(request());
      expect(paid.status).toBe(200);
      expect(errors.mock.calls.some(([line]) => String(line).includes('Arc face disabled'))).toBe(true);
    });

    it('drops only the Arc face when the Arc header metadata differs from the Base header', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      useFace(usdcFaceWithArc(arcV2Accept, arcHeaderFor([v2Accept, arcV2Accept], { resource: { url: 'https://other.example' } })));
      const probe = await GET(new Request(url()));
      expect(probe.headers.get('PAYMENT-REQUIRED')).toBe(paymentRequiredHeader);
    });

    it.each([
      ['an Arc recipient that is not the seller pin', { ...arcV2Accept, payTo: attacker }],
      ['a different Arc price', { ...arcV2Accept, amount: '2000000' }],
      ['another Arc asset', { ...arcV2Accept, asset: usdcAccept.asset }],
      ['a Base network on the Arc face', { ...arcV2Accept, network: 'eip155:8453' }],
    ])('stops both rails for %s', async (_, arcAccept) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      useFace(usdcFaceWithArc(arcAccept));
      const res = await GET(new Request(url()));
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'accepts_unavailable' });
    });

    it.each([
      ['lists only Arc', () => arcHeaderFor([arcV2Accept])],
      ['lists Arc before Base', () => arcHeaderFor([arcV2Accept, v2Accept])],
      ['lists different Arc terms', () => arcHeaderFor([v2Accept, { ...arcV2Accept, payTo: attacker }])],
    ])('stops both rails when the Arc header %s', async (_, header) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      useFace(usdcFaceWithArc(arcV2Accept, header()));
      expect((await GET(new Request(url()))).status).toBe(500);
    });

    it('keeps the Arc face in the two-tier cache like the rest of the USDC face', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      useFace(usdcFaceWithArc());
      await GET(new Request(url()));
      now.mockReturnValue(1_000_000 + 29 * 60_000);
      const probe = await GET(new Request(url()));
      expect(probe.headers.get('PAYMENT-REQUIRED')).toBe(arcPaymentRequiredHeader);
      expect(relayCallsTo(fetchMock, 'requirements')).toHaveLength(1);
    });
  });
});
