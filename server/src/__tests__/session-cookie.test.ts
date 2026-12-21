import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OutgoingHttpHeaders } from "node:http";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";

const account = { email: "owner@example.test", username: "owner", password: "OnlyAFakeTestPassword!" };
const publicHost = "knowledgebase.yuan-xin.top";
const lanHost = "192.168.0.111:36080";
const trustedProxy = "192.168.0.100";
const untrustedClient = "192.168.0.106";
const cloudflareAddress = "2406:da14:2f5:5000::1";

let directory: string;
let app: FastifyInstance;
let db: typeof import("../db.js").db;

beforeEach(async () => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "kb-session-cookie-"));
  vi.stubEnv("DATA_DIR", directory);
  vi.stubEnv("APP_ORIGIN", `https://${publicHost}`);
  vi.stubEnv("TRUST_PROXY", `loopback,${trustedProxy},172.27.0.1`);
  vi.stubEnv("ALLOW_REGISTRATION", "true");
  vi.stubEnv("SYNC_SCHEDULER", "false");
  vi.stubEnv("AI_HEALTH_PROBE", "false");

  const { initializeAdmin } = await import("../initialize.js");
  await initializeAdmin(account);
  db = (await import("../db.js")).db;
  const { config } = await import("../config.js");
  const { userFromRequest, apiCredentialFromRequest } = await import("../auth.js");
  const { default: authRoutes } = await import("../routes/auth.js");
  app = Fastify({ trustProxy: config.trustProxy, logger: false });
  await app.register(cookie);
  app.decorateRequest("user", null);
  app.decorateRequest("apiCredential", null);
  app.addHook("onRequest", async (request) => {
    request.user = userFromRequest(request);
    request.apiCredential = apiCredentialFromRequest(request);
  });
  app.get("/__request-meta", async (request) => ({ protocol: request.protocol, host: request.host }));
  await app.register(authRoutes);
});

