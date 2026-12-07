/**
 * Login gate: with CHECKER_PASSWORD set, the page, its assets, /methodology and the Etherscan proxy are for
 * signed-in visitors only; anyone else gets the sign-in page (or a 401 on /api/). The session cookie is an HMAC
 * of a fixed label keyed by the password, so changing the password signs everyone out. Basic auth with the
 * password also works for scripts. Failed sign-ins are throttled per client: 10 in 10 minutes locks it out.
 * Open without a session: /api/health (Railway's health check), /login, /logout.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export const COOKIE = "checker_session";
const MAX_AGE = 30 * 86400;
const OPEN = new Set(["/api/health", "/login", "/logout"]);

const digest = (v: string) => createHash("sha256").update(v).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export function sessionToken(password: string): string {
  return createHmac("sha256", password).update("morpho-vault-policy-check:v1").digest("hex");
}

function cookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return out;
}

export function authorized(headers: { cookie?: string; authorization?: string }, password: string): boolean {
  if (!password) return false;
  const token = cookies(headers.cookie).get(COOKIE);
  if (token && same(token, sessionToken(password))) return true;
  const basic = /^Basic\s+(.+)$/i.exec(headers.authorization ?? "");
  if (basic) {
    const decoded = Buffer.from(basic[1], "base64").toString();
    return same(decoded.slice(decoded.indexOf(":") + 1), password);
  }
  return false;
}

function sessionCookie(password: string, secure: boolean): string {
  return `${COOKIE}=${sessionToken(password)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE}${secure ? "; Secure" : ""}`;
}
const clearCookie = `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

/** The client address: Railway's edge appends the caller to X-Forwarded-For, so only the rightmost entry is trusted. */
export function clientOf(req: Pick<Request, "get" | "socket">): string {
  const xff = (req.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return xff.at(-1) ?? req.get("x-real-ip")?.trim() ?? req.socket.remoteAddress ?? "?";
}

/** Failed attempts per client in a 10-minute window; locked out after 10. */
export class Throttle {
  private hits = new Map<string, number[]>();
  constructor(private limit = 10, private windowMs = 600_000) {}
  blocked(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length) this.hits.set(key, recent); else this.hits.delete(key);
    return recent.length >= this.limit;
  }
  fail(key: string, now = Date.now()): void {
    this.hits.set(key, [...(this.hits.get(key) ?? []), now]);
  }
}

export function loginPage(error = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Sign in</title>
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f6f6f4}
main{background:#fff;padding:2rem;border-radius:8px;box-shadow:0 1px 3px #0002;min-width:280px}
input,button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin-top:.5rem}.err{color:#b00}</style></head>
<body><main><h1>Sign in</h1><form method="post" action="/login">
<input type="password" name="password" autocomplete="current-password" aria-label="Password" required autofocus>
<button type="submit">Sign in</button></form>${error ? `<p class="err" role="alert">${error}</p>` : ""}</main></body></html>`;
}

/** Express middleware; mount after body parsing and before every other route. No password: the gate is off. */
export function loginGate({ password, throttle = new Throttle() }: { password: string; throttle?: Throttle }) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!password) return next();
    res.set("X-Robots-Tag", "noindex, nofollow");
    if (req.path === "/login" && req.method === "POST") {
      const client = clientOf(req);
      if (throttle.blocked(client)) { res.status(429).type("html").send(loginPage("Too many attempts. Try again in a few minutes.")); return; }
      const given = typeof req.body?.password === "string" ? req.body.password : "";
      if (same(given, password)) {
        res.set("Set-Cookie", sessionCookie(password, req.get("x-forwarded-proto") === "https"));
        res.redirect(303, "/");
        return;
      }
      throttle.fail(client);
      res.status(401).type("html").send(loginPage("Incorrect password."));
      return;
    }
    if (req.path === "/login") { res.status(200).type("html").send(loginPage()); return; }
    if (req.path === "/logout") { res.set("Set-Cookie", clearCookie); res.redirect(303, "/login"); return; }
    if (OPEN.has(req.path) || authorized(req.headers, password)) return next();
    if (req.path.startsWith("/api/")) { res.status(401).json({ error: "sign in required" }); return; }
    res.redirect(303, "/login");
  };
}
