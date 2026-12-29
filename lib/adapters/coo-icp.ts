import { createHash, randomUUID } from 'node:crypto';

import { Actor, HttpAgent, type ActorMethod } from '@icp-sdk/core/agent';
import { IDL } from '@icp-sdk/core/candid';
import { Ed25519KeyIdentity } from '@icp-sdk/core/identity';

import { UpstreamFailure } from './failure';
import type { Adapter } from './types';

// coo-icp 0.7.0 の Candid (mainnet の candid:service で確認 2026-11-15)。0.7.0 で `chat` は削除された:
//   send_message : (request_id : text, base_revision : nat64, content : text)
//       -> (variant { Ok : record { reply : text; revision : nat64 }; Err : ChatError })
//   clear_conversation : () -> (nat64)   // 新しい revision
type ChatError =
  | { Invalid: string }
  | { Failed: string }
  | { Busy: null }
  | { Cleared: null }
  | { InProgress: null }
  | { Conflict: null };
type SendResult = { Ok: { reply: string; revision: bigint } } | { Err: ChatError };

// Err の種類とログに書く言葉。variant の名前をそのまま写さず、ここにあるものだけを使う。
const REFUSALS = {
  Invalid: 'invalid',
  Failed: 'failed',
  Busy: 'busy',
  Cleared: 'cleared',
  InProgress: 'in_progress',
  Conflict: 'conflict',
} as const;

type CooActor = {
  send_message: ActorMethod<[string, bigint, string], SendResult>;
  clear_conversation: ActorMethod<[], bigint>;
};

const idlFactory: Parameters<typeof Actor.createActor>[0] = () => {
  const ChatError = IDL.Variant({
    Invalid: IDL.Text,
    Failed: IDL.Text,
    Busy: IDL.Null,
    Cleared: IDL.Null,
    InProgress: IDL.Null,
    Conflict: IDL.Null,
  });
  const Sent = IDL.Record({ reply: IDL.Text, revision: IDL.Nat64 });
  return IDL.Service({
    send_message: IDL.Func(
      [IDL.Text, IDL.Nat64, IDL.Text],
      [IDL.Variant({ Ok: Sent, Err: ChatError })],
      [],
    ),
    clear_conversation: IDL.Func([], [IDL.Nat64], []),
  });
};

// canister は caller (principal) ごとに会話を 1 つ持ち、同じ caller の 2 つ目の要求は Busy、
// clear は生成中の回答を取り消す。買い手ごとに会話を分けるため、seed から決まる identity を
// IDENTITIES 個持ち、1 つの要求が 1 つを、会話を消し終わるまで占有する。占有はインスタンスごとなので、
// 別のインスタンスと重なりにくいよう数を多くする。固定の数にするのは、消し残した会話を、
// いつか同じ identity の clear で消せるようにするため。
const IDENTITIES = 1_024;
const freeIdentities = Array.from({ length: IDENTITIES }, (_, identity) => identity);

// 結果の分からない呼び出しをした identity は、しばらく使わない。後から canister に届いた clear は次の要求の生成を止め、
// 後から届いた質問は、生成が終わるまで次の要求を Busy にする。SDK が付ける有効期限は 5 分、canister が 1 つの生成を
// 待つのも 5 分なので、通信が終わってから、時計のずれも見て 11 分休ませる。
const IDENTITY_REST_MS = 11 * 60_000;
const resting: Array<{ identity: number; until: number }> = [];

function takeIdentity(): number {
  while (resting.length > 0 && resting[0].until <= performance.now()) freeIdentities.push(resting.shift()!.identity);
  if (freeIdentities.length === 0) throw new UpstreamFailure('no_identity', 'coo-icp has no free identity');
  // 別のインスタンスと同じ identity を選びにくくする (重なっても下の revision が混入を防ぐ)。
  const index = Math.floor(Math.random() * freeIdentities.length);
  return freeIdentities.splice(index, 1)[0];
}

function returnIdentity(identity: number, unsettled: boolean): void {
  if (unsettled) resting.push({ identity, until: performance.now() + IDENTITY_REST_MS });
  else freeIdentities.push(identity);
}

