import { getAddress } from "viem";
import type { Address, Hex, VaultSnapshot, VaultVersion, SafeInfo, MarketInfo, AdapterInfo } from "../../core/types.ts";
import { MorphoApi } from "./client.ts";
import { fetchSafe } from "../safe/service.ts";
import { selectorOf } from "../onchain/abis.ts";
import type { LabelBook } from "../labels/index.ts";
import type { TimelockPolicy } from "../onchain/vault.ts";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;

/** Method B: the Morpho API for vault state, the Safe Transaction Service for Safe structure. */
export async function buildApiSnapshot(api: MorphoApi, safeBase: string | undefined, vault: Address, chainId: number, version: VaultVersion, labels: LabelBook, tl: TimelockPolicy): Promise<VaultSnapshot> {
  const notes: string[] = [];
  const snap: VaultSnapshot = {
    source: "api", address: vault, chainId, version, asset: { address: ZERO }, owner: ZERO, curator: ZERO, guardian: null,
    sentinels: [], allocators: [], adapters: [], markets: [], timelocks: {}, fees: {}, exposure: [], safes: {},
    meta: { fetchedAt: new Date().toISOString(), providers: [api["url"] as string], notes },
  };
  if (version === "v2") await fillV2(api, vault, chainId, snap, tl, notes);
  else await fillV1(api, vault, chainId, snap, notes);

  // Sky exposure via API positions of every labeled Prime ALM proxy on this chain
  const price = await api.price(chainId, snap.asset.address);
  for (const p of labels.byRole("almProxy", chainId)) {
    const pos = await api.position(p.address as Address, vault, chainId, version);
    const assets = pos?.assets ?? "0";
    snap.exposure.push({ prime: p.prime, almProxy: p.address as Address, almProxyLabel: p.constant, shares: pos?.shares ?? "0", assets, assetsUsd: usd(assets, snap.asset.decimals, price) ?? 0 });
  }
  notes.push("Rate limits (Allocation System onboarding) have no Morpho API equivalent; that value is on-chain only.");

  // Safe structure via the Safe Transaction Service, one level of nesting
  const roleAddrs = [...new Set([snap.owner, snap.curator, snap.guardian ?? ZERO, ...snap.sentinels, ...snap.allocators].filter((a) => a && a !== ZERO))] as Address[];
  const level1 = await safeLevel(safeBase, roleAddrs, notes);
  const nested = [...new Set(Object.values(level1).flatMap((s) => (s.isSafe ? s.owners ?? [] : [])))].filter((a) => !level1[a.toLowerCase()]);
  const level2 = await safeLevel(safeBase, nested, notes);
  for (const s of Object.values(level1)) {
    if (!s.isSafe) continue;
    s.ownerSafes = {};
    for (const o of s.owners ?? []) { const n = level2[o.toLowerCase()] ?? level1[o.toLowerCase()]; if (n) s.ownerSafes[o.toLowerCase()] = n; }
  }
  snap.safes = { ...level2, ...level1 };
  return snap;
}

