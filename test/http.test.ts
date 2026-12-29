import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/consult/route';
import { upstreamFailureReason } from '@/lib/adapters/failure';
import { httpAdapter } from '@/lib/adapters/http';
import { resetClaims } from '@/lib/claims';
import { resetAcceptsCache } from '@/lib/listing';

import { jpycPaymentHeader, listing, merchant, OPENPAY, resource, resourceId, response } from './fixtures';

/** The error a call rejects with; null if it resolves, so returning an error is not taken for throwing it. */
const rejection = (call: Promise<unknown>) => call.then(() => null, (e: unknown) => e);

describe('httpAdapter', () => {
  beforeEach(() => {
    vi.stubEnv('UPSTREAM_URL', 'https://upstream.example/consult?source=gateway');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('encodes q, disables caching, and relays JSON', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ answer: 'ok' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(httpAdapter({ q: 'a question & answer' })).resolves.toEqual({ answer: 'ok' });

    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'https://upstream.example/consult?source=gateway&q=a+question+%26+answer',
    );
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.cache).toBe('no-store');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('throws for a non-successful upstream response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('bad gateway', { status: 502 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(httpAdapter({ q: 'hello' })).rejects.toThrow('upstream responded 502');
  });

  it.each<[string, () => Promise<Response>, string]>([
    ['a status that is not 2xx', async () => new Response('SECRET', { status: 503 }), 'http_503'],
    ['a body that is not JSON', async () => new Response('SECRET', { status: 200 }), 'invalid_json'],
    ['a connection that fails', async () => { throw new TypeError('SECRET'); }, 'network'],
    ['a connection that breaks in the body', async () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('SECRET')); },
    })), 'network'],
  ])('names the failure without the upstream\'s text: %s', async (_, reply, reason) => {
    vi.stubGlobal('fetch', vi.fn(reply));

    const failure = await rejection(httpAdapter({ q: 'hello' }));
    expect(failure).toBeInstanceOf(Error);
    expect(upstreamFailureReason(failure)).toBe(reason);
    expect(String((failure as Error).stack) + String((failure as Error).cause)).not.toContain('SECRET');
  });

  it.each<[string, (aborted: Promise<never>) => Promise<Response>]>([
    ['the response does not arrive', (aborted) => aborted],
    ['the body does not arrive', async (aborted) => new Response(new ReadableStream({ pull: () => aborted }))],
    ['the connection fails after the deadline', (aborted) => aborted.catch(() => { throw new TypeError('reset'); })],
  ])('says timeout at 30 s when %s', async (_, reply) => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    // Only the signal the adapter hands to fetch ends the wait.
    vi.stubGlobal('fetch', vi.fn((_url: unknown, init?: RequestInit) => reply(new Promise<never>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    }))));

    const failure = rejection(httpAdapter({ q: 'hello' }));
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    deadline.abort(new DOMException('timed out', 'TimeoutError'));

    expect(upstreamFailureReason(await failure)).toBe('timeout');
    expect(timeout.mock.calls).toEqual([[30_000]]);
  });
});

// The adapter and the route together: a failed upstream must not be sold as an answer.
describe('a purchase with ADAPTER=http whose upstream fails', () => {
  const UPSTREAM = 'GET https://upstream.example/consult?q=hello';
  const VERIFY = `POST ${OPENPAY}/api/facilitator/verify`;
  const SETTLE = `POST ${OPENPAY}/api/facilitator/settle`;
  let upstream: () => Promise<Response>;
  let calls: string[];

  beforeEach(() => {
    resetClaims();
    resetAcceptsCache();
    vi.stubEnv('ADAPTER', 'http');
    vi.stubEnv('UPSTREAM_URL', 'https://upstream.example/consult');
    vi.stubEnv('MY_RESOURCE_URL', resource);
    vi.stubEnv('MY_RESOURCE_ID', resourceId);
    vi.stubEnv('EXPECTED_RECIPIENT', merchant);
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = `${init?.method ?? 'GET'} ${String(input)}`;
      if (call === `GET ${OPENPAY}/api/discovery/${resourceId}`) return response(listing);
      calls.push(call);
      if (call === UPSTREAM) return upstream();
      if (call === VERIFY) return response({ isValid: true, reservationToken: `x402r1_${'cd'.repeat(32)}` });
      if (call === SETTLE) return response({ success: true, transaction: '0xjpyc' });
      throw new Error(`unexpected fetch ${call}`);
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each<[string, () => Promise<Response>, string]>([
    ['a 503', async () => new Response('SECRET', { status: 503 }), 'http_503'],
    ['a body that is not JSON', async () => new Response('SECRET'), 'invalid_json'],
    ['a failed connection', async () => { throw new TypeError('SECRET'); }, 'network'],
  ])('%s: 502, no settle, and the payment can be used again', async (_, reply, reason) => {
    const buy = () => GET(new Request(`${resource}?q=hello`, { headers: { 'X-PAYMENT': jpycPaymentHeader() } }));
    upstream = reply;

    const failed = await buy();
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: 'upstream_error' });
    expect(calls).toEqual([VERIFY, UPSTREAM]);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      [`[openpay-x402] upstream failed, not charged (jpyc, ${reason})`],
    ]);
    // verify gave a token, so there is nothing to warn about.
    expect(vi.mocked(console.warn).mock.calls).toEqual([]);

    calls = [];
    upstream = async () => response({ answer: 'ok' });
    const sold = await buy();
    expect(sold.status).toBe(200);
    expect(await sold.json()).toEqual({ answer: 'ok' });
    expect(calls).toEqual([VERIFY, UPSTREAM, SETTLE]);
  });
});
