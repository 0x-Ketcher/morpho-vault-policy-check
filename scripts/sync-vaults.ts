/**
 * Generates config/sky-vaults.json: every Morpho vault, on every chain with a Prime rate-limit contract, that
 *   - a Prime agent can allocate to (a Prime rate-limit contract holds a deposit rate limit for it), or
 *   - a Prime agent holds shares in, or
 *   - a scheduled spell is about to onboard (config/vault-overrides.json, citing the spell proposal), or
 *   - Sky Money (Morpho's curator registry) owns or curates it and Morpho lists it (Skybase's own vaults).
 * Governance ownership, registry constants and Atlas mentions are recorded as sources but do not list a vault on their own.
 * The vault universe per chain: every vault Morpho lists, every vault the factories' creation events name where an
 * explorer serves them (Ethereum through Etherscan, Robinhood through its official node), and every address a public
 * source already names (registries, Atlas, Prime positions, the current list, pending spells) that the factory confirms.
 * Owner, curator and asset come from chain state. Sources: the Morpho API for listed vaults, positions and TVL; the
 * registries for RateLimits, ALM proxies and governance addresses; chain state for the rate limits; the Atlas and the
 * curator registry for the rest.
 * The file is rewritten only when membership, status or sources change; TVL and exposure are a snapshot that the
 * page refreshes live. `--check` exits 1 when membership changed.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { getAddress, type Abi } from "viem";
import { loadPolicy, loadProviders, loadLabels, loadEnv, p } from "../src/node/load.ts";
import { MorphoApi } from "../src/sources/morpho-api/client.ts";
import { rateLimitsAbi, vaultV2Abi, metaMorphoAbi, vaultV2FactoryAbi, metaMorphoFactoryAbi } from "../src/sources/onchain/abis.ts";
import { makeReader, ETHERSCAN_MORPHO_CHAINS } from "../src/pipeline.ts";
import { depositRateLimitKey, pauDepositRateLimitKey } from "../src/sources/onchain/vault.ts";

loadEnv();
const policy = loadPolicy(), providers = loadProviders(), labels = loadLabels(policy);
const api = new MorphoApi(providers.morphoApi);
const etherscanKey = process.env.ETHERSCAN_API_KEY;
// the same reader the pipeline uses: one public node per chain, Etherscan as failover when a key is present
const deps = { policy, providers, labels, api, etherscan: etherscanKey ? { base: providers.etherscan.api, apiKey: etherscanKey, chains: ETHERSCAN_MORPHO_CHAINS } : undefined };
const check = process.argv.includes("--check");
const reg = labels.data.registry?.entries ?? [];
// every chain that has a Prime rate-limit contract, Morpho vaults, and a configured provider; accepted chains first
const withRateLimits = [...new Set(reg.filter((e) => e.role === "almRateLimits").map((e) => e.chainId))];
const CHAINS = [...new Set([...policy.chains.accepted.map((c) => c.id), ...withRateLimits])].filter((c) => providers.morphoChains.ids.includes(c) && providers.chains[String(c)]?.rpc?.length);
const skipped = withRateLimits.filter((c) => !CHAINS.includes(c));
if (skipped.length) console.log(`chains with a Prime rate-limit contract but no Morpho vaults or no provider, skipped: ${skipped.join(", ")}`);
const chainName = (id: number) => providers.chains[String(id)]?.name ?? `chain ${id}`;

export interface SkyVault {
  address: string; chainId: number; chain: string; version: "v2" | "v1.1"; name: string; symbol: string; asset?: string; decimals?: number;
  prime: string; tvlUsd: number; exposureUsd: number; exposureByPrime: Record<string, number>;
  allocatable: { prime: string; contract: string; maxAmount: string; perDay: string }[];
  relations: string[]; sources: string[]; status: string;
}
type U = { address: string; chainId: number; version: "v2" | "v1.1"; name: string; symbol: string; asset?: string; assetAddress?: string; decimals?: number; tvlUsd: number; owner?: string; curator?: string; listed?: boolean };
type Reader = NonNullable<ReturnType<typeof makeReader>>;

const CREATE_V2 = "0x341ce009267aa0d78cc12b34155e223904a51ed49d144beb6eb8be87813edb4e"; // CreateVaultV2(address,address,bytes32,address): vault in topic 3
const CREATE_MM = "0xed8c95d05909b0f217f3e68171ef917df4b278d5addfe4dda888e90279be7d1d"; // CreateMetaMorpho(address,address,address,uint256,address,string,string,bytes32): vault in topic 1
const ROBINHOOD_NODE = "https://rpc.mainnet.chain.robinhood.com"; // serves logs over 10M-block windows; the public node refuses history
/** Vault addresses in a factory's creation events, or null when no source serves that chain's logs. */
async function creationEvents(chainId: number, factory: string, topic0: string, topicIndex: number): Promise<string[] | null> {
  const out: { topics: string[] }[] = [];
  if (chainId === 1 && etherscanKey) {
    for (let page = 1; page < 20; page++) {
      await new Promise((r) => setTimeout(r, 400)); // the key's plan allows 3 calls a second
      const r = (await (await fetch(`${providers.etherscan.api}?chainid=1&module=logs&action=getLogs&address=${factory}&topic0=${topic0}&fromBlock=0&toBlock=latest&page=${page}&offset=1000&apikey=${etherscanKey}`)).json()) as { result: { topics: string[] }[] | string };
      if (typeof r.result === "string") { if (/No records/i.test(r.result)) break; throw new Error(`Etherscan logs for factory ${factory}: ${r.result}`); }
      out.push(...r.result);
      if (r.result.length < 1000) break;
    }
  } else if (chainId === 4663) {
    const rpc = async (method: string, params: unknown[]) => { const r = (await (await fetch(ROBINHOOD_NODE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as { result?: any; error?: { message: string } }; if (r.error || r.result === undefined) throw new Error(`Robinhood node ${method}: ${r.error?.message ?? "no result"}`); return r.result; };
    const latest = parseInt(await rpc("eth_blockNumber", []), 16), step = 10_000_000;
    for (let from = 0; from <= latest; from += step) out.push(...(await rpc("eth_getLogs", [{ address: factory, topics: [topic0], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${Math.min(from + step - 1, latest).toString(16)}` }])));
  } else return null;
  return [...new Set(out.map((l) => l.topics[topicIndex]).filter(Boolean).map((t) => getAddress(`0x${t.slice(26)}`)))];
}

/** Every Morpho vault this run can see on a chain, with owner, curator and asset read on-chain. */
async function universe(chainId: number, reader: Reader, named: string[]): Promise<U[]> {
  const found = new Map<string, U>(); // lower address -> vault
  const factories = { v2: new Set<string>(), v1: new Set<string>() };
  const put = (address: string, version: "v2" | "v1.1", extra: Partial<U> = {}) => { const k = address.toLowerCase(); if (!found.has(k)) found.set(k, { address: getAddress(address), chainId, version, name: "", symbol: "", tvlUsd: 0, ...extra }); };
  // 1. vaults Morpho lists in its app, which also names the factories in use on this chain
  for (const version of ["v2", "v1.1"] as const) for (const v of await api.listedVaults(chainId, version)) {
    (version === "v2" ? factories.v2 : factories.v1).add(getAddress(v.factory_address));
    put(v.vault_address, version, { name: v.name, symbol: v.symbol, assetAddress: v.asset_address, owner: v.owner, curator: v.curator, listed: true });
  }
  const listed = found.size;
  // 2. every vault the factories created, where an explorer serves the logs
  let fromEvents = 0; let eventsServed = true;
  for (const [set, version, topic0, idx] of [[factories.v2, "v2", CREATE_V2, 3], [factories.v1, "v1.1", CREATE_MM, 1]] as const) for (const f of set) {
    const addrs = await creationEvents(chainId, f, topic0, idx);
    if (addrs === null) { eventsServed = false; continue; }
    for (const a of addrs) { if (!found.has(a.toLowerCase())) fromEvents++; put(a, version); }
  }
  // 3. addresses public sources already name, kept when a factory confirms the address is its vault
  const candidates = [...new Set(named.map((a) => a.toLowerCase()))].filter((a) => !found.has(a));
  const calls = candidates.flatMap((a) => [
    ...[...factories.v2].map((f) => ({ key: `${a}|v2|${f}`, address: f as `0x${string}`, abi: vaultV2FactoryAbi as Abi, functionName: "isVaultV2", args: [getAddress(a)] })),
    ...[...factories.v1].map((f) => ({ key: `${a}|v1.1|${f}`, address: f as `0x${string}`, abi: metaMorphoFactoryAbi as Abi, functionName: "isMetaMorpho", args: [getAddress(a)] })),
  ]);
  const conf = calls.length ? await reader.read(calls) : {};
  let fromNamed = 0;
  for (const c of calls) if (conf[c.key]?.ok && conf[c.key].value === true && !found.has(c.key.split("|")[0])) { put(c.key.split("|")[0], c.key.split("|")[1] as "v2" | "v1.1"); fromNamed++; }
  // owner, curator and asset of every vault Morpho does not list, from the vault itself
  const unlisted = [...found.values()].filter((u) => !u.listed);
  const reads = unlisted.flatMap((u) => (["owner", "curator", "asset"] as const).map((fn) => ({ key: `${u.address.toLowerCase()}|${fn}`, address: u.address as `0x${string}`, abi: (u.version === "v2" ? vaultV2Abi : metaMorphoAbi) as Abi, functionName: fn, args: [] })));
  const res = reads.length ? await reader.read(reads) : {};
  for (const u of unlisted) {
    const v = (fn: string) => { const r = res[`${u.address.toLowerCase()}|${fn}`]; return r?.ok ? (r.value as string) : undefined; };
    u.owner = v("owner"); u.curator = v("curator"); u.assetAddress = v("asset");
  }
  console.log(`  universe: ${found.size} vaults (${listed} Morpho-listed, ${fromEvents} more from factory creation events${eventsServed ? "" : " [no explorer serves this chain's creation events: unlisted vaults are covered only when a public source names them]"}, ${fromNamed} more named by public sources)`);
  return [...found.values()];
}

const vaults = new Map<string, SkyVault>();
const universeAll = new Map<string, U>();
const key = (c: number, a: string) => `${c}:${a.toLowerCase()}`;
const ensure = (u: U): SkyVault => {
  const k = key(u.chainId, u.address);
  if (!vaults.has(k)) vaults.set(k, { address: u.address, chainId: u.chainId, chain: chainName(u.chainId), version: u.version, name: u.name, symbol: u.symbol, asset: u.asset, decimals: u.decimals, prime: "", tvlUsd: Math.round(u.tvlUsd), exposureUsd: 0, exposureByPrime: {}, allocatable: [], relations: [], sources: [], status: "" });
  return vaults.get(k)!;
};
const add = (v: SkyVault, relation: string, source: string) => { if (!v.relations.includes(relation)) v.relations.push(relation); if (!v.sources.includes(source)) v.sources.push(source); };

const price = async (chainId: number, u: U) => (u.assetAddress ? await api.price(chainId, u.assetAddress) : undefined);
const decimalsOf = async (chainId: number, u: U) => u.decimals ?? (u.assetAddress ? (await api.token(chainId, u.assetAddress))?.decimals : undefined);
const atlasAddrs = (labels.data.atlas?.entries ?? []).map((e) => e.address);
const prevList = existsSync(p("config/sky-vaults.json")) ? (JSON.parse(readFileSync(p("config/sky-vaults.json"), "utf8")) as { groups: { vaults: { chainId: number; address: string }[] }[] }).groups.flatMap((g) => g.vaults) : [];
const pendingList = (existsSync(p("config/vault-overrides.json")) ? (JSON.parse(readFileSync(p("config/vault-overrides.json"), "utf8")) as { pending?: { chainId: number; address: string }[] }).pending ?? [] : []);

for (const chainId of CHAINS) {
  const reader = makeReader(deps, chainId);
  if (!reader) { console.log(`${chainName(chainId)}: no on-chain provider; skipped`); continue; }
  // Prime positions first: a vault a Prime holds is a candidate even when Morpho does not list it
  const positions: { prime: string; constant: string; vault: string; assets: string }[] = [];
  for (const pr of reg.filter((e) => e.role === "almProxy" && e.chainId === chainId)) {
    for (const version of ["v2", "v1.1"] as const) for (const x of await api.positions(pr.address, chainId, version)) positions.push({ prime: pr.prime, constant: pr.constant, vault: x.vault_address, assets: x.assets });
  }
  const named = [...reg.filter((e) => e.chainId === chainId).map((e) => e.address), ...atlasAddrs, ...prevList.filter((v) => v.chainId === chainId).map((v) => v.address), ...pendingList.filter((v) => v.chainId === chainId).map((v) => v.address), ...positions.map((x) => x.vault)];
  const all = await universe(chainId, reader, named);
  for (const u of all) universeAll.set(key(chainId, u.address), u);
  const byAddr = new Map(all.map((u) => [u.address.toLowerCase(), u]));
  console.log(`${chainName(chainId)}: ${all.length} Morpho vaults in the API universe`);
  // 1. allocatable: deposit rate limit on a Prime's RateLimits contract
  for (const rl of reg.filter((e) => e.role === "almRateLimits" && e.chainId === chainId)) {
    // two key forms are in use: the ALM contracts hash (prefix, vault); the Diamond PAU contracts hash (prefix, asset, vault)
    const calls = all.flatMap((u) => [
      { key: `${u.address.toLowerCase()}|alm`, address: rl.address as `0x${string}`, abi: rateLimitsAbi as Abi, functionName: "getRateLimitData", args: [depositRateLimitKey(u.address as `0x${string}`)] },
      ...(u.assetAddress ? [{ key: `${u.address.toLowerCase()}|pau`, address: rl.address as `0x${string}`, abi: rateLimitsAbi as Abi, functionName: "getRateLimitData", args: [pauDepositRateLimitKey(u.address as `0x${string}`, getAddress(u.assetAddress))] }] : []),
    ]);
    const res = await reader.read(calls);
    const failed = calls.filter((c) => !res[c.key]?.ok).length;
    if (failed > 0) throw new Error(`${chainName(chainId)} ${rl.prime} ${rl.constant}: ${failed} of ${calls.length} rate-limit reads failed via ${reader.primaryLabel}; a failed read is not "no rate limit", list not written`);
    let n = 0;
    for (const u of all) {
      const forms = [["alm", "LIMIT_4626_DEPOSIT key"], ["pau", "LIMIT_4626_DEPOSIT key in the Diamond PAU form (prefix, asset, vault)"]] as const;
      const hit = forms.map(([f, label]) => ({ label, d: res[`${u.address.toLowerCase()}|${f}`]?.value as { maxAmount: bigint; slope: bigint; lastUpdated: bigint } | undefined })).find((x) => x.d && x.d.maxAmount > 0n);
      if (!hit) continue; // never set, or set once and zeroed by a later spell (offboarded): the agent cannot deposit either way
      const d = hit.d!;
      const v = ensure(u); n++;
      v.allocatable.push({ prime: rl.prime, contract: rl.address, maxAmount: d.maxAmount.toString(), perDay: (d.slope * 86400n).toString() });
      add(v, "allocatable", `${rl.prime} ${rl.constant} (${rl.repo} ${rl.file} L${rl.line}) holds a ${hit.label} for this vault`);
    }
    console.log(`  ${rl.prime} ${rl.constant}: ${n} vaults allocatable (block ${reader.block} via ${reader.primaryLabel})`);
  }
  // 2. exposure: ALM proxy positions (Morpho API, in asset units; USD at Morpho's asset price)
  for (const x of positions) {
    const u = byAddr.get(x.vault.toLowerCase()); if (!u) continue;
    const dec = await decimalsOf(chainId, u), px = await price(chainId, u);
    const usd = dec === undefined || px === undefined ? 0 : (Number(x.assets) / 10 ** dec) * px;
    if (usd < 1) continue;
    const v = ensure(u);
    v.exposureByPrime[x.prime] = Math.round((v.exposureByPrime[x.prime] ?? 0) + usd);
    add(v, "exposure", `${x.prime} ${x.constant} holds a position (Morpho API)`);
  }
  // 3. governance and curation from the universe's own owner/curator fields
  const gov = new Map(reg.filter((e) => (e.role === "subproxy" || e.role === "executor") && e.chainId === chainId).map((e) => [e.address.toLowerCase(), e]));
  const cur = new Map(reg.filter((e) => e.role === "morphoCurator" && e.chainId === chainId).map((e) => [e.address.toLowerCase(), e]));
  for (const u of all) {
    const g = u.owner && gov.get(u.owner.toLowerCase()); if (g) add(ensure(u), "owner", `owned by ${g.prime} governance (${g.constant})`);
    const c = u.curator && cur.get(u.curator.toLowerCase()); if (c) add(ensure(u), "curator", `curated by ${c.prime}'s ${c.constant}`);
  }
  // 4. registry vault constants and Atlas token-address mentions
  for (const e of reg.filter((x) => x.role === "morphoVault" && x.chainId === chainId)) { const u = byAddr.get(e.address.toLowerCase()); if (u) add(ensure(u), "registry", `${e.prime} registry ${e.file} L${e.line} ${e.constant}`); }
  for (const m of labels.data.atlas?.entries ?? []) { if (m.roleHint !== "token") continue; const u = byAddr.get(m.address.toLowerCase()); if (u) add(ensure(u), "atlas", `Atlas ${m.article} (${m.prime ?? "?"})`); }
  // 5. Skybase: Sky Money in Morpho's curator registry
  const sky = new Set((labels.data.curators?.entries ?? []).filter((c) => /sky money/i.test(c.name)).flatMap((c) => c.addresses.filter((a) => a.chainId === chainId).map((a) => a.address.toLowerCase())));
  // and Morpho itself lists the vault in its app (the API's `listed` flag): Sky Money's address also sits on an abandoned
  // first deployment that Morpho never listed, which has no place in the picker
  for (const u of all) if ((u.owner && sky.has(u.owner.toLowerCase())) || (u.curator && sky.has(u.curator.toLowerCase()))) {
    if (!u.listed) { console.log(`  Skybase: Sky Money curates ${u.address} (${u.name}) but Morpho does not list it; skipped`); continue; }
    const v = ensure(u); v.prime = "Skybase"; add(v, u.owner && sky.has(u.owner.toLowerCase()) ? "owner" : "curator", "Sky Money in Morpho's curator registry (verified) owns or curates it, and Morpho lists it");
  }
}

// the one hand-maintained input: vaults a scheduled spell will onboard, each citing the proposal
type Pending = { chainId: number; address: string; prime: string; reason: string; source: string; date: string };
const pending = (existsSync(p("config/vault-overrides.json")) ? (JSON.parse(readFileSync(p("config/vault-overrides.json"), "utf8")) as { pending?: Pending[] }).pending ?? [] : []);
const universeByKey = new Map<string, U>();
for (const [k, v] of vaults) universeByKey.set(k, v as unknown as U);
for (const o of pending) {
  const k = key(o.chainId, o.address); const v = vaults.get(k);
  if (v && v.allocatable.length) { console.log(`override STALE: ${o.address} now holds a rate limit on-chain; delete its pending entry`); continue; }
  if (!v) {
    const u = universeAll.get(k);
    if (!u) { console.log(`override: pending vault ${o.address} is not a Morpho vault the API knows on chain ${o.chainId}; ignored`); continue; }
    const nv = ensure(u); nv.prime = o.prime; nv.relations.push("pending"); nv.sources.push(`pending: ${o.reason} (${o.source})`);
  } else { v.relations.push("pending"); v.sources.push(`pending: ${o.reason} (${o.source})`); }
}
// inclusion rule: allocatable, or a position, or pending, or a Skybase vault; nothing else
for (const [k, v] of [...vaults]) {
  const keep = v.allocatable.length > 0 || Object.values(v.exposureByPrime).some((x) => x >= 1) || v.relations.includes("pending") || v.prime === "Skybase";
  if (!keep) vaults.delete(k);
}

// name, symbol, asset and TVL of every listed vault, from the Morpho API's single-vault routes (they serve unlisted vaults too)
for (const v of vaults.values()) {
  const sel = `${v.chainId}:${v.address}`;
  const d = await api.get<{ data: { name: string; symbol: string; asset: { address: string; symbol: string; decimals: number } } }>(`/v0/${v.version === "v2" ? "vaults-v2" : "vaults-v1"}/${sel}`);
  if (!d) { console.log(`  ${v.address} on chain ${v.chainId}: the Morpho API does not index it; name and TVL left empty`); continue; }
  v.name = d.data.name; v.symbol = d.data.symbol; v.asset = d.data.asset.symbol; v.decimals = d.data.asset.decimals;
  const total = await api.totalAssets(v.address, v.chainId, v.version), px = await api.price(v.chainId, d.data.asset.address);
  v.tvlUsd = total && px !== undefined ? Math.round((Number(total) / 10 ** d.data.asset.decimals) * px) : 0;
}

// primary Prime, exposure total, status
for (const v of vaults.values()) {
  v.exposureUsd = Object.values(v.exposureByPrime).reduce((a, b) => a + b, 0);
  if (!v.prime) {
    const byExp = Object.entries(v.exposureByPrime).sort((a, b) => b[1] - a[1])[0]?.[0];
    const src = (rel: string) => v.sources.find((s) => s.startsWith(rel))?.split(" ")[0];
    v.prime = byExp ?? v.allocatable[0]?.prime ?? (v.sources.find((s) => s.startsWith("owned by "))?.split(" ")[2]) ?? src("Grove") ?? src("Spark") ?? src("Osero") ?? v.sources[0]?.split(" ")[0] ?? "unknown";
  }
  v.status = v.prime === "Skybase" ? "Skybase vault" : v.exposureUsd >= 1 ? "exposure" : v.allocatable.length ? "no position" : "pending spell";
}
const primes = [...new Set([...vaults.values()].map((v) => v.prime))].sort((a, b) => (a === "Skybase" ? 1 : b === "Skybase" ? -1 : 0) || [...vaults.values()].filter((v) => v.prime === b).reduce((s, v) => s + v.exposureUsd, 0) - [...vaults.values()].filter((v) => v.prime === a).reduce((s, v) => s + v.exposureUsd, 0));
const groups = primes.map((prime) => ({ prime, exposureUsd: [...vaults.values()].filter((v) => v.prime === prime).reduce((s, v) => s + v.exposureUsd, 0), vaults: [...vaults.values()].filter((v) => v.prime === prime).sort((a, b) => b.exposureUsd - a.exposureUsd || b.tvlUsd - a.tvlUsd) }));
const out = {
  note: "Generated by npm run sync:vaults. Membership, status and sources are what the update compares; tvlUsd and exposureUsd are a snapshot that the page refreshes live.",
  definition: "Listed when a Prime rate-limit contract holds a deposit rate limit for the vault (a Prime agent can allocate to it), a Prime agent holds shares in it, a scheduled spell is about to onboard it (cited in config/vault-overrides.json), or Sky Money (Morpho's curator registry) owns or curates it and Morpho lists it in its app. Governance ownership, registry constants and Atlas mentions are recorded as sources but do not list a vault on their own.",
  generatedAt: new Date().toISOString(), chains: CHAINS, count: vaults.size, groups,
};
const material = (o: any) => JSON.stringify((o.groups as any[]).map((g) => ({ prime: g.prime, vaults: g.vaults.map((v: any) => ({ a: v.address, c: v.chainId, s: v.status, r: v.relations, src: v.sources, al: v.allocatable.map((x: any) => x.prime + x.contract) })) })));
const prev = existsSync(p("config/sky-vaults.json")) ? JSON.parse(readFileSync(p("config/sky-vaults.json"), "utf8")) : null;
const changed = !prev || material(prev) !== material(out);
if (!check && (changed || !prev)) writeFileSync(p("config/sky-vaults.json"), JSON.stringify(out, null, 1) + "\n");
console.log(`\n${vaults.size} vaults in ${groups.length} groups: ${groups.map((g) => `${g.prime} ${g.vaults.length} ($${Math.round(g.exposureUsd / 1e6)}M exposure)`).join(", ")}`);
console.log(`config/sky-vaults.json: ${changed ? "CHANGED" : "unchanged (membership, status and sources identical)"}`);
if (check && changed) process.exit(1);
process.exit(changed ? 20 : 0);
