import type { Address, Hex } from "../../core/types.ts";

/**
 * Morpho's public REST Read API (https://api.morpho.org, keyless; the GraphQL API it replaces shuts down on
 * January 31, 2027). Every route is a GET; a vault is selected as "<chain_id>:<address>". Amounts are integer strings
 * in token units, `_wad` values are scaled by 1e18. Unlike the old API, the vault lists cover only the vaults Morpho
 * lists in its app; the single-vault routes serve every indexed vault, listed or not.
 */
export class MorphoApiError extends Error {}

export interface FoundVault {
  address: Address;
  chainId: number;
  network: string;
  version: "v2" | "v1.1";
  name?: string;
  symbol?: string;
}

export interface Token { address: string; symbol?: string; decimals?: number }
export interface Market { market_id: string; loan_token: string; collateral_token: string | null; oracle_address: string | null; irm_address: string | null; lltv_wad: string }
export interface Position { vault_address: string; chain_id: number; shares: string; assets: string }
export interface Curator { id: string; name: string; verified: boolean; addresses: { chainId: number; address: string }[] }
export interface ListedVault { vault_address: string; chain_id: number; name: string; symbol: string; asset_address: string; owner: string; curator: string; factory_address: string }

// Morpho's limits per IP: 750 requests a minute (blocked 10 minutes), and 834 in 10 minutes (blocked 7 days).
// One run stays under both: at most 8 requests a second and 600 in any 10 minutes, then it waits.
const PER_SECOND = 8, PER_TEN_MINUTES = 600;
const sent: number[] = []; // shared by every client in this process or page: the limit is per IP, not per client