afterEach(async () => {
  await app.close();
  db.close();
  vi.unstubAllEnvs();
  if (path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith("kb-session-cookie-")) {
    throw new Error("Invalid test directory");
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

function sessionCookieFrom(response: { headers: OutgoingHttpHeaders }): string {
  const header = response.headers["set-cookie"];
  const values = Array.isArray(header) ? header : header === undefined ? [] : [String(header)];
  const value = values.find((item) => item.startsWith("kb_session="));
  if (!value) throw new Error("response did not set kb_session");
  return value;
}

function sessionTokenFrom(setCookie: string): string {
  const token = /^kb_session=([^;]+)/.exec(setCookie)?.[1];
  if (!token) throw new Error("missing kb_session token");
  return token;
}

function hasSecureAttribute(setCookie: string): boolean {
  return /(?:^|;\s*)Secure(?:;|$)/i.test(setCookie);
}

function login(headers: Record<string, string>, remoteAddress = trustedProxy) {
  return app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { account: account.username, password: account.password },
    headers,
    remoteAddress,
  });
}

describe("sessionCookieSecure", () => {
  it("uses APP_ORIGIN for its own host, request protocol otherwise", async () => {
    const { sessionCookieSecure } = await import("../auth.js");
    const origin = `https://${publicHost}`;

    expect(sessionCookieSecure({ protocol: "http", host: lanHost }, origin)).toBe(false);
    expect(sessionCookieSecure({ protocol: "http", host: publicHost }, origin)).toBe(true);
    expect(sessionCookieSecure({ protocol: "http", host: `${publicHost}:443` }, origin)).toBe(true);
    expect(sessionCookieSecure({ protocol: "http", host: publicHost.toUpperCase() }, origin)).toBe(true);
    expect(sessionCookieSecure({ protocol: "https", host: "other.example.test" }, origin)).toBe(true);
    expect(sessionCookieSecure({ protocol: "http", host: publicHost }, "")).toBe(false);
    expect(sessionCookieSecure({ protocol: "http", host: publicHost }, "not a url")).toBe(false);
    expect(sessionCookieSecure({ protocol: "http", host: publicHost }, `http://${publicHost}`)).toBe(false);
  });
});

describe("session cookie Secure attribute", () => {
  it("allows the session cookie over plain HTTP LAN access, through the trusted proxy or directly", async () => {
    const cases: Array<{ headers: Record<string, string>; remoteAddress: string }> = [
      { headers: { host: lanHost, origin: `http://${lanHost}`, "x-forwarded-for": untrustedClient }, remoteAddress: trustedProxy },
      { headers: { host: lanHost, origin: `http://${lanHost}` }, remoteAddress: untrustedClient },
      // An untrusted client cannot opt into Secure with a spoofed forwarding header.
      { headers: { host: lanHost, "x-forwarded-proto": "https" }, remoteAddress: untrustedClient },
    ];

    for (const attempt of cases) {
      const response = await login(attempt.headers, attempt.remoteAddress);
      expect(response.statusCode).toBe(200);
      const setCookie = sessionCookieFrom(response);
      expect(setCookie).toMatch(/;\s*HttpOnly(?:;|$)/i);
      expect(setCookie).toMatch(/;\s*SameSite=Lax(?:;|$)/i);
      expect(hasSecureAttribute(setCookie)).toBe(false);

      const me = await app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { host: lanHost, cookie: `kb_session=${sessionTokenFrom(setCookie)}` },
        remoteAddress: attempt.remoteAddress,
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().user.username).toBe(account.username);
    }
  });

  it("keeps the cookie Secure for the HTTPS APP_ORIGIN even when the TLS terminator is not trusted", async () => {
    const meta = await app.inject({
      method: "GET",
      url: "/__request-meta",
      headers: { host: publicHost, "x-forwarded-proto": "https" },
      remoteAddress: cloudflareAddress,
    });
    // The direct peer is not a trusted proxy, so request.protocol is http here.
    expect(meta.json()).toEqual({ protocol: "http", host: publicHost });

    for (const host of [publicHost, `${publicHost}:443`]) {
      const response = await login(
        { host, origin: `https://${publicHost}`, "x-forwarded-proto": "https" },
        cloudflareAddress,
      );
      expect(response.statusCode).toBe(200);
      expect(hasSecureAttribute(sessionCookieFrom(response))).toBe(true);
    }
  });

  it("uses the forwarded protocol when a trusted proxy terminates TLS for another host", async () => {
    for (const protocol of ["https", "HTTPS"]) {
      const response = await login(
        { host: "other.example.test", "x-forwarded-proto": protocol },
        trustedProxy,
      );
      expect(response.statusCode).toBe(200);
      expect(hasSecureAttribute(sessionCookieFrom(response))).toBe(true);
    }
  });

  it("does not mark the registration cookie Secure over HTTP", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "member@example.test", username: "member", password: "AnotherFakeTestPassword!" },
      headers: { host: lanHost, origin: `http://${lanHost}` },
      remoteAddress: trustedProxy,
    });
    expect(response.statusCode).toBe(201);
    const setCookie = sessionCookieFrom(response);
    expect(hasSecureAttribute(setCookie)).toBe(false);

    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { host: lanHost, cookie: `kb_session=${sessionTokenFrom(setCookie)}` },
      remoteAddress: trustedProxy,
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.username).toBe("member");
  });

  it("clears the cookie with the same Secure attribute and destroys the session", async () => {
    const scenarios: Array<{ headers: Record<string, string>; remoteAddress: string; secure: boolean }> = [
      { headers: { host: lanHost, origin: `http://${lanHost}` }, remoteAddress: trustedProxy, secure: false },
      { headers: { host: publicHost, "x-forwarded-proto": "https" }, remoteAddress: cloudflareAddress, secure: true },
    ];
    for (const scenario of scenarios) {
      const response = await login(scenario.headers, scenario.remoteAddress);
      const token = sessionTokenFrom(sessionCookieFrom(response));

      const logout = await app.inject({
        method: "POST",
        url: "/api/auth/logout",
        headers: { ...scenario.headers, cookie: `kb_session=${token}` },
        remoteAddress: scenario.remoteAddress,
      });
      expect(logout.statusCode).toBe(200);
      const cleared = sessionCookieFrom(logout);
      expect(cleared).toMatch(/^kb_session=;/);
      expect(cleared).toMatch(/;\s*Max-Age=0(?:;|$)/i);
      expect(hasSecureAttribute(cleared)).toBe(scenario.secure);

      const me = await app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { ...scenario.headers, cookie: `kb_session=${token}` },
        remoteAddress: scenario.remoteAddress,
      });
      expect(me.statusCode).toBe(401);
    }
  });
});
