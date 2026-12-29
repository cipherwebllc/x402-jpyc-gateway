// The adapter with the real SDK, for what the model in coo-icp.test.ts cannot show. Only the network is replaced.

import { Cbor } from '@icp-sdk/core/agent';
import { lebEncode } from '@icp-sdk/core/candid';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { cooIcpAdapter } from '@/lib/adapters/coo-icp';
import { upstreamFailureReason } from '@/lib/adapters/failure';

/** A certificate that says only what time it is. */
function certificate(timeMs: number): Uint8Array {
  const label = 2;
  const leaf = 3;
  return Cbor.encode({
    tree: [label, new TextEncoder().encode('time'), [leaf, lebEncode(BigInt(timeMs) * 1_000_000n)]],
    signature: new Uint8Array(48),
  });
}

beforeEach(() => {
  vi.stubEnv('COO_CANISTER_ID', '4wfup-gqaaa-aaaas-qdqca-cai');
  vi.stubEnv('IC_IDENTITY_SEED', 'test-placeholder-seed');
  vi.stubEnv('IC_HOST', 'https://ic.example');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// SDK 6.0.0 syncs its clock with the IC in these two cases, and then may not end when that fails.
it.each<[string, () => Response]>([
  ['the answer\'s certificate is an hour old', () =>
    new Response(Cbor.encode({ status: 'replied', certificate: certificate(Date.now() - 3_600_000) }) as BodyInit)],
  ['the IC refuses the request\'s expiry', () =>
    new Response('Invalid request expiry: Specified ingress_expiry not within expected range', { status: 400 })],
])('fails without syncing the clock when %s', async (_, answer) => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: URL) => {
    const kind = input.pathname.split('/').at(-1)!;
    requests.push(kind);
    // An endless loop would starve the timers of the test runner; stop it here and let the test time out.
    if (requests.length > 50) return new Promise<Response>(() => {});
    if (kind !== 'call') throw new TypeError('no network');
    return answer();
  }));

  const failure = await cooIcpAdapter({ q: 'hello' }).then(() => null, (e: unknown) => e);
  expect(upstreamFailureReason(failure)).toBe('clear_error');
  expect(requests).toEqual(['call']);
});

it('leaves no request open: the SDK does not read the body of a 202', async () => {
  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: URL, init: RequestInit) => {
    signals.push(init.signal!);
    if (!input.pathname.endsWith('/call')) throw new TypeError('no network');
    // The headers arrive and the body never ends.
    return new Response(new ReadableStream(), { status: 202 });
  }));

  let failure: unknown;
  const call = cooIcpAdapter({ q: 'hello' }).catch((e: unknown) => { failure = e; });
  await vi.advanceTimersByTimeAsync(30_000);
  await call;
  expect(upstreamFailureReason(failure)).toBe('clear_error');
  expect(signals.length).toBeGreaterThan(1);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
