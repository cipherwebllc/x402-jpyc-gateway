// アダプタの名前ごとの、設定がそろっているかと /openapi.json に載せる 200 の応答の schema。
// アダプタ本体 (coo-icp.ts / http.ts) は import しない。/openapi.json に ICP の SDK を読み込ませないため。

type CatalogEntry = {
  // 動かせない設定なら、その理由 (固定の言葉・値は入れない)。呼ぶたびに env を読む。値の形は、アダプタ自身が
  // 受け付ける形より厳しくしない (URL は絶対 URL で http(s) かだけ)。
  problem(): string | null;
  // 上流が受け付ける q の上限 (UTF-8 の byte 数)。超える q は verify の前に断る。
  maxInputBytes?: number;
  outputSchema: Record<string, unknown>;
};

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

// Map にするのは、ADAPTER=toString のような値で Object.prototype の中身を拾わないため。
const CATALOG = new Map<string, CatalogEntry>([
  ['coo-icp', {
    problem() {
      if (!process.env.COO_CANISTER_ID) return 'COO_CANISTER_ID is not set';
      if (!process.env.IC_IDENTITY_SEED) return 'IC_IDENTITY_SEED is not set';
      const host = process.env.IC_HOST;
      if (host && !isHttpUrl(host)) return 'IC_HOST must be an absolute HTTP(S) URL';
      return null;
    },
    // canister の send_message は content を 4000 byte (UTF-8) まで受け付ける (coo-icp の limits.rs)。
    maxInputBytes: 4000,
    outputSchema: {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
    },
  }],
  ['http', {
    problem() {
      const upstream = process.env.UPSTREAM_URL;
      if (!upstream) return 'UPSTREAM_URL is not set';
      if (!isHttpUrl(upstream)) return 'UPSTREAM_URL must be an absolute HTTP(S) URL';
      return null;
    },
    // 上流の JSON をそのまま返すので、形を決められない。
    outputSchema: { description: 'JSON returned by the upstream API, relayed as is' },
  }],
]);

/** env ADAPTER の値。未設定なら coo-icp。 */
export function selectedAdapterName(): string {
  return process.env.ADAPTER || 'coo-icp';
}

/** 選んだアダプタが動かせない設定なら、その理由 (ADAPTER が不明・必要な env がない・URL の形が違う)。 */
export function adapterProblem(): string | null {
  const entry = CATALOG.get(selectedAdapterName());
  return entry ? entry.problem() : 'unknown ADAPTER';
}

/** 選んだアダプタが受け付ける q の上限 (UTF-8 の byte 数)。上限がなければ undefined。 */
export function selectedAdapterMaxInputBytes(): number | undefined {
  return CATALOG.get(selectedAdapterName())?.maxInputBytes;
}

/**
 * 選んだアダプタが動く設定のときだけ、その応答の schema を返す (動かせない設定なら null)。
 * 呼ぶたびに複製を返し、文書を書き換えられても次の文書に残らないようにする。
 */
export function selectedAdapterSchema(): Record<string, unknown> | null {
  const entry = CATALOG.get(selectedAdapterName());
  return entry && entry.problem() === null ? structuredClone(entry.outputSchema) : null;
}