// 1 つのインスタンスが同時に回答を待つ数。canister 全体の上限 (同時 20 件) を 1 つのインスタンスで使い切らない。
const MAX_IN_FLIGHT = 8;
let inFlight = 0;
const waiting: Array<() => void> = [];
// 待ち行列を無制限にしない。超えた分は待たせずに断る (route が 502・未課金)。
const MAX_WAITING = 32;

// 1 リクエスト (順番待ち + clear + send) の期限。応答しない呼び出しが順番を
// 握り続けると後続が永久に待つので、期限で通信を打ち切り、順番を finally で返させる。
export const DEADLINE_MS = 120_000;
const DEADLINE_EXCEEDED = 'coo-icp deadline exceeded';
// 回答のあとに会話を消す呼び出しの期限。
export const CLEANUP_DEADLINE_MS = 15_000;

function acquireTurn(signal: AbortSignal): Promise<void> {
  if (inFlight < MAX_IN_FLIGHT) {
    inFlight += 1;
    return Promise.resolve();
  }
  if (waiting.length >= MAX_WAITING) {
    return Promise.reject(new UpstreamFailure('queue_full', 'coo-icp is busy'));
  }
  return new Promise((resolve, reject) => {
    waiting.push(resolve);
    // 期限が来た待ち手は列から外す。外した待ち手に順番を渡すと、誰も返さずに失われる。
    // (先に順番を受け取っていれば reject は何もせず、呼び出し側が期限を見て返す。)
    signal.addEventListener('abort', () => {
      const index = waiting.indexOf(resolve);
      if (index >= 0) waiting.splice(index, 1);
      reject(new UpstreamFailure('queue_timeout', DEADLINE_EXCEEDED));
    }, { once: true });
  });
}

function releaseTurn(): void {
  const next = waiting.shift();
  if (next) next();
  else inFlight -= 1;
}

async function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = new AbortController();
  // AbortSignal.timeout ではなく setTimeout にするのは、テストの fake timers で進められるようにするため。
  const timer = setTimeout(() => deadline.abort(), ms);
  try {
    return await run(deadline.signal);
  } finally {
    clearTimeout(timer);
    // 終わったあとに通信を残さない (SDK は 202 の本文を読まずに次へ進む)。
    deadline.abort();
  }
}

function throwIfExpired(signal: AbortSignal): void {
  if (signal.aborted) throw new UpstreamFailure('deadline', DEADLINE_EXCEEDED);
}

type Canister = { id: string; seed: string };

// 番号 0 は以前の版と同じ principal (sha256(seed))。
function keyFor(seed: string, identity: number): Ed25519KeyIdentity {
  const material = identity === 0 ? seed : `${seed}\n${identity}`;
  return Ed25519KeyIdentity.generate(new Uint8Array(createHash('sha256').update(material).digest()));
}

async function connect(canister: Canister, identity: number, signal: AbortSignal): Promise<CooActor> {
  const agent = await HttpAgent.create({
    host: process.env.IC_HOST || 'https://icp-api.io',
    identity: keyFor(canister.seed, identity),
    // SDK の通信すべてに期限の signal を付け、止まった通信を期限で打ち切る。SDK 自身の signal があれば両方を残す。
    // ここで Request を作って渡してはいけない。Next.js の fetch が Request を作り直すので、間の Request が GC で
    // 消えると、中断が通信まで届かない (SDK 6.0.0 は URL と init で渡してくる)。質問の入った本文を別の宛先へ
    // 送り直さないよう、リダイレクトには従わない。
    fetch: (input, init) => {
      const own = init?.signal ?? (input instanceof Request ? input.signal : null);
      return fetch(input, {
        ...init, redirect: 'manual', signal: own ? AbortSignal.any([own, signal]) : signal,
      });
    },
    shouldFetchRootKey: false,
    shouldSyncTime: false,
    logToConsole: false,
  });
  // SDK の時刻合わせは使わない (shouldSyncTime は作るときの設定で、あとからの分は止まらない)。SDK 6.0.0 は、応答の
  // 時刻が手元の時計と 5 分を超えてずれると時刻を合わせて確かめ直すが、合わせる通信が失敗し続けると、期限のあとも
  // 終わらない。サーバーの時計は合っている前提で、ずれていたらその呼び出しを失敗にする。
  agent.syncTime = async () => { throw new Error('time sync is not used'); };
  return Actor.createActor<CooActor>(idlFactory, { agent, canisterId: canister.id });
}

