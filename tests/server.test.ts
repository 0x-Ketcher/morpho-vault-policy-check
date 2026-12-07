import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Server } from "node:http";
import { createApp } from "../server/app.ts";
import { clientOf, COOKIE, sessionToken, Throttle } from "../server/login-gate.ts";
import { CHAINS, upstreamQuery } from "../server/etherscan-proxy.ts";
import { ETHERSCAN_MORPHO_CHAINS } from "../src/pipeline.ts";

const PASSWORD = "test-password";
const KEY = "test-key";
const cookie = `${COOKIE}=${sessionToken(PASSWORD)}`;
const dist = mkdtempSync(join(tmpdir(), "dist-"));
writeFileSync(join(dist, "index.html"), "<!doctype html><title>checker page</title>");
writeFileSync(join(dist, "app.js"), "console.log('bundle')");

const upstreamCalls: string[] = [];
const fakeFetch = (async (url: string) => { upstreamCalls.push(String(url)); return new Response('{"jsonrpc":"2.0","id":1,"result":"0x1"}', { status: 200 }); }) as unknown as typeof fetch;

const servers: Server[] = [];
async function start(opts: Partial<Parameters<typeof createApp>[0]> = {}): Promise<string> {
  const s = createApp({ key: KEY, password: PASSWORD, dist, fetchImpl: fakeFetch, throttle: new Throttle(3, 60_000), ...opts }).listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
}
let base: string;
beforeAll(async () => { base = await start(); });
afterAll(() => { for (const s of servers) s.close(); rmSync(dist, { recursive: true, force: true }); });

const get = (path: string, headers: Record<string, string> = {}, b = base) => fetch(b + path, { headers, redirect: "manual" });
const login = (password: string, b = base) => fetch(b + "/login", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password }) });
const call = "/api/etherscan?chainid=1&module=proxy&action=eth_getCode&address=0x13179c1551f7364370295c3d4bdd6ce794af5a8d&tag=latest";

