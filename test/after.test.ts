// The route hands Next's after() one task per purchase that keeps the instance alive until the upstream's cleanup is
// done. next/server is replaced, so the tests hold the task and run it as Next would, after the response.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/consult/route';
import { selectedAdapter } from '@/lib/adapters';
import type { Adapter } from '@/lib/adapters/types';
import { resetClaims } from '@/lib/claims';
import { resetAcceptsCache } from '@/lib/listing';
import { UPSTREAM_DEADLINE_MS } from '@/lib/purchase';

import { adapterEnv, jpycPaymentHeader, listing, merchant, OPENPAY, resource, resourceId, response } from './fixtures';

const next = vi.hoisted(() => ({ after: vi.fn<(task: () => Promise<void>) => void>() }));
vi.mock('next/server', () => next);
vi.mock('@/lib/adapters', () => ({ selectedAdapter: vi.fn() }));

const buy = () => GET(new Request(`${resource}?q=hello`, { headers: { 'X-PAYMENT': jpycPaymentHeader() } }));

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

describe('work that outlives the answer', () => {
  let adapter: ReturnType<typeof vi.fn<Adapter>>;
  let verify: unknown;

  /** Runs the registered task and says whether it has finished. */
  function runTask(): () => boolean {
    let done = false;
    void next.after.mock.calls[0][0]().then(() => { done = true; });
    return () => done;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    resetClaims();
    resetAcceptsCache();
    vi.stubEnv('MY_RESOURCE_URL', resource);
    vi.stubEnv('MY_RESOURCE_ID', resourceId);
    vi.stubEnv('EXPECTED_RECIPIENT', merchant);
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', '');
    for (const [name, value] of Object.entries(adapterEnv)) vi.stubEnv(name, value);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    verify = { isValid: true };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${OPENPAY}/api/facilitator/verify`) return response(verify);
      if (url === `${OPENPAY}/api/facilitator/settle`) return response({ success: true, transaction: '0xjpyc' });
      if (url === `${OPENPAY}/api/discovery/${resourceId}`) return response(listing);
      throw new Error(`unexpected fetch ${url}`);
    }));
    next.after.mockReset();
    adapter = vi.fn<Adapter>();
    vi.mocked(selectedAdapter).mockReset().mockReturnValue(adapter);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('delivers the answer before the cleanup ends, and keeps the instance until it does', async () => {
    const cleanup = gate();
    adapter.mockImplementation(async (_, keepAlive) => {
      keepAlive!(cleanup.opened);
      return { answer: 'ok' };
    });

    const sold = await buy();
    expect(sold.status).toBe(200);
    expect(await sold.json()).toEqual({ answer: 'ok' });
    expect(next.after).toHaveBeenCalledTimes(1);

    const done = runTask();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(false);
    cleanup.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
  });

  it('waits for a cleanup that starts only after the 502 of a timed-out call', async () => {
    const upstream = gate();
    const cleanup = gate();
    adapter.mockImplementation(async (_, keepAlive) => {
      await upstream.opened;
      keepAlive!(cleanup.opened);
      throw new Error('gave up');
    });

    const pending = buy();
    await vi.advanceTimersByTimeAsync(UPSTREAM_DEADLINE_MS);
    expect((await pending).status).toBe(502);

    const done = runTask();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(false);
    upstream.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(false);
    cleanup.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
  });

  it('swallows a cleanup that rejects, whether or not after() waits for it', async () => {
    adapter.mockImplementation(async (_, keepAlive) => {
      keepAlive!(Promise.reject(new Error('SECRET')));
      return { answer: 'ok' };
    });
    expect((await buy()).status).toBe(200);
    // An unhandled rejection would fail the run.
    await vi.advanceTimersByTimeAsync(0);
    const done = runTask();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('ends the task when the upstream fails with nothing to clean up', async () => {
    adapter.mockRejectedValue(new Error('down'));
    expect((await buy()).status).toBe(502);
    const done = runTask();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
  });

  it('sells, and says nothing, when after() cannot be registered', async () => {
    next.after.mockImplementation(() => { throw new Error('outside a request scope'); });
    adapter.mockResolvedValue({ answer: 'ok' });
    expect((await buy()).status).toBe(200);
    expect(console.error).not.toHaveBeenCalled();
    // Only the line about this mock's verify answer, which has no reservation token.
    expect(vi.mocked(console.warn).mock.calls).toEqual([['[openpay-x402] verify ok without reservation token (jpyc)']]);
  });

  it('registers nothing when the upstream does not run', async () => {
    verify = { isValid: false, invalidReason: 'invalid_signature' };
    expect((await buy()).status).toBe(402);
    expect((await GET(new Request(`${resource}?q=hello`))).status).toBe(402);
    expect(next.after).not.toHaveBeenCalled();
  });
});