export class MorphoApi {
  private readonly fetchImpl: typeof fetch;
  private readonly cache = new Map<string, Promise<unknown>>();
  constructor(private readonly url: string, fetchImpl?: typeof fetch) {
    // bind explicitly: calling window.fetch as a method of this object throws "Illegal invocation" in browsers
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async throttle(): Promise<void> {
    for (;;) {
      const now = Date.now();
      while (sent.length && now - sent[0] > 600_000) sent.shift();
      const lastSecond = sent.filter((t) => now - t < 1000).length;
      if (sent.length < PER_TEN_MINUTES && lastSecond < PER_SECOND) { sent.push(now); return; }
      const wait = sent.length >= PER_TEN_MINUTES ? 600_000 - (now - sent[0]) + 50 : 150;
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  /** GET a route; null on 404 (not indexed). Any other failure throws: a failed read is never "nothing there". */
  async get<T>(path: string): Promise<T | null> {
    await this.throttle();
    const res = await this.fetchImpl(`${this.url}${path}`, { headers: { accept: "application/json" } });
    if (res.status === 404) return null;
    if (res.status === 429) throw new MorphoApiError(`Morpho API rate limit reached (HTTP 429, retry after ${res.headers.get("retry-after") ?? "?"} s); stop and run again later`);
    if (!res.ok) throw new MorphoApiError(`HTTP ${res.status} on ${path}`);
    return (await res.json()) as T;
  }

  /** The same GET, memoised for the life of this client: tokens, prices and market parameters repeat across vaults. */
  private cached<T>(path: string): Promise<T | null> {
    if (!this.cache.has(path)) this.cache.set(path, this.get<T>(path).catch((e) => { this.cache.delete(path); throw e; }));
    return this.cache.get(path) as Promise<T | null>;
  }

  /** Every page of a list route. */
  async all<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | null = null;
    do {
      const sep = path.includes("?") ? "&" : "?";
      const r: { data: T[]; cursor?: string | null } | null = await this.get(`${path}${cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (!r) break;
      out.push(...r.data);
      cursor = r.cursor ?? null;
    } while (cursor);
    return out;
  }

  /** Chains Morpho indexes. */
  async chains(): Promise<{ id: number; network: string }[]> {
    const r = await this.cached<{ data: { chain_id: number; name: string }[] }>("/v0/chains");
    return (r?.data ?? []).map((c) => ({ id: c.chain_id, network: c.name }));
  }

  /** Chain-agnostic lookup over the given chains (default: every chain Morpho indexes): each chain where the address is a Vault V2 or a MetaMorpho vault. */
  async findVault(address: Address, chainIds?: number[]): Promise<FoundVault[]> {
    const chains = await this.chains();
    const ids = chainIds ?? chains.map((c) => c.id);
    const name = (id: number) => chains.find((c) => c.id === id)?.network ?? `chain ${id}`;
    const out: FoundVault[] = [];
    for (const id of ids) {
      const v2 = await this.get<{ data: { name: string; symbol: string } }>(`/v0/vaults-v2/${id}:${address}`);
      if (v2) { out.push({ address, chainId: id, network: name(id), version: "v2", name: v2.data.name, symbol: v2.data.symbol }); continue; }
      const v1 = await this.get<{ data: { name: string; symbol: string } }>(`/v0/vaults-v1/${id}:${address}`);
      if (v1) out.push({ address, chainId: id, network: name(id), version: "v1.1", name: v1.data.name, symbol: v1.data.symbol });
    }
    return out;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async vaultV2(address: Address, chainId: number): Promise<any> {
    const sel = `${chainId}:${address}`;
    const d = await this.get<{ data: unknown }>(`/v0/vaults-v2/${sel}`);
    if (!d) return null;
    const [allocations, sentinels, allocators, withdrawal, state] = await Promise.all([
      this.get<{ data: unknown }>(`/v0/vaults-v2/${sel}/allocations`),
      this.get<{ data: { role_address: string }[] }>(`/v0/vaults-v2/${sel}/sentinels`),
      this.get<{ data: { role_address: string }[] }>(`/v0/vaults-v2/${sel}/allocators`),
      this.get<{ data: unknown }>(`/v0/vaults-v2/${sel}/withdrawal-options`),
      this.get<{ data: unknown }>(`/v1/vaults-v2/${sel}/state`),
    ]);
    return { ...(d.data as object), allocations: allocations?.data, sentinels: sentinels?.data ?? [], allocators: allocators?.data ?? [], withdrawal: withdrawal?.data, state: state?.data };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async vaultV1(address: Address, chainId: number): Promise<any> {
    const sel = `${chainId}:${address}`;
    const d = await this.get<{ data: unknown }>(`/v0/vaults-v1/${sel}`);
    if (!d) return null;
    const [allocations, allocators, state] = await Promise.all([
      this.get<{ data: unknown }>(`/v0/vaults-v1/${sel}/allocations`),
      this.get<{ data: { role_address: string }[] }>(`/v0/vaults-v1/${sel}/allocators`),
      this.get<{ data: unknown }>(`/v0/vaults-v1/${sel}/state`),
    ]);
    return { ...(d.data as object), allocations: allocations?.data, allocators: allocators?.data ?? [], state: state?.data };
  }

  /** Total assets of a vault in its asset's units, from the state route. */
  async totalAssets(address: string, chainId: number, version: "v2" | "v1.1"): Promise<string | null> {
    const r = await this.get<{ data: { total_assets: string } }>(version === "v2" ? `/v1/vaults-v2/${chainId}:${address}/state` : `/v0/vaults-v1/${chainId}:${address}/state`);
    return r?.data.total_assets ?? null;
  }

  async market(chainId: number, id: string): Promise<Market | null> {
    return (await this.cached<{ data: Market }>(`/v0/blue/markets/${chainId}:${id}`))?.data ?? null;
  }

  async token(chainId: number, address: string): Promise<Token | null> {
    return (await this.cached<{ data: Token }>(`/v0/tokens/${chainId}:${address}`))?.data ?? null;
  }

  /** USD price of a token, or undefined when Morpho has none. */
  async price(chainId: number, address: string): Promise<number | undefined> {
    const r = await this.cached<{ data: { price: number | null } }>(`/v0/tokens/${chainId}:${address}/price`);
    return r?.data.price ?? undefined;
  }

  /** Every vault position of a user on a chain, in vault-asset units. */
  async positions(user: string, chainId: number, version: "v2" | "v1.1"): Promise<Position[]> {
    return this.all<Position>(`/v0/${version === "v2" ? "vaults-v2" : "vaults-v1"}/users/${user}/positions?chain_ids=${chainId}&limit=100`);
  }

  /** Position of a user in one vault, in vault-asset units. Returns null when the API has no position. */
  async position(user: Address, vault: Address, chainId: number, version: "v2" | "v1.1"): Promise<{ shares: string; assets: string } | null> {
    const r = await this.all<Position>(`/v0/${version === "v2" ? "vaults-v2" : "vaults-v1"}/users/${user}/positions?chain_ids=${chainId}&vault_addresses=${vault}&active_only=false&limit=100`);
    const p = r.find((x) => x.vault_address.toLowerCase() === vault.toLowerCase());
    return p ? { shares: p.shares, assets: p.assets } : null;
  }

  /** The vaults Morpho lists in its app on a chain (unlisted vaults are not in these lists). */
  async listedVaults(chainId: number, version: "v2" | "v1.1"): Promise<ListedVault[]> {
    return this.all<ListedVault>(`/v0/${version === "v2" ? "vaults-v2" : "vaults-v1"}?chain_ids=${chainId}&limit=1000`);
  }

  /** Morpho's public curator registry: curator name -> addresses per chain. */
  async curators(): Promise<Curator[]> {
    const r = await this.all<{ curator_id: string; name: string; verified: boolean; addresses: { chain_id: number; curator_address: string }[] }>("/v0/curators?limit=1000");
    return r.map((c) => ({ id: c.curator_id, name: c.name, verified: c.verified, addresses: c.addresses.map((a) => ({ chainId: a.chain_id, address: a.curator_address })) }));
  }
}

export type { Hex };
