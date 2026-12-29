// The adapter through the fetch of Next.js, which rebuilds a Request that it is given: the deadline did not reach the
// network once the garbage collector had taken the Request in between. Real SDK, real fetch, a local server.

import 'next/dist/server/node-environment-baseline';

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { Cbor } from '@icp-sdk/core/agent';
import { workAsyncStorage } from 'next/dist/server/app-render/work-async-storage.external';
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external';
import { patchFetch } from 'next/dist/server/lib/patch-fetch';
import { NEXT_PATCH_SYMBOL } from 'next/dist/server/lib/patch-fetch-symbol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { cooIcpAdapter } from '@/lib/adapters/coo-icp';
import { upstreamFailureReason } from '@/lib/adapters/failure';

const CANISTER = '4wfup-gqaaa-aaaas-qdqca-cai';
const plainFetch = globalThis.fetch;
const patched = globalThis as Record<symbol, unknown>;
let server: Server;
let answer: (response: ServerResponse) => void;
/** What arrived, as `METHOD path content-type canister-method`. */
let arrived: string[];
let open: number;
/** Responses whose headers reached the SDK. */
let answered: number;

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

async function describeRequest(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const { content } = Cbor.decode<{ content: { method_name: string } }>(new Uint8Array(Buffer.concat(chunks)));
  return `${request.method} ${request.url} ${request.headers['content-type']} ${content.method_name}`;
}

beforeEach(async () => {
  arrived = [];
  open = 0;
  answered = 0;
  server = createServer(async (request, response) => {
    open += 1;
    response.on('close', () => { open -= 1; });
    arrived.push(await describeRequest(request));
    answer(response);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  vi.stubEnv('COO_CANISTER_ID', CANISTER);
  vi.stubEnv('IC_IDENTITY_SEED', 'test-placeholder-seed');
  vi.stubEnv('IC_HOST', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  patchFetch({ workAsyncStorage, workUnitAsyncStorage } as Parameters<typeof patchFetch>[0]);
  const nextFetch = globalThis.fetch;
  expect(nextFetch).not.toBe(plainFetch);
  globalThis.fetch = async (...args) => {
    const response = await nextFetch(...args);
    answered += 1;
    return response;
  };
});

afterEach(() => {
  globalThis.fetch = plainFetch;
  // Next.js patches fetch once per process, unless its mark is gone.
  delete patched[NEXT_PATCH_SYMBOL];
  vi.useRealTimers();
  vi.unstubAllEnvs();
  server.closeAllConnections();
  server.close();
});

/** Runs `run` as Next.js runs a route with `dynamic = 'force-dynamic'`. */
function inRoute<T>(run: () => Promise<T>): Promise<T> {
  const store = { route: '/api/consult', page: '/api/consult/route', forceDynamic: true };
  return workAsyncStorage.run(store as Parameters<typeof workAsyncStorage.run>[0], run);
}

/** Lets time pass, for the SDK to try again a few times and give up. */
async function passTimeUntil(done: () => boolean): Promise<void> {
  while (!done()) {
    await tick();
    await vi.advanceTimersByTimeAsync(1_000);
  }
}

it.each<[string, (response: ServerResponse) => void, () => boolean]>([
  ['no answer comes', () => {}, () => arrived.length === 8],
  ['the answer stops halfway', (response) => {
    response.writeHead(200, { 'content-type': 'application/cbor', 'content-length': '1000' });
    response.write('half');
  }, () => answered === 8],
])('ends at the deadline when %s, also after a garbage collection', async (_, stall, stalled) => {
  setFlagsFromString('--expose_gc');
  const collectGarbage = runInNewContext('gc') as () => void;
  const reasons: string[] = [];
  answer = stall;

  await inRoute(async () => {
    for (let i = 0; i < 8; i += 1) {
      cooIcpAdapter({ q: 'hello' }).catch((e: unknown) => { reasons.push(upstreamFailureReason(e)); });
    }
    while (!stalled()) await tick();
    for (let i = 0; i < 5; i += 1) {
      collectGarbage();
      await tick();
    }
    expect(open).toBe(8);
    await vi.advanceTimersByTimeAsync(120_000);
    await passTimeUntil(() => reasons.length === 8);
  });

  expect(reasons).toEqual(Array<string>(8).fill('deadline'));
  expect(arrived).toEqual(Array<string>(8).fill(
    `POST /api/v4/canister/${CANISTER}/call application/cbor clear_conversation`,
  ));
  while (open > 0) await tick();
});

it.each([307, 308])('does not send the signed request on to where a %i points', async (status) => {
  answer = (response) => response.writeHead(status, { location: '/elsewhere' }).end();
  let reason: string | undefined;

  await inRoute(async () => {
    cooIcpAdapter({ q: 'hello' }).catch((e: unknown) => { reason = upstreamFailureReason(e); });
    await passTimeUntil(() => reason !== undefined);
  });

  expect(reason).toBe('clear_error');
  expect(arrived.filter((line) => line.includes('/elsewhere'))).toEqual([]);
});
