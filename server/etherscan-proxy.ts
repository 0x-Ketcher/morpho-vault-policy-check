/**
 * What the Etherscan proxy route may forward: exactly the four calls the page's Etherscan transport makes
 * (src/sources/etherscan/transport.ts), on the chains the page uses Etherscan for (ETHERSCAN_MORPHO_CHAINS in
 * src/pipeline.ts; a test keeps the two lists equal). Every parameter is checked against its expected shape and
 * the upstream query is rebuilt from the checked values only; anything else is refused.
 */
export const CHAINS = new Set(["1", "8453", "10", "130", "137", "143", "480", "988", "999", "42161", "747474"]);

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DATA = /^0x(?:[0-9a-fA-F]{2}){0,16384}$/;
const TAG = /^(?:latest|earliest|pending|safe|finalized|0x[0-9a-fA-F]{1,16})$/;
const BOOL = /^(?:true|false)$/;

const ACTIONS: Record<string, Record<string, RegExp>> = {
  eth_blockNumber: {},
  eth_getBlockByNumber: { tag: TAG, boolean: BOOL },
  eth_call: { to: ADDRESS, data: DATA, tag: TAG },
  eth_getCode: { address: ADDRESS, tag: TAG },
};

/** The checked upstream query (without the key), or the reason the request is refused. */
export function upstreamQuery(query: Record<string, unknown>): { query: URLSearchParams } | { error: string } {
  const str = (k: string) => (typeof query[k] === "string" ? (query[k] as string) : undefined);
  const chainid = str("chainid"), mod = str("module"), action = str("action");
  if (!chainid || !CHAINS.has(chainid)) return { error: "chain not allowed" };
  if (mod !== "proxy" || !action || !Object.hasOwn(ACTIONS, action)) return { error: "call not allowed" };
  const params = ACTIONS[action];
  for (const k of Object.keys(query)) if (!["chainid", "module", "action", ...Object.keys(params)].includes(k)) return { error: `parameter not allowed: ${k.slice(0, 40)}` };
  const out = new URLSearchParams({ chainid, module: "proxy", action });
  for (const [k, shape] of Object.entries(params)) {
    const v = str(k);
    if (v === undefined || !shape.test(v)) return { error: `bad or missing parameter: ${k}` };
    out.set(k, v);
  }
  return { query: out };
}
