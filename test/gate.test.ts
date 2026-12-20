import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { register } from '@/instrumentation';
import { acceptsFor, resetAcceptsCache } from '@/lib/listing';
import { verifyPayment, settlePayment } from '@/lib/openpay';
import { relayPayment } from '@/lib/relay';
import { resetJpycNetworkLog } from '@/lib/sellerPins';
import { TERMS_READ_LIMIT_MS } from '@/lib/termsCache';
import { resetUsdcFaceCache, usdcFace } from '@/lib/usdcFace';
import {
  OPENPAY, resource, resourceId, merchant, usdcMerchant, attacker, listing, catalogAccept,
  usdcFace as validUsdcFace, v2Accept, response, paymentPayload, arcV2Accept, usdcFaceWithArc,
} from './fixtures';

beforeEach(() => {
  resetAcceptsCache();
  resetUsdcFaceCache();
  resetJpycNetworkLog();
  vi.stubEnv('MY_RESOURCE_ID', resourceId);
  vi.stubEnv('MY_RESOURCE_URL', resource);
  vi.stubEnv('EXPECTED_RECIPIENT', merchant);
  vi.stubEnv('EXPECTED_USDC_RECIPIENT', usdcMerchant);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('seller configuration', () => {
  it.each(['MY_RESOURCE_ID', 'EXPECTED_RECIPIENT', 'MY_RESOURCE_URL'])('rejects missing %s at startup and before fetching', async (name) => {
    vi.stubEnv(name, undefined);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(register()).rejects.toThrow(`${name} is required`);
    await expect(acceptsFor(resource)).rejects.toThrow(`${name} is required`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['MY_RESOURCE_ID', ''], ['MY_RESOURCE_ID', '   '],
    ['EXPECTED_RECIPIENT', ''], ['EXPECTED_RECIPIENT', '0xmerchant'],
  ])('rejects invalid %s (%s)', async (name, value) => {
    vi.stubEnv(name, value);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    await expect(register()).rejects.toThrow(`${name} is required`);
  });

  it.each([undefined, ''])('allows JPYC-only startup with USDC pin %s and never fetches its face', async (value) => {
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', value);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(register()).resolves.toBeUndefined();
    await expect(usdcFace()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['0xnot-an-address', '   '])('rejects a configured invalid USDC pin (%s)', async (value) => {
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', value);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    await expect(register()).rejects.toThrow('EXPECTED_USDC_RECIPIENT must be a seller wallet address');
  });

  it.each([' resource-id', 'resource-id ', '\tresource-id\n'])('rejects surrounding ID whitespace (%s) before fetching', async (value) => {
    vi.stubEnv('MY_RESOURCE_ID', value);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(acceptsFor(resource)).rejects.toThrow('MY_RESOURCE_ID must not contain surrounding whitespace');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports all configuration problems together without including their values', async () => {
    vi.stubEnv('MY_RESOURCE_ID', undefined);
    vi.stubEnv('EXPECTED_RECIPIENT', undefined);
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', 'invalid-private-setting');
    vi.stubEnv('MY_RESOURCE_URL', undefined);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    await expect(register()).rejects.toThrow(
      'MY_RESOURCE_ID is required from your own OpenPay listing; ' +
      'EXPECTED_RECIPIENT is required and must be a seller wallet address from your own config; ' +
      'EXPECTED_USDC_RECIPIENT must be a seller wallet address from your own config; ' +
      'MY_RESOURCE_URL is required',
    );
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.error).mock.calls[0][0]).not.toContain('invalid-private-setting');
  });

  it.each(['EXPECTED_RECIPIENT', 'EXPECTED_USDC_RECIPIENT'])('rejects zero and known burn addresses for %s', async (name) => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    for (const value of [
      '0x0000000000000000000000000000000000000000',
      '0x000000000000000000000000000000000000dEaD',
      '0xDeaD000000000000000000000000000000000000',
    ]) {
      vi.stubEnv(name, value);
      await expect(register()).rejects.toThrow(`${name} must not be the zero address or a known burn address`);
    }
  });

  it('starts with valid seller-owned pins without making a discovery request', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(register()).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

const AMOY_FORWARDER = '0x752B7AaD0089286EB7b553d84D05233d80c9FCB4';
// catalogAccept with some fields replaced (top level, then extra.openpay).
function jpyc(top: Record<string, unknown> = {}, split: Record<string, unknown> = {}) {
  return { ...catalogAccept, ...top, extra: { ...catalogAccept.extra, openpay: { ...catalogAccept.extra.openpay, ...split } } };
}

describe('pinned discovery', () => {
  it.each([
    ['wrong ID', { ...listing, id: 'another-id' }, 'resource identity mismatch'],
    ['wrong URL', { ...listing, resource: `${resource}/other` }, 'resource identity mismatch'],
    ['missing accepts', { id: resourceId, resource }, 'resource has no payment requirements'],
    ['empty accepts', { ...listing, accepts: [] }, 'resource has no payment requirements'],
    ['missing extra', { ...listing, accepts: [{ ...catalogAccept, extra: undefined }] }, 'JPYC recipient mismatch'],
    ['missing merchant with valid forwarder split', { ...listing, accepts: [{ ...catalogAccept, extra: { openpay: { ...catalogAccept.extra.openpay, merchant: undefined } } }] }, 'JPYC recipient mismatch'],
    ['second recipient', { ...listing, accepts: [catalogAccept, { ...catalogAccept, extra: { openpay: { ...catalogAccept.extra.openpay, merchant: attacker } } }] }, 'JPYC recipient mismatch'],
    ['payTo differs from forwarder', { ...listing, accepts: [{ ...catalogAccept, payTo: attacker }] }, 'JPYC forwarder mismatch'],
    ['invalid forwarder', { ...listing, accepts: [{ ...catalogAccept, payTo: 'invalid', extra: { openpay: { ...catalogAccept.extra.openpay, forwarder: 'invalid' } } }] }, 'JPYC forwarder mismatch'],
    ['wrong split mode', { ...listing, accepts: [{ ...catalogAccept, extra: { openpay: { ...catalogAccept.extra.openpay, mode: 'direct' } } }] }, 'JPYC forwarder mismatch'],
    // C3: the forwarder, asset, scheme and amounts are pinned on the chains the gateway sells on.
    ['forwarder and payTo both swapped to another contract', { ...listing, accepts: [jpyc({ payTo: attacker }, { forwarder: attacker })] }, 'JPYC forwarder mismatch'],
    ['the Amoy forwarder on Polygon', { ...listing, accepts: [jpyc({ payTo: AMOY_FORWARDER }, { forwarder: AMOY_FORWARDER })] }, 'JPYC forwarder mismatch'],
    ['another asset', { ...listing, accepts: [jpyc({ asset: attacker })] }, 'JPYC asset mismatch'],
    ['another scheme', { ...listing, accepts: [jpyc({ scheme: 'upto' })] }, 'JPYC scheme mismatch'],
    ['a total that is not the sum of the split', { ...listing, accepts: [jpyc({ maxAmountRequired: '1020000000000000000' })] }, 'JPYC amount mismatch'],
    ['a zero fee', { ...listing, accepts: [jpyc({ maxAmountRequired: '1000000000000000000' }, { feeValue: '0' })] }, 'JPYC amount mismatch'],
    ['a non-canonical amount', { ...listing, accepts: [jpyc({ maxAmountRequired: '01010000000000000000' })] }, 'JPYC amount mismatch'],
    ['a numeric amount', { ...listing, accepts: [jpyc({ maxAmountRequired: 1010000000000000000 })] }, 'JPYC amount mismatch'],
    ['a missing fee receiver', { ...listing, accepts: [jpyc({}, { feeReceiver: undefined })] }, 'JPYC fee receiver invalid'],
    ['a zero fee receiver', { ...listing, accepts: [jpyc({}, { feeReceiver: `0x${'00'.repeat(20)}` })] }, 'JPYC fee receiver invalid'],
    ['only accepts on unsupported networks', { ...listing, accepts: [jpyc({ network: 'eip155:8217' })] }, 'resource has no payment requirements on a supported network'],
    ['an unsupported network with another recipient', { ...listing, accepts: [catalogAccept, jpyc({ network: 'eip155:8217' }, { merchant: attacker })] }, 'JPYC recipient mismatch'],
  ])('rejects %s and never caches it', async (_label, value, error) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(response(value)).mockResolvedValueOnce(response(listing));
    vi.stubGlobal('fetch', fetchMock);

    await expect(acceptsFor(resource)).rejects.toThrow(error);
    expect(console.error).toHaveBeenCalledWith(`[openpay-x402] ${error}`);
    await expect(acceptsFor(resource)).resolves.toEqual([catalogAccept]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('logs invalid discovery JSON without response data, holds it for 5 seconds, then reads again', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10_000);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('private-invalid-response', { status: 200 }))
      .mockResolvedValueOnce(response(listing));
    vi.stubGlobal('fetch', fetchMock);
    await expect(acceptsFor(resource)).rejects.toThrow('invalid discovery response');
    clock.mockReturnValue(14_999);
    await expect(acceptsFor(resource)).rejects.toThrow('invalid discovery response');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // One line per read, not per request.
    expect(console.error).toHaveBeenCalledExactlyOnceWith('[openpay-x402] invalid discovery response');
    clock.mockReturnValue(15_000);
    await expect(acceptsFor(resource)).resolves.toEqual([catalogAccept]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [404, 'OpenPay listing not found or not public (HTTP 404)'],
    [500, 'OpenPay temporarily unavailable (HTTP 500)'],
    [503, 'OpenPay temporarily unavailable (HTTP 503)'],
    [429, 'OpenPay discovery request failed (HTTP 429)'],
  ])('distinguishes HTTP %s, holds it for 5 seconds without reading OpenPay, then reads again', async (status, message) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10_000);
    const fetchMock = vi.fn().mockResolvedValueOnce(response({}, status)).mockResolvedValueOnce(response(listing));
    vi.stubGlobal('fetch', fetchMock);
    await expect(acceptsFor(resource)).rejects.toThrow(message);
    clock.mockReturnValue(14_999);
    await expect(acceptsFor(resource)).rejects.toThrow(message);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(`[openpay-x402] ${message}`);
    clock.mockReturnValue(15_000);
    await expect(acceptsFor(resource)).resolves.toEqual([catalogAccept]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('drops accepts on networks it does not sell on, logs that once, and pays with the first supported one', async () => {
    const kaia = jpyc({ network: 'eip155:8217', payTo: attacker }, { forwarder: attacker });
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => response({ ...listing, accepts: [kaia, catalogAccept] })));
    await expect(acceptsFor(resource)).resolves.toEqual([catalogAccept]);
    resetAcceptsCache();
    await expect(acceptsFor(resource)).resolves.toEqual([catalogAccept]);
    expect(console.error).toHaveBeenCalledExactlyOnceWith('[openpay-x402] JPYC accept on an unsupported network dropped');
    // The facilitator is never sent an accept on such a network.
    expect(() => verifyPayment(paymentPayload, kaia)).toThrow('JPYC network unsupported');
  });

  it('accepts a listing on Polygon Amoy with the Amoy forwarder', async () => {
    const amoy = jpyc({ network: 'eip155:80002', payTo: AMOY_FORWARDER }, { forwarder: AMOY_FORWARDER });
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => response({ ...listing, accepts: [amoy] })));
    await expect(acceptsFor(resource)).resolves.toEqual([amoy]);
  });

  it('encodes the ID as one path segment without URL fallback', async () => {
    vi.stubEnv('MY_RESOURCE_ID', 'seller/id?query#fragment');
    const fetchMock = vi.fn().mockResolvedValue(response({ ...listing, id: 'seller/id?query#fragment' }));
    vi.stubGlobal('fetch', fetchMock);
    await acceptsFor(resource);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `${OPENPAY}/api/discovery/seller%2Fid%3Fquery%23fragment`,
      { cache: 'no-store', signal: expect.any(AbortSignal) },
    );
  });

  it('caches validated requirements for five minutes and revalidates after expiry', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const fetchMock = vi.fn().mockImplementation(async () => response(listing));
    vi.stubGlobal('fetch', fetchMock);
    await acceptsFor(resource);
    now.mockReturnValue(1_299_999);
    await acceptsFor(resource);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_300_000);
    await acceptsFor(resource);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe('unpaid (probe) cache tier', () => {
    const T0 = 1_000_000;
    const MIN = 60_000;
    const listingFetch = () => vi.fn().mockImplementation(async () => response(listing));

    it('reuses a validated listing for unpaid requests until 30 minutes and refetches at 30 minutes', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const fetchMock = listingFetch();
      vi.stubGlobal('fetch', fetchMock);
      await acceptsFor(resource, { forPayment: false });
      now.mockReturnValue(T0 + 30 * MIN - 1);
      await acceptsFor(resource, { forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      now.mockReturnValue(T0 + 30 * MIN);
      await acceptsFor(resource, { forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not extend the listing age on unpaid hits, so a later payment still refetches', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const fetchMock = listingFetch();
      vi.stubGlobal('fetch', fetchMock);
      await acceptsFor(resource, { forPayment: false });
      now.mockReturnValue(T0 + 29 * MIN);
      await acceptsFor(resource, { forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await acceptsFor(resource, { forPayment: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('treats omitted options as a payment (5-minute tier)', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const fetchMock = listingFetch();
      vi.stubGlobal('fetch', fetchMock);
      await acceptsFor(resource, { forPayment: false });
      now.mockReturnValue(T0 + 5 * MIN);
      await acceptsFor(resource);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('revalidates the seller pins on every unpaid cache hit', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const fetchMock = listingFetch();
      vi.stubGlobal('fetch', fetchMock);
      await acceptsFor(resource, { forPayment: false });
      now.mockReturnValue(T0 + 10 * MIN);
      vi.stubEnv('EXPECTED_RECIPIENT', attacker);
      await expect(acceptsFor(resource, { forPayment: false })).rejects.toThrow('JPYC recipient mismatch');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('does not cache a listing that fails validation', async () => {
      const poisoned = {
        ...listing,
        accepts: [{ ...catalogAccept, extra: { openpay: { ...catalogAccept.extra.openpay, merchant: attacker } } }],
      };
      const bodies: unknown[] = [poisoned, listing, listing];
      const fetchMock = vi.fn().mockImplementation(async () => response(bodies.shift()));
      vi.stubGlobal('fetch', fetchMock);
      await expect(acceptsFor(resource, { forPayment: false })).rejects.toThrow('JPYC recipient mismatch');
      await expect(acceptsFor(resource, { forPayment: false })).resolves.toEqual([catalogAccept]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await acceptsFor(resource, { forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('the read limit (one read is shared, so a stalled read must not hold every request)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it(`gives up on a listing read at ${TERMS_READ_LIMIT_MS} ms for every waiting request, logs once and holds it`, async () => {
      const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
      vi.stubGlobal('fetch', fetchMock);
      let ended = 0;
      const one = acceptsFor(resource).catch((error: Error) => { ended += 1; return error.message; });
      const two = acceptsFor(resource, { forPayment: false }).catch((error: Error) => { ended += 1; return error.message; });
      await vi.advanceTimersByTimeAsync(TERMS_READ_LIMIT_MS - 1);
      expect(ended).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(await one).toContain('discovery request timed out');
      expect(await two).toContain('discovery request timed out');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledExactlyOnceWith(
        '[openpay-x402] OpenPay temporarily unavailable (discovery request timed out)',
      );
      expect(vi.getTimerCount()).toBe(0);
      await expect(acceptsFor(resource)).rejects.toThrow('timed out');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it(`gives up on a USDC read at ${TERMS_READ_LIMIT_MS} ms and serves JPYC only`, async () => {
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
      const face = usdcFace();
      await vi.advanceTimersByTimeAsync(TERMS_READ_LIMIT_MS);
      await expect(face).resolves.toBeNull();
      expect(console.error).toHaveBeenCalledExactlyOnceWith(
        '[openpay-x402] OpenPay USDC requirements unavailable (request timed out)',
      );
    });

    it('leaves no timer behind when the read answers in time', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(listing)));
      await acceptsFor(resource);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('concurrent discovery fetches (one read at a time, generations)', () => {
    const T0 = 1_000_000;
    const MIN = 60_000;
    const repriced = {
      ...listing,
      accepts: [{ ...catalogAccept, maxAmountRequired: '2010000000000000000', extra: { openpay: { ...catalogAccept.extra.openpay, merchantValue: '2000000000000000000' } } }],
    };
    const poisoned = {
      ...listing,
      accepts: [{ ...catalogAccept, extra: { openpay: { ...catalogAccept.extra.openpay, merchant: attacker } } }],
    };

    function deferredFetch() {
      const pending: Array<(res: Response) => void> = [];
      const fetchMock = vi.fn(() => new Promise<Response>((resolve) => pending.push(resolve)));
      vi.stubGlobal('fetch', fetchMock);
      return { fetchMock, pending };
    }

    it('shares one read between concurrent requests, and gives each its own copy', async () => {
      const { fetchMock, pending } = deferredFetch();
      const one = acceptsFor(resource, { forPayment: false });
      const two = acceptsFor(resource);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      pending[0](response(listing));
      const [a, b] = await Promise.all([one, two]);
      expect(a).toEqual([catalogAccept]);
      expect(b).toEqual([catalogAccept]);
      expect(a[0]).not.toBe(b[0]);
      // A deep copy: changing a nested field of one request's terms changes neither the other's nor the cache.
      (a[0].extra as { openpay: { merchant: string } }).openpay.merchant = attacker;
      a[0].payTo = attacker;
      expect(b).toEqual([catalogAccept]);
      await expect(acceptsFor(resource)).resolves.toEqual([catalogAccept]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('logs a refused (poisoned) read once and refuses every request that waited for it, without holding it', async () => {
      const { fetchMock, pending } = deferredFetch();
      const one = acceptsFor(resource);
      const two = acceptsFor(resource);
      pending[0](response(poisoned));
      await expect(one).rejects.toThrow('JPYC recipient mismatch');
      await expect(two).rejects.toThrow('JPYC recipient mismatch');
      expect(console.error).toHaveBeenCalledExactlyOnceWith('[openpay-x402] JPYC recipient mismatch');
      const next = acceptsFor(resource);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[1](response(listing));
      await expect(next).resolves.toEqual([catalogAccept]);
    });

    it('does not hand a read started before a reset to a request that waited for it, and reads again', async () => {
      const { fetchMock, pending } = deferredFetch();
      const older = acceptsFor(resource);
      resetAcceptsCache();
      pending[0](response(listing));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      pending[1](response(repriced));
      await expect(older).resolves.toEqual(repriced.accepts);
      await expect(acceptsFor(resource)).resolves.toEqual(repriced.accepts);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not use a poisoned read started before a reset: the waiting request reads again', async () => {
      const { pending } = deferredFetch();
      const older = acceptsFor(resource);
      resetAcceptsCache();
      pending[0](response(poisoned));
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      pending[1](response(listing));
      await expect(older).resolves.toEqual([catalogAccept]);
    });

    it('does not let a success read before a reset reinstall a listing the newer read found gone (404)', async () => {
      const { fetchMock, pending } = deferredFetch();
      const older = acceptsFor(resource, { forPayment: false });
      resetAcceptsCache();
      const newer = acceptsFor(resource, { forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[1](response({ error: 'not_found' }, 404));
      await expect(newer).rejects.toThrow('HTTP 404');
      pending[0](response(listing));
      // The older request reads again in the new generation, and gets the held 404.
      await expect(older).rejects.toThrow('HTTP 404');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not let a 404 read before a reset erase the listing cached after it', async () => {
      const { fetchMock, pending } = deferredFetch();
      const older = acceptsFor(resource, { forPayment: false });
      resetAcceptsCache();
      const newer = acceptsFor(resource, { forPayment: false });
      pending[1](response(listing));
      await expect(newer).resolves.toEqual([catalogAccept]);
      pending[0](response({ error: 'not_found' }, 404));
      await expect(older).resolves.toEqual([catalogAccept]);
      await expect(acceptsFor(resource, { forPayment: false })).resolves.toEqual([catalogAccept]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('measures the listing age from the start of the fetch', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const { fetchMock, pending } = deferredFetch();
      const first = acceptsFor(resource);
      now.mockReturnValue(T0 + 4 * MIN);
      pending[0](response(listing));
      await first;

      now.mockReturnValue(T0 + 5 * MIN);
      const paid = acceptsFor(resource);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[1](response(listing));
      await paid;
    });

    it('refuses a response that arrives after the payment age limit, and keeps it, dated from the start, for unpaid requests', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const { fetchMock, pending } = deferredFetch();
      const slow = acceptsFor(resource);
      now.mockReturnValue(T0 + 5 * MIN);
      pending[0](response(listing));
      await expect(slow).rejects.toThrow('too old');

      await expect(acceptsFor(resource, { forPayment: false })).resolves.toEqual([catalogAccept]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      now.mockReturnValue(T0 + 30 * MIN);
      const probe = acceptsFor(resource, { forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[1](response(listing));
      await probe;
    });
  });

  describe('USDC face cache tiers', () => {
    const T0 = 1_000_000;
    const MIN = 60_000;
    const faceFetch = () => vi.fn().mockImplementation(async () => response(validUsdcFace));
    const poisonedFace = {
      ...validUsdcFace,
      v1Accepts: { ...validUsdcFace.v1Accepts, payTo: attacker },
    };

    function deferredFetch() {
      const pending: Array<(res: Response) => void> = [];
      const fetchMock = vi.fn(() => new Promise<Response>((resolve) => pending.push(resolve)));
      vi.stubGlobal('fetch', fetchMock);
      return { fetchMock, pending };
    }

    it('reuses the face for unpaid requests until 30 minutes and refetches at 30 minutes', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const fetchMock = faceFetch();
      vi.stubGlobal('fetch', fetchMock);
      await usdcFace({ forPayment: false });
      now.mockReturnValue(T0 + 30 * MIN - 1);
      await usdcFace({ forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      now.mockReturnValue(T0 + 30 * MIN);
      await usdcFace({ forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not extend the face age on unpaid hits, so a later payment still refetches', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const fetchMock = faceFetch();
      vi.stubGlobal('fetch', fetchMock);
      await usdcFace({ forPayment: false });
      now.mockReturnValue(T0 + 29 * MIN);
      await usdcFace({ forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await usdcFace({ forPayment: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('treats omitted options as a payment (5-minute tier)', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const fetchMock = faceFetch();
      vi.stubGlobal('fetch', fetchMock);
      await usdcFace({ forPayment: false });
      now.mockReturnValue(T0 + 5 * MIN - 1);
      await usdcFace();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      now.mockReturnValue(T0 + 5 * MIN);
      await usdcFace();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('holds an unavailable face for 5 seconds, and does not hold a refused (poisoned) one', async () => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(10_000);
      const bodies: Array<[unknown, number]> = [[{ error: 'relay_unconfigured' }, 503], [poisonedFace, 200], [validUsdcFace, 200]];
      const fetchMock = vi.fn().mockImplementation(async () => response(...bodies.shift()!));
      vi.stubGlobal('fetch', fetchMock);
      await expect(usdcFace({ forPayment: false })).resolves.toBeNull();
      clock.mockReturnValue(14_999);
      await expect(usdcFace({ forPayment: false })).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledExactlyOnceWith('[openpay-x402] OpenPay USDC requirements unavailable (HTTP 503)');
      clock.mockReturnValue(15_000);
      await expect(usdcFace({ forPayment: false })).rejects.toThrow('USDC recipient mismatch');
      await expect(usdcFace({ forPayment: false })).resolves.toEqual(validUsdcFace);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['request failed', () => Promise.reject(new TypeError('network')), 'OpenPay USDC requirements unavailable (request failed)'],
      ['404', async () => response({ error: 'resource_not_found' }, 404), 'OpenPay USDC requirements not found (HTTP 404)'],
      ['non-JSON', async () => new Response('private-invalid-response', { status: 200 }), 'invalid USDC requirements response'],
    ])('logs a failed read (%s) once with a fixed reason and serves JPYC only', async (_label, reply, reason) => {
      vi.stubGlobal('fetch', vi.fn(reply));
      await expect(usdcFace({ forPayment: false })).resolves.toBeNull();
      await expect(usdcFace({ forPayment: false })).resolves.toBeNull();
      expect(console.error).toHaveBeenCalledExactlyOnceWith(`[openpay-x402] ${reason}`);
    });

    it('drops a cached face on 404 and holds the 404 for 5 seconds', async () => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(10_000);
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const bodies: Array<[unknown, number]> = [[validUsdcFace, 200], [{ error: 'resource_not_found' }, 404], [validUsdcFace, 200]];
      const fetchMock = vi.fn().mockImplementation(async () => response(...bodies.shift()!));
      vi.stubGlobal('fetch', fetchMock);
      await expect(usdcFace()).resolves.toEqual(validUsdcFace);
      now.mockReturnValue(T0 + 5 * MIN);
      await expect(usdcFace()).resolves.toBeNull();
      await expect(usdcFace({ forPayment: false })).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(15_000);
      await expect(usdcFace({ forPayment: false })).resolves.toEqual(validUsdcFace);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('shares one read between concurrent requests, and gives each its own copy', async () => {
      const { fetchMock, pending } = deferredFetch();
      const one = usdcFace({ forPayment: false });
      const two = usdcFace();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      pending[0](response(validUsdcFace));
      const [a, b] = await Promise.all([one, two]);
      expect(a).toEqual(validUsdcFace);
      expect(b).toEqual(validUsdcFace);
      expect(a).not.toBe(b);
      a!.v1Accepts.payTo = attacker;
      (a!.v2Accept as { extra: { name: string } }).extra.name = 'changed';
      expect(b).toEqual(validUsdcFace);
      await expect(usdcFace()).resolves.toEqual(validUsdcFace);
    });

    it('does not cache terms whose Arc amount is wrong, so the corrected terms are used on the next read', async () => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(10_000);
      const badArc = usdcFaceWithArc({ ...arcV2Accept, amount: '999' });
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(response(badArc))
        .mockResolvedValueOnce(response(usdcFaceWithArc()));
      vi.stubGlobal('fetch', fetchMock);
      const one = usdcFace();
      const two = usdcFace();
      await expect(one).rejects.toThrow('Arc requirements mismatch');
      await expect(two).rejects.toThrow('Arc requirements mismatch');
      expect(console.error).toHaveBeenCalledExactlyOnceWith('[openpay-x402] Arc requirements mismatch');
      // Not cached and not held: the next request reads again at once and gets the corrected terms.
      clock.mockReturnValue(10_001);
      await expect(usdcFace()).resolves.toEqual(usdcFaceWithArc());
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('a read started before a reset does not end the newer read: the older request joins it instead of reading again', async () => {
      const { fetchMock, pending } = deferredFetch();
      const older = usdcFace({ forPayment: false });
      resetUsdcFaceCache();
      const newer = usdcFace({ forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[0](response({ ...validUsdcFace, v1Accepts: { ...validUsdcFace.v1Accepts, maxAmountRequired: '2000000' } }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[1](response(validUsdcFace));
      await expect(older).resolves.toEqual(validUsdcFace);
      await expect(newer).resolves.toEqual(validUsdcFace);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('a read started before a reset that fails does not hold the newer generation', async () => {
      vi.spyOn(performance, 'now').mockReturnValue(10_000);
      const { fetchMock, pending } = deferredFetch();
      const older = usdcFace({ forPayment: false });
      resetUsdcFaceCache();
      pending[0](response({}, 503));
      // The older request reads again in the new generation (nothing is held there) and gets the new terms.
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      pending[1](response(validUsdcFace));
      await expect(older).resolves.toEqual(validUsdcFace);
    });

    it('gives up and logs once when the terms are reset twice while one request waits', async () => {
      const { fetchMock, pending } = deferredFetch();
      const waiting = usdcFace();
      resetUsdcFaceCache();
      pending[0](response(validUsdcFace));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      resetUsdcFaceCache();
      pending[1](response(validUsdcFace));
      await expect(waiting).resolves.toBeNull();
      expect(console.error).toHaveBeenCalledExactlyOnceWith('[openpay-x402] payment terms changed while reading');
    });

    it('ends the hold when either clock passes 5 seconds (the monotonic clock may stop while an instance is frozen)', async () => {
      vi.spyOn(performance, 'now').mockReturnValue(10_000);
      const wall = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(response({}, 503))
        .mockResolvedValueOnce(response(validUsdcFace));
      vi.stubGlobal('fetch', fetchMock);
      await expect(usdcFace()).resolves.toBeNull();
      wall.mockReturnValue(1_004_999);
      await expect(usdcFace()).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      wall.mockReturnValue(1_005_000);
      await expect(usdcFace()).resolves.toEqual(validUsdcFace);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not let a success read before a reset reinstall a face the newer read found gone (404)', async () => {
      const { fetchMock, pending } = deferredFetch();
      const older = usdcFace({ forPayment: false });
      resetUsdcFaceCache();
      const newer = usdcFace({ forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[1](response({ error: 'resource_not_found' }, 404));
      await expect(newer).resolves.toBeNull();
      pending[0](response(validUsdcFace));
      await expect(older).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not let a 404 read before a reset erase the face cached after it', async () => {
      const { fetchMock, pending } = deferredFetch();
      const older = usdcFace({ forPayment: false });
      resetUsdcFaceCache();
      const newer = usdcFace({ forPayment: false });
      pending[1](response(validUsdcFace));
      await expect(newer).resolves.toEqual(validUsdcFace);
      pending[0](response({ error: 'resource_not_found' }, 404));
      await expect(older).resolves.toEqual(validUsdcFace);
      await expect(usdcFace({ forPayment: false })).resolves.toEqual(validUsdcFace);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not use a poisoned read started before a reset: the waiting request reads again', async () => {
      const { pending } = deferredFetch();
      const older = usdcFace();
      resetUsdcFaceCache();
      pending[0](response(poisonedFace));
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      pending[1](response(validUsdcFace));
      await expect(older).resolves.toEqual(validUsdcFace);
    });

    it('measures the face age from the start of the fetch', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const { fetchMock, pending } = deferredFetch();
      const first = usdcFace();
      now.mockReturnValue(T0 + 4 * MIN);
      pending[0](response(validUsdcFace));
      await first;

      now.mockReturnValue(T0 + 5 * MIN);
      const paid = usdcFace();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[1](response(validUsdcFace));
      await paid;
    });

    it('returns null for a face that arrives after the payment age limit, and keeps it, dated from the start, for unpaid requests', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const { fetchMock, pending } = deferredFetch();
      const slow = usdcFace();
      now.mockReturnValue(T0 + 5 * MIN);
      pending[0](response(validUsdcFace));
      await expect(slow).resolves.toBeNull();
      await expect(usdcFace({ forPayment: false })).resolves.toEqual(validUsdcFace);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('still refuses a poisoned face that arrives after the age limit', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
      const { pending } = deferredFetch();
      const slow = usdcFace();
      now.mockReturnValue(T0 + 5 * MIN);
      pending[0](response(poisonedFace));
      await expect(slow).rejects.toThrow('USDC recipient mismatch');
    });

    it('invalidates in-flight fetches on reset, as the relay 409 path does', async () => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(10_000);
      const { fetchMock, pending } = deferredFetch();
      const inFlight = usdcFace({ forPayment: false });
      resetUsdcFaceCache();
      const refetch = usdcFace({ forPayment: true });
      pending[1](response({ error: 'relay_unconfigured' }, 503));
      await expect(refetch).resolves.toBeNull();
      pending[0](response(validUsdcFace));
      // The older request reads again in the new generation and gets the held failure, not the pre-reset face.
      await expect(inFlight).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      clock.mockReturnValue(15_000);
      const probe = usdcFace({ forPayment: false });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      pending[2](response(validUsdcFace));
      await expect(probe).resolves.toEqual(validUsdcFace);
    });

    it('clears the hold on reset, so the relay 409 path reads again at once', async () => {
      vi.spyOn(performance, 'now').mockReturnValue(10_000);
      const bodies: Array<[unknown, number]> = [[{ error: 'relay_unconfigured' }, 503], [validUsdcFace, 200]];
      const fetchMock = vi.fn().mockImplementation(async () => response(...bodies.shift()!));
      vi.stubGlobal('fetch', fetchMock);
      await expect(usdcFace()).resolves.toBeNull();
      resetUsdcFaceCache();
      await expect(usdcFace()).resolves.toEqual(validUsdcFace);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it('cannot reuse a cached listing after MY_RESOURCE_URL changes (each request checks the listing identity)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(listing));
    vi.stubGlobal('fetch', fetchMock);
    await acceptsFor(resource);
    vi.stubEnv('MY_RESOURCE_URL', `${resource}/other`);
    await expect(acceptsFor(`${resource}/other`)).rejects.toThrow('resource identity mismatch');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('cannot reuse cached requirements after the configured recipient changes', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(listing));
    vi.stubGlobal('fetch', fetchMock);
    await acceptsFor(resource);
    vi.stubEnv('EXPECTED_RECIPIENT', attacker);
    await expect(acceptsFor(resource)).rejects.toThrow('JPYC recipient mismatch');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('compares wallet addresses case-insensitively', async () => {
    vi.stubEnv('EXPECTED_RECIPIENT', `0x${merchant.slice(2).toUpperCase()}`);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(listing)));
    await expect(acceptsFor(resource)).resolves.toEqual([catalogAccept]);
  });
});

describe('facilitator boundary', () => {
  it.each([
    ['verify', verifyPayment], ['settle', settlePayment],
  ] as const)('refuses a substituted merchant immediately before %s without calling the facilitator', (_label, pay) => {
    const fetchMock = vi.fn().mockResolvedValue(response({ isValid: true, success: true }));
    vi.stubGlobal('fetch', fetchMock);
    const poisoned = {
      ...catalogAccept,
      extra: { openpay: { ...catalogAccept.extra.openpay, merchant: attacker } },
    };
    expect(() => pay(paymentPayload, poisoned)).toThrow('JPYC recipient mismatch');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('USDC trust validation', () => {
  const header = (accepts: unknown[]) => Buffer.from(JSON.stringify({ accepts })).toString('base64');
  const v2Header = (accepts: unknown[]) =>
    Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: resource }, accepts })).toString('base64');
  // The same v1 change applied to v1, v2 and the header (so only the new pin can catch it).
  function withV1(v1: Record<string, unknown>, v2: Record<string, unknown> = v1) {
    const v2Changed = { ...v2Accept, ...v2 };
    delete (v2Changed as Record<string, unknown>).maxAmountRequired;
    return { ...validUsdcFace, v1Accepts: { ...validUsdcFace.v1Accepts, ...v1 }, v2Accept: v2Changed, paymentRequiredHeader: v2Header([v2Changed]) };
  }

  it('accepts Base Sepolia with its own USDC', async () => {
    const sepolia = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
    const v1 = { ...validUsdcFace.v1Accepts, network: 'base-sepolia', asset: sepolia };
    const v2 = { ...v2Accept, network: 'eip155:84532', asset: sepolia };
    const face = { ...validUsdcFace, v1Accepts: v1, v2Accept: v2, paymentRequiredHeader: v2Header([v2]) };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(face)));
    await expect(usdcFace()).resolves.toEqual(face);
  });

  it.each([
    ['resource identity', { ...validUsdcFace, resourceId: 'another-id' }, 'USDC resource identity mismatch'],
    ['v1 recipient', { ...validUsdcFace, v1Accepts: { ...validUsdcFace.v1Accepts, payTo: attacker } }, 'USDC recipient mismatch'],
    ['v2 recipient', { ...validUsdcFace, v2Accept: { ...v2Accept, payTo: attacker } }, 'USDC recipient mismatch'],
    ['header recipient', { ...validUsdcFace, paymentRequiredHeader: header([v2Accept, { ...v2Accept, payTo: attacker }]) }, 'USDC recipient mismatch'],
    ['missing v2', { ...validUsdcFace, v2Accept: undefined }, 'USDC recipient mismatch'],
    ['malformed header', { ...validUsdcFace, paymentRequiredHeader: 'not-base64-json' }, 'invalid USDC payment requirements header'],
    ['invalid base64 character', { ...validUsdcFace, paymentRequiredHeader: `!${validUsdcFace.paymentRequiredHeader}` }, 'invalid USDC payment requirements header'],
    ['base64 whitespace', { ...validUsdcFace, paymentRequiredHeader: `${validUsdcFace.paymentRequiredHeader}\n` }, 'invalid USDC payment requirements header'],
    ['empty header accepts', { ...validUsdcFace, paymentRequiredHeader: header([]) }, 'USDC header has no payment requirements'],
    ['v1 network', { ...validUsdcFace, v1Accepts: { ...validUsdcFace.v1Accepts, network: 'unknown' } }, 'USDC requirements mismatch'],
    ['v2 network', { ...validUsdcFace, v2Accept: { ...v2Accept, network: 'eip155:137' } }, 'USDC requirements mismatch'],
    ['v2 asset', { ...validUsdcFace, v2Accept: { ...v2Accept, asset: attacker } }, 'USDC requirements mismatch'],
    ['v2 scheme', { ...validUsdcFace, v2Accept: { ...v2Accept, scheme: 'other' } }, 'USDC requirements mismatch'],
    ['v2 amount', { ...validUsdcFace, v2Accept: { ...v2Accept, amount: '1' } }, 'USDC requirements mismatch'],
    ['header network', { ...validUsdcFace, paymentRequiredHeader: header([{ ...v2Accept, network: 'eip155:137' }]) }, 'USDC requirements mismatch'],
    ['header asset', { ...validUsdcFace, paymentRequiredHeader: header([{ ...v2Accept, asset: attacker }]) }, 'USDC requirements mismatch'],
    ['header amount', { ...validUsdcFace, paymentRequiredHeader: header([{ ...v2Accept, amount: '1' }]) }, 'USDC requirements mismatch'],
    // C3: the v1 terms themselves (checked after the matching above, so the reasons above stay the same).
    ['v1 scheme (all three)', withV1({ scheme: 'upto' }), 'USDC scheme mismatch'],
    ['v1 asset on Base (all three)', withV1({ asset: attacker }), 'USDC asset mismatch'],
    ['the Base Sepolia USDC on Base', withV1({ asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }), 'USDC asset mismatch'],
    ['a zero amount', withV1({ maxAmountRequired: '0' }, { amount: '0' }), 'USDC amount invalid'],
    ['a non-canonical amount', withV1({ maxAmountRequired: '01000000' }, { amount: '01000000' }), 'USDC amount invalid'],
    ['a timeout as a string', withV1({ maxTimeoutSeconds: '300' }), 'USDC payment timeout mismatch'],
    ['a zero timeout', withV1({ maxTimeoutSeconds: 0 }), 'USDC payment timeout mismatch'],
    ['a v2 timeout that differs', { ...validUsdcFace, v2Accept: { ...v2Accept, maxTimeoutSeconds: 600 } }, 'USDC payment timeout mismatch'],
    ['a header timeout that differs', { ...validUsdcFace, paymentRequiredHeader: v2Header([{ ...v2Accept, maxTimeoutSeconds: 600 }]) }, 'USDC payment timeout mismatch'],
    ['a header without x402Version 2', { ...validUsdcFace, paymentRequiredHeader: header([v2Accept]) }, 'USDC header version mismatch'],
  ])('rejects %s outside availability fallback and never caches it', async (_label, value, error) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(response(value)).mockResolvedValueOnce(response(validUsdcFace));
    vi.stubGlobal('fetch', fetchMock);
    await expect(usdcFace()).rejects.toThrow(error);
    expect(console.error).toHaveBeenCalledWith(`[openpay-x402] ${error}`);
    await expect(usdcFace()).resolves.toEqual(validUsdcFace);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('cannot reuse a cached face after the configured recipient changes', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(validUsdcFace));
    vi.stubGlobal('fetch', fetchMock);
    await usdcFace();
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', attacker);
    await expect(usdcFace()).rejects.toThrow('USDC recipient mismatch');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not offer a cached USDC face or relay a payment after USDC is disabled', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(validUsdcFace));
    vi.stubGlobal('fetch', fetchMock);
    await usdcFace();
    vi.stubEnv('EXPECTED_USDC_RECIPIENT', undefined);
    await expect(usdcFace()).resolves.toBeNull();
    for (const path of ['verify', 'settle'] as const) {
      expect(() => relayPayment(path, { paymentSignatureHeader: 'signature' }, validUsdcFace, [catalogAccept]))
        .toThrow('USDC rail is disabled');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