// 質問と回答を canister に残さないよう、会話を消してから identity を返す。買い手は待たせず、失敗しても購入の結果は
// 変えない (消し残しは、同じ identity が次に使われるときの clear で消える)。reject しない。
async function clearAndReturn(canister: Canister, identity: number, unsettled: boolean): Promise<void> {
  try {
    await withDeadline(CLEANUP_DEADLINE_MS, async (signal) => {
      await (await connect(canister, identity, signal)).clear_conversation();
    });
    returnIdentity(identity, unsettled);
  } catch {
    returnIdentity(identity, true);
    console.warn('[openpay-x402] coo-icp conversation not cleared');
  }
}

export const cooIcpAdapter: Adapter = async ({ q }, keepAlive) => {
  const id = process.env.COO_CANISTER_ID;
  if (!id) throw new Error('COO_CANISTER_ID is not set');
  // canister は匿名の caller を受け付けない。
  const seed = process.env.IC_IDENTITY_SEED;
  if (!seed) throw new Error('IC_IDENTITY_SEED is not set');
  const canister = { id, seed };

  return withDeadline(DEADLINE_MS, async (signal) => {
    await acquireTurn(signal);
    // いま呼んでいる SDK の段階。SDK の例外は文面に遠隔の本文を含みうるので、段階の名前だけを残す。
    let step: 'agent_error' | 'clear_error' | 'send_error' = 'agent_error';
    let identity: number | undefined;
    // 送った呼び出しの結果が分からない (後から canister に届くことがある)。
    let unsettled = false;
    // 質問と回答が会話に残った、または残ったかもしれない。
    let saved = false;
    try {
      throwIfExpired(signal);
      identity = takeIdentity();
      const actor = await connect(canister, identity, signal);
      // 1 支払い = 独立した 1 問 1 答: 会話を空にし、その revision の続きとしてだけ送る。
      // 別のインスタンスが同じ identity を先に動かしていれば canister が Conflict / Busy / Cleared で
      // 断るので、他の買い手の質問が文脈に混ざることはない。
      step = 'clear_error';
      unsettled = true;
      const revision = await actor.clear_conversation();
      unsettled = false;
      // 期限を過ぎてから clear が返っても、もう送らない (502 になる要求で生成を始めない)。
      throwIfExpired(signal);
      const requestId = randomUUID();
      step = 'send_error';
      unsettled = true;
      saved = true;
      const result = await actor.send_message(requestId, revision, q);
      // Err は上流失敗として throw → route が settle せず 502 (未課金)。理由の本文は載せない。
      if (!('Ok' in result)) {
        const kind = Object.keys(result.Err)[0] as keyof typeof REFUSALS;
        if (kind !== 'InProgress') {
          // 断られた要求は何も残していない。ここで消すと、同じ identity を使う別の買い手の生成を止めてしまう。
          // InProgress だけは、SDK が送り直す前の自分の要求がまだ動いている (回答がこれから保存されうる)。
          unsettled = false;
          saved = false;
        }
        throw new UpstreamFailure(REFUSALS[kind], `coo-icp send_message returned ${kind}`);
      }
      unsettled = false;
      return { answer: result.Ok.reply };
    } catch (error) {
      // 期限で打ち切った失敗は、SDK の文面ではなく固定の文言にする。
      throwIfExpired(signal);
      throw error instanceof UpstreamFailure ? error : new UpstreamFailure(step, `coo-icp ${step}`);
    } finally {
      releaseTurn();
      if (identity !== undefined) {
        if (saved) {
          const cleanup = clearAndReturn(canister, identity, unsettled);
          keepAlive?.(cleanup);
        } else {
          returnIdentity(identity, unsettled);
        }
      }
    }
  });
};
