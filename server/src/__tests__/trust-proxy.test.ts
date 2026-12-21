import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { parseTrustProxy } from "../config.js";

describe("reverse proxy trust", () => {
  it("defaults to loopback and accepts a comma-separated proxy chain", () => {
    expect(parseTrustProxy(undefined)).toEqual(["loopback"]);
    expect(parseTrustProxy(" ")).toEqual(["loopback"]);
    expect(parseTrustProxy(" loopback, 192.168.0.100 , 172.27.0.1 ")).toEqual([
      "loopback",
      "192.168.0.100",
      "172.27.0.1",
    ]);
  });

  it("resolves the client IP only when every proxy hop is trusted", async () => {
    const app = Fastify({ trustProxy: parseTrustProxy("loopback,192.168.0.100,172.27.0.1") });
    app.get("/ip", async (request) => ({ ip: request.ip, protocol: request.protocol }));
    try {
      const proxied = await app.inject({
        method: "GET",
        url: "/ip",
        remoteAddress: "192.168.0.100",
        headers: { "x-forwarded-for": "203.0.113.9, 172.27.0.1", "x-forwarded-proto": "https" },
      });
      expect(proxied.json()).toEqual({ ip: "203.0.113.9", protocol: "https" });

      const direct = await app.inject({
        method: "GET",
        url: "/ip",
        remoteAddress: "192.168.0.50",
        headers: { "x-forwarded-for": "203.0.113.9" },
      });
      expect(direct.json()).toEqual({ ip: "192.168.0.50", protocol: "http" });
    } finally {
      await app.close();
    }
  });
});
