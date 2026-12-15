import { providers, labels } from "./data.ts";
import type { SkyVault } from "./data.ts";
import { MorphoApi } from "../sources/morpho-api/client.ts";

type Group = { prime: string; exposureUsd: number; vaults: SkyVault[] };
const api = new MorphoApi(providers.morphoApi);
const CACHE_KEY = "vault-numbers-v1", TTL = 10 * 60_000; // Morpho limits calls per IP: one refresh per ten minutes per browser

type Numbers = { tvl: Record<string, number>; exposure: Record<string, Record<string, number>> };
const vkey = (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`;

/** TVL per vault and Prime exposure per vault, in USD at Morpho's asset prices. */
async function readNumbers(all: SkyVault[]): Promise<Numbers> {
  const tvl: Record<string, number> = {}, exposure: Record<string, Record<string, number>> = {};
  const usdPerUnit = new Map<string, number>(); // vault key -> USD per raw asset unit
  for (const v of all) {
    const sel = `${v.chainId}:${v.address}`;
    const d = await api.get<{ data: { asset: { address: string; decimals: number } } }>(`/v0/${v.version === "v2" ? "vaults-v2" : "vaults-v1"}/${sel}`);
    if (!d) continue;
    const px = await api.price(v.chainId, d.data.asset.address);
    const total = await api.totalAssets(v.address, v.chainId, v.version === "v2" ? "v2" : "v1.1");
    if (px === undefined) continue;
    const unit = px / 10 ** d.data.asset.decimals;
    usdPerUnit.set(vkey(v.chainId, v.address), unit);
    if (total) tvl[vkey(v.chainId, v.address)] = Number(total) * unit;
  }
  // positions of every Prime ALM proxy on a chain that carries listed vaults, only in the vault versions listed there
  const versionsByChain = new Map<number, Set<string>>();
  for (const v of all) (versionsByChain.get(v.chainId) ?? versionsByChain.set(v.chainId, new Set()).get(v.chainId)!).add(v.version);
  const proxies = (labels.data.registry?.entries ?? []).filter((e) => e.role === "almProxy" && versionsByChain.has(e.chainId));
  for (const p of proxies) for (const version of versionsByChain.get(p.chainId)!) {
    for (const x of await api.positions(p.address, p.chainId, version === "v2" ? "v2" : "v1.1")) {
      const k = vkey(p.chainId, x.vault_address), unit = usdPerUnit.get(k);
      if (unit === undefined) continue;
      const e = (exposure[k] ??= {});
      e[p.prime] = (e[p.prime] ?? 0) + Number(x.assets) * unit;
    }
  }
  return { tvl, exposure };
}

/** Refreshes TVL and Prime exposure for the listed vaults from the Morpho API, keeping the committed snapshot as the fallback. */
export async function refreshVaultNumbers(groups: Group[]): Promise<Group[]> {
  const all = groups.flatMap((g) => g.vaults);
  let n: Numbers | null = null;
  try { const c = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null") as { at: number; n: Numbers } | null; if (c && Date.now() - c.at < TTL) n = c.n; } catch { /* no storage */ }
  if (!n) {
    n = await readNumbers(all);
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), n })); } catch { /* no storage */ }
  }
  const { tvl, exposure } = n;
  const anyExposure = Object.keys(exposure).length > 0;
  const fresh = groups.map((g) => ({
    ...g,
    vaults: g.vaults.map((v) => {
      const k = vkey(v.chainId, v.address);
      const byPrime = Object.fromEntries(Object.entries(exposure[k] ?? {}).map(([pr, x]) => [pr, Math.round(x)]));
      const exp = Object.values(byPrime).reduce((s, x) => s + x, 0);
      return { ...v, tvlUsd: tvl[k] ?? v.tvlUsd, exposureUsd: anyExposure ? exp : v.exposureUsd, exposureByPrime: anyExposure ? byPrime : v.exposureByPrime };
    }).sort((a, b) => (g.prime === "Skybase" ? b.tvlUsd - a.tvlUsd : b.exposureUsd - a.exposureUsd || b.tvlUsd - a.tvlUsd)),
  }));
  for (const g of fresh) g.exposureUsd = g.vaults.reduce((s, v) => s + v.exposureUsd, 0);
  return fresh.sort((a, b) => (a.prime === "Skybase" ? 1 : b.prime === "Skybase" ? -1 : b.exposureUsd - a.exposureUsd));
}