describe("login gate", () => {
  it("sends anonymous visitors to the sign-in page and serves nothing else", async () => {
    for (const path of ["/", "/app.js", "/methodology", "/some/route"]) {
      const res = await get(path);
      expect(res.status, path).toBe(303);
      expect(res.headers.get("location")).toBe("/login");
    }
    const page = await get("/login");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('action="/login"');
  });

  it("answers 401 on the API without a session and never reaches Etherscan", async () => {
    upstreamCalls.length = 0;
    expect((await get(call)).status).toBe(401);
    expect(upstreamCalls).toHaveLength(0);
  });

  it("keeps the health check open and reports the proxy", async () => {
    const res = await get("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, etherscan: true });
  });

  it("signs in with the password and the cookie unlocks the page", async () => {
    const res = await login(PASSWORD);
    expect(res.status).toBe(303);
    const set = res.headers.get("set-cookie")!;
    expect(set).toMatch(new RegExp(`^${COOKIE}=[0-9a-f]{64}; Path=/; HttpOnly; SameSite=Lax`));
    const page = await get("/", { cookie: set.split(";")[0] });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("checker page");
  });

  it("accepts Basic auth with the password and rejects forged cookies", async () => {
    expect((await get("/", { authorization: "Basic " + Buffer.from(`x:${PASSWORD}`).toString("base64") })).status).toBe(200);
    expect((await get("/", { authorization: "Basic " + Buffer.from("x:wrong").toString("base64") })).status).toBe(303);
    expect((await get("/", { cookie: `${COOKIE}=${sessionToken("other")}` })).status).toBe(303);
  });

  it("throttles repeated wrong passwords", async () => {
    const b = await start();
    for (let i = 0; i < 3; i++) expect((await login("wrong", b)).status).toBe(401);
    expect((await login("wrong", b)).status).toBe(429);
    expect((await login(PASSWORD, b)).status).toBe(429);
  });

  it("does not let a spoofed X-Forwarded-For reset the lockout", async () => {
    const b = await start();
    const attempt = (xff: string, password = "wrong") => fetch(b + "/login", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": xff }, body: new URLSearchParams({ password }) });
    for (let i = 0; i < 3; i++) expect((await attempt("1.1.1.1, 203.0.113.9")).status).toBe(401);
    expect((await attempt("1.1.1.1, 203.0.113.9")).status).toBe(429);
    expect((await attempt("9.9.9.9, 203.0.113.9")).status).toBe(429);
    expect((await attempt("9.9.9.9, 203.0.113.9", PASSWORD)).status).toBe(429);
    expect((await attempt("1.1.1.1, 198.51.100.7")).status).toBe(401);
  });

  it("keys clients on the rightmost X-Forwarded-For entry, then X-Real-IP, then the socket peer", () => {
    const req = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()], socket: { remoteAddress: "10.0.0.1" } }) as unknown as Parameters<typeof clientOf>[0];
    expect(clientOf(req({ "x-forwarded-for": "1.1.1.1, 203.0.113.9", "x-real-ip": "198.51.100.1" }))).toBe("203.0.113.9");
    expect(clientOf(req({ "x-forwarded-for": " , ", "x-real-ip": "198.51.100.1" }))).toBe("198.51.100.1");
    expect(clientOf(req({}))).toBe("10.0.0.1");
  });

  it("logout clears the cookie", async () => {
    const res = await get("/logout", { cookie });
    expect(res.status).toBe(303);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("without a password the page stays open but the proxy is off", async () => {
    const b = await start({ password: "" });
    expect((await get("/", {}, b)).status).toBe(200);
    expect(await (await get("/api/health", {}, b)).json()).toEqual({ ok: true, etherscan: false });
    upstreamCalls.length = 0;
    expect((await get(call, {}, b)).status).toBe(503);
    expect(upstreamCalls).toHaveLength(0);
  });
});

describe("Etherscan proxy", () => {
  it("forwards an allowed call for a signed-in visitor, adding the key server-side", async () => {
    upstreamCalls.length = 0;
    const res = await get(call, { cookie });
    expect(res.status).toBe(200);
    expect(upstreamCalls).toHaveLength(1);
    const u = new URL(upstreamCalls[0]);
    expect(u.origin + u.pathname).toBe("https://api.etherscan.io/v2/api");
    expect(Object.fromEntries(u.searchParams)).toEqual({ chainid: "1", module: "proxy", action: "eth_getCode", address: "0x13179c1551f7364370295c3d4bdd6ce794af5a8d", tag: "latest", apikey: KEY });
  });

  it("refuses everything else, even signed in", async () => {
    upstreamCalls.length = 0;
    const refused = [
      "/api/etherscan?chainid=1&module=account&action=balance&address=0x13179c1551f7364370295c3d4bdd6ce794af5a8d",
      "/api/etherscan?chainid=1&module=contract&action=getsourcecode&address=0x13179c1551f7364370295c3d4bdd6ce794af5a8d",
      "/api/etherscan?chainid=1&module=proxy&action=eth_sendRawTransaction&hex=0x00",
      "/api/etherscan?chainid=5&module=proxy&action=eth_blockNumber",
      "/api/etherscan?module=proxy&action=eth_blockNumber",
      "/api/etherscan?chainid=1&module=proxy&action=eth_blockNumber&apikey=attacker",
      "/api/etherscan?chainid=1&module=proxy&action=eth_getCode&address=../../etc/passwd&tag=latest",
      "/api/etherscan?chainid=1&module=proxy&action=eth_getCode&address=http://169.254.169.254/&tag=latest",
      "/api/etherscan?chainid=1&module=proxy&action=eth_call&to=0x13179c1551f7364370295c3d4bdd6ce794af5a8d&data=0xzz&tag=latest",
      "/api/etherscan?chainid=1&module=proxy&action=eth_call&to=0x13179c1551f7364370295c3d4bdd6ce794af5a8d&data=0x00&tag=latest&url=http://example.com",
      "/api/etherscan?chainid=1&module=proxy&action=constructor",
      "/api/etherscan?chainid=1&chainid=8453&module=proxy&action=eth_blockNumber",
    ];
    for (const path of refused) expect((await get(path, { cookie })).status, path).toBe(400);
    expect(upstreamCalls).toHaveLength(0);
  });

  it("refuses cross-origin use", async () => {
    expect((await get(call, { cookie, origin: "https://evil.example" })).status).toBe(403);
  });

  it("accepts each call shape the page's transport sends", () => {
    const addr = "0x13179c1551f7364370295c3d4bdd6ce794af5a8d";
    for (const q of [
      { chainid: "8453", module: "proxy", action: "eth_blockNumber" },
      { chainid: "1", module: "proxy", action: "eth_getBlockByNumber", tag: "0x16a3f2c", boolean: "false" },
      { chainid: "42161", module: "proxy", action: "eth_call", to: addr, data: "0x82ad56cb" + "00".repeat(2000), tag: "0x16a3f2c" },
      { chainid: "747474", module: "proxy", action: "eth_getCode", address: addr, tag: "latest" },
    ]) expect(upstreamQuery(q), q.action).toHaveProperty("query");
  });

  it("allows exactly the chains the page uses Etherscan for", () => {
    expect([...CHAINS].sort()).toEqual(ETHERSCAN_MORPHO_CHAINS.map(String).sort());
  });
});
