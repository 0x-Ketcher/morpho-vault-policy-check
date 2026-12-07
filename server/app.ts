/**
 * Production server: serves the built page behind a login and exposes one proxy route that holds the Etherscan key.
 * The page never sees the key. The route forwards only the four read-only calls the page makes, with every
 * parameter checked (etherscan-proxy.ts), answers signed-in visitors from the page's own origin only, and
 * rate-limits per client address. Without CHECKER_PASSWORD the page is open but the proxy is off, so the key
 * cannot be spent by anonymous callers.
 */
import express, { type Request, type Response } from "express";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clientOf, loginGate, Throttle } from "./login-gate.js";
import { upstreamQuery } from "./etherscan-proxy.js";

const root = process.cwd();
export const DIST = join(root, "dist");

function sameOrigin(req: Request): boolean {
  const origin = req.get("origin") ?? (req.get("referer") ? new URL(req.get("referer")!).origin : undefined);
  if (!origin) return true; // same-origin fetches from the page carry no Origin on GET in most browsers
  const host = req.get("x-forwarded-host") ?? req.get("host");
  try { return new URL(origin).host === host; } catch { return false; }
}

export function createApp(opts: { key?: string; password: string; etherscan?: string; limit?: number; dist?: string; throttle?: Throttle; fetchImpl?: typeof fetch }) {
  const { key, password } = opts;
  const ETHERSCAN = opts.etherscan ?? process.env.ETHERSCAN_API ?? "https://api.etherscan.io/v2/api";
  const LIMIT = opts.limit ?? Number(process.env.PROXY_RPM ?? 120); // requests per minute per client
  const dist = opts.dist ?? DIST;
  const f = opts.fetchImpl ?? fetch;
  const proxyOn = !!key && !!password;
  const buckets = new Map<string, { start: number; n: number }>();
  const limited = (ip: string): boolean => {
    const now = Date.now();
    const b = buckets.get(ip);
    if (!b || now - b.start > 60_000) { buckets.set(ip, { start: now, n: 1 }); return false; }
    b.n++;
    return b.n > LIMIT;
  };

  const app = express();
  app.disable("x-powered-by");
  app.use("/login", express.urlencoded({ extended: false, limit: "4kb" }));
  app.use(loginGate({ password, throttle: opts.throttle }));

  app.get("/api/health", (_req, res) => { res.json({ ok: true, etherscan: proxyOn }); });

  // the methodology page: README plus the checks and sources documents, served as plain text from the repository itself
  app.get("/methodology", (_req, res) => {
    const parts = ["README.md", "docs/POLICY_MAPPING.md"].filter((f) => existsSync(join(root, f))).map((f) => `# ${f}\n\n${readFileSync(join(root, f), "utf8")}`);
    res.type("text/plain; charset=utf-8").send(parts.join("\n\n\n"));
  });

  app.get("/api/etherscan", async (req: Request, res: Response) => {
    if (!proxyOn) { res.status(503).json({ error: "Etherscan fallback is not configured on this server" }); return; }
    if (!sameOrigin(req)) { res.status(403).json({ error: "cross-origin use of the proxy is not allowed" }); return; }
    if (limited(clientOf(req))) { res.status(429).json({ error: "rate limit exceeded" }); return; }
    const checked = upstreamQuery(req.query as Record<string, unknown>);
    if ("error" in checked) { res.status(400).json({ error: checked.error }); return; }
    checked.query.set("apikey", key!);
    try {
      const upstream = await f(`${ETHERSCAN}?${checked.query.toString()}`, { signal: AbortSignal.timeout(20_000) });
      const body = await upstream.text();
      res.status(upstream.status).type("application/json").send(body);
    } catch {
      res.status(502).json({ error: "upstream error" });
    }
  });

  if (existsSync(dist)) {
    // hashed assets can be cached for a long time; index.html must always be revalidated or a redeploy is invisible to returning visitors
    app.use(express.static(dist, { index: false, setHeaders: (res, path) => { res.setHeader("Cache-Control", path.endsWith(".html") ? "no-cache" : "private, max-age=31536000, immutable"); } }));
    app.get(/^(?!\/api\/).*/, (_req, res) => { res.setHeader("Cache-Control", "no-cache"); res.sendFile(join(dist, "index.html")); });
  } else {
    app.get("/", (_req, res) => { res.type("text/plain").send("page not built: run npm run build"); });
  }
  return app;
}
