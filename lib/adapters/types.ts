// アダプタは 1 支払い分の入力 q を受け取り、JSON 化可能な値を返す。
// 失敗は throw で表現する (route 側が未課金のまま 502 に変換する)。
// 結果を返したあとも続く片付けがあれば、終わるまで処理を止めないよう keepAlive に渡す
// (keepAlive は throw しないこと。throw すると、結果が失われる)。
export type Adapter = (input: { q: string }, keepAlive?: (task: Promise<void>) => void) => Promise<unknown>;