async function safeLevel(safeBase: string | undefined, addrs: Address[], notes: string[]): Promise<Record<string, SafeInfo>> {
  const out: Record<string, SafeInfo> = {};
  for (const a of addrs) {
    const r = await fetchSafe(safeBase, a);
    if (r === "unavailable") { out[a.toLowerCase()] = { address: a, isContract: false, isSafe: false, unavailable: true, source: "safe-service" }; if (!notes.includes("Safe Transaction Service unavailable for this chain; Safe structure is on-chain only in this run")) notes.push("Safe Transaction Service unavailable for this chain; Safe structure is on-chain only in this run"); continue; }
    if (r === null) { out[a.toLowerCase()] = { address: a, isContract: false, isSafe: false, source: "safe-service" }; continue; }
    out[a.toLowerCase()] = { address: a, isContract: true, isSafe: true, owners: r.owners.map((o) => getAddress(o)), threshold: r.threshold, version: r.version, source: "safe-service" };
  }
  return out;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fillV2(api: MorphoApi, vault: Address, chainId: number, snap: VaultSnapshot, tl: TimelockPolicy, notes: string[]) {
  const d = await api.vaultV2(vault, chainId);
  if (!d) throw new Error("Morpho API has no Vault V2 at this address on this chain");
  const dec = Number(d.asset?.decimals ?? 0);
  const price = await api.price(chainId, d.asset.address);
  snap.name = d.name; snap.symbol = d.symbol;
  snap.asset = { address: getAddress(d.asset.address), symbol: d.asset.symbol, decimals: dec };
  snap.factory = d.factory_address ? getAddress(d.factory_address) : undefined;
  snap.factoryVerified = d.factory_address ? true : null;
  notes.push("The Morpho API only indexes vaults deployed by the official factories, so being listed here counts as the API-side factory confirmation.");
  snap.owner = addr(d.owner); snap.curator = addr(d.curator);
  snap.sentinels = (d.sentinels ?? []).map((s: { role_address: string }) => getAddress(s.role_address));
  snap.allocators = (d.allocators ?? []).map((a: { role_address: string }) => getAddress(a.role_address));
  // the API names each timelocked function; the policy table gives its signature and selector
  const sigByName = new Map<string, string>();
  for (const f of [...tl.vault, ...tl.informational]) { const n = f.function.split("(")[0]; if (!sigByName.has(n)) sigByName.set(n, f.function); }
  const abdicatedByName = new Map<string, boolean>();
  for (const t of d.governance?.timelocks ?? []) {
    const sig = sigByName.get(t.function_name);
    abdicatedByName.set(t.function_name, !!t.is_abdicated);
    if (!sig) continue; // a function the policy does not list, such as decreaseTimelock
    snap.timelocks[sig] = { selector: selectorOf(sig) as Hex, seconds: Number(t.timelock_seconds), abdicated: !!t.is_abdicated };
  }
  if (!d.governance) notes.push("The Morpho API returned no timelocks for this vault (served from its RPC fallback); timelocks are on-chain only in this run.");
  snap.fees = { performanceFee: wad(d.performance_fee_wad), managementFee: wad(d.management_fee_wad), performanceFeeRecipient: addr(d.performance_fee_recipient), managementFeeRecipient: addr(d.management_fee_recipient) }; // an unset recipient is null here, the zero address on-chain
  // a gate address is null when unset; its abdication is the abdication of the function that sets it
  snap.gates = {};
  for (const [g, key] of [["receiveSharesGate", "receive_shares"], ["sendSharesGate", "send_shares"], ["receiveAssetsGate", "receive_assets"], ["sendAssetsGate", "send_assets"]] as const) {
    if (d.gates) snap.gates[g] = { address: addr(d.gates[key]), abdicated: abdicatedByName.get(`set${g[0].toUpperCase()}${g.slice(1)}`) ?? false };
  }
  snap.totalAssets = d.state?.total_assets != null ? String(d.state.total_assets) : undefined;
  snap.totalAssetsUsd = usd(d.state?.total_assets, dec, price); snap.idleAssetsUsd = usd(d.state?.idle_assets, dec, price);
  const penalty = new Map<string, string>((d.withdrawal?.adapter_penalties ?? []).map((x: { adapter_address: string; penalty_rate_wad: string }) => [x.adapter_address.toLowerCase(), String(x.penalty_rate_wad)]));
  const adapters: AdapterInfo[] = [];
  const markets: MarketInfo[] = [];
  for (const al of d.allocations?.allocations ?? []) {
    const adapterAddr = getAddress(al.adapter_address);
    const ad: AdapterInfo = { address: adapterAddr, type: al.adapter_kind, markets: [], forceDeallocatePenalty: penalty.get(adapterAddr.toLowerCase()) };
    adapters.push(ad);
    for (const cap of al.caps ?? []) {
      if (cap.cap_type === "adapter") { ad.assetsUsd = usd(cap.allocated_assets, dec, price); continue; }
      if (cap.cap_type !== "market_v1" || !cap.market_id) continue;
      const id = cap.market_id as Hex;
      if (!ad.markets.includes(id)) ad.markets.push(id);
      const m = await api.market(chainId, id);
      const alloc = String(cap.allocated_assets ?? "0");
      markets.push({
        id, loanToken: addr(m?.loan_token), collateralToken: nonZero(m?.collateral_token), oracle: nonZero(m?.oracle_address), irm: nonZero(m?.irm_address),
        lltv: Number(m?.lltv_wad ?? 0) / 1e18, collateralSymbol: m?.collateral_token ? (await api.token(chainId, m.collateral_token))?.symbol : undefined, loanSymbol: snap.asset.symbol,
        supplyAssets: alloc, supplyAssetsUsd: usd(alloc, dec, price),
        cap: { absolute: cap.absolute_cap != null ? String(cap.absolute_cap) : undefined, relative: cap.relative_cap_wad != null ? String(cap.relative_cap_wad) : undefined },
        allocation: alloc, adapter: adapterAddr,
      });
    }
  }
  notes.push("Adapter-level timelocks have no Morpho API field; they are on-chain only.");
  snap.adapters = adapters; snap.markets = markets;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fillV1(api: MorphoApi, vault: Address, chainId: number, snap: VaultSnapshot, notes: string[]) {
  const d = await api.vaultV1(vault, chainId);
  if (!d) throw new Error("Morpho API has no MetaMorpho vault at this address on this chain");
  const dec = Number(d.asset?.decimals ?? 0);
  const price = await api.price(chainId, d.asset.address);
  snap.name = d.name; snap.symbol = d.symbol;
  snap.asset = { address: getAddress(d.asset.address), symbol: d.asset.symbol, decimals: dec };
  snap.factory = d.factory_address ? getAddress(d.factory_address) : undefined; snap.factoryVerified = d.factory_address ? true : null;
  notes.push("The Morpho API only indexes vaults deployed by the official factories, so being listed here counts as the API-side factory confirmation.");
  snap.owner = addr(d.owner); snap.curator = addr(d.curator); snap.guardian = addr(d.guardian);
  snap.timelockV1 = Number(d.timelock_seconds ?? 0);
  snap.fees = { feeV1: wad(d.fee_wad), feeRecipientV1: addr(d.fee_recipient), skimRecipient: addr(d.skim_recipient) };
  snap.allocators = (d.allocators ?? []).map((a: { role_address: string }) => getAddress(a.role_address));
  snap.totalAssets = d.state?.total_assets != null ? String(d.state.total_assets) : undefined; snap.totalAssetsUsd = usd(d.state?.total_assets, dec, price);
  const markets: MarketInfo[] = [];
  for (const al of d.allocations?.allocations ?? []) {
    const m = await api.market(chainId, al.market_id);
    const supply = String(al.supply_assets ?? "0"), cap = al.supply_cap != null ? String(al.supply_cap) : undefined;
    markets.push({
      id: al.market_id as Hex, loanToken: addr(m?.loan_token), collateralToken: nonZero(m?.collateral_token), oracle: nonZero(m?.oracle_address), irm: nonZero(m?.irm_address),
      lltv: Number(m?.lltv_wad ?? 0) / 1e18, collateralSymbol: m?.collateral_token ? (await api.token(chainId, m.collateral_token))?.symbol : undefined, loanSymbol: snap.asset.symbol,
      supplyAssets: supply, supplyAssetsUsd: usd(supply, dec, price),
      cap: { supplyCap: cap, supplyCapUsd: usd(cap, dec, price), enabled: cap != null && cap !== "0" },
    });
  }
  snap.markets = markets;
  if (snap.allocators.length === 0) notes.push("The API lists no allocators for this v1.1 vault.");
}

const addr = (a: string | null | undefined): Address => (a ? getAddress(a) : ZERO);
const nonZero = (a: string | null | undefined): Address | null => (a && a.toLowerCase() !== ZERO ? getAddress(a) : null);
/** A WAD-scaled fee as a fraction; the API returns null for a fee that was never set, which reads 0 on-chain. */
const wad = (x: string | null | undefined): number => (x == null ? 0 : Number(BigInt(x)) / 1e18);
/** Raw token units to USD with Morpho's price; undefined when either is missing. */
const usd = (raw: string | number | null | undefined, decimals: number | undefined, price: number | undefined): number | undefined =>
  raw == null || price === undefined || decimals === undefined ? undefined : (Number(raw) / 10 ** decimals) * price;
