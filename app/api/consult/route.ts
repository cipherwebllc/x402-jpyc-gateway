import { after } from 'next/server';

import { consult, consultHead } from '@/lib/purchase';

export const runtime = 'nodejs';
// fetchCache は足さないこと。'force-cache' などにすると、Next.js が上流の応答 (買い手の回答) も保存の対象にする。
export const dynamic = 'force-dynamic';
// 1 回の購入でいちばん長くかかるのは、出品と USDC の条件の取得 (1 回 6 秒まで。USDC は、待つあいだに relay の 409 で
// 取り直しになると 2 回で 12 秒) 18 秒、verify 35 秒 (+ relay の 409 のあとの取り直し 12 秒)、上流 125 秒、settle 60 秒
// (+ 12 秒) のおよそ 260 秒。JPYC で settle が進行中・不明のときは、決済の状態の問い合わせが最大 50 秒足されて
// (settle の終わりから 30 秒以内に始め、1 回 20 秒で打ち切る) およそ 290 秒。
// 問い合わせは要求の開始から 270 秒を過ぎたら始めないので、290 秒ほどで終わる。途中で打ち切られないよう 300 秒にする。
// (Arc は verify のあと 15 分以内に settle を始めないと relay が断るが、260 秒ならその前に終わる。)
// 上流の片付け (coo-icp の会話を消す) は回答と同時に始めて 15 秒で打ち切るので、決済を待つあいだか、上流が時間切れに
// なった要求の応答のあとに終わる。after で待つ時間も 300 秒に含まれるが、いちばん遅くても 250 秒ほどで終わる。
export const maxDuration = 300;

export function GET(request: Request): Promise<Response> {
  return consult(request, after);
}

// HEAD を書かないと Next が GET を代わりに動かし、支払いつきの HEAD で verify・上流・settle まで進む。
export function HEAD(request: Request): Promise<Response> {
  return consultHead(request);
}
