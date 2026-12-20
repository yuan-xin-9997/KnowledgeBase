import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { LoadedImageCandidate } from "../../connectors/types.js";
import type { ImageTransport, HostLookup, ResolvedAddress } from "../image-cache.js";

let temp: string;
let dataDir: string;
let db: typeof import("../../db.js").db;
let cache: typeof import("../image-cache.js");
let sources: typeof import("../sources.js");
const USER_ID = "image-user";
const createdSources: string[] = [];
const createdDocs = new Set<string>();
let sequence = 0;

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg-body")]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body")]);
const GIF = Buffer.from("GIF89a-gif-body", "ascii");
const WEBP = Buffer.concat([Buffer.from("RIFF", "ascii"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBP", "ascii"), Buffer.from("webp-body")]);
const PUBLIC_DNS: ResolvedAddress[] = [{ address: "93.184.216.34", family: 4 }];
const lookup: HostLookup = async () => PUBLIC_DNS;

function makeSource(type: "cubox" | "camscanner" = "cubox"): string {
  const id = `img-src-${++sequence}`;
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO sources(id,user_id,name,type,config_enc,enabled,sync_interval_minutes,created_at,updated_at) VALUES(?,?,?,?,?,1,0,?,?)",
  ).run(id, USER_ID, id, type, "{}", now, now);
  createdSources.push(id);
  return id;
}

function insertDoc(sourceId: string, id: string, metadata: string | null = null): void {
  createdDocs.add(id);
  const now = "2026-01-02T03:04:05.000Z";
  db.prepare(
    `INSERT INTO documents(id,user_id,source_id,external_id,kind,title,url,content,content_format,metadata,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, USER_ID, sourceId, id, "article", `Title ${id}`, "https://site.test/post/1", "", "markdown", metadata, now, now);
}

function rowFor(docId: string, key: string) {
  return db.prepare("SELECT * FROM document_assets WHERE document_id = ? AND source_url = ?").get(docId, key) as Record<string, unknown> | undefined;
}
function assetsOf(docId: string) {
  return db.prepare("SELECT * FROM document_assets WHERE document_id = ? ORDER BY kind, page_index, source_url").all(docId) as Array<Record<string, unknown>>;
}
function runInput(sourceId: string, docId: string, content: string, extra: Record<string, unknown> = {}) {
  return {
    dataDir,
    userId: USER_ID,
    sourceId,
    sourceType: "cubox" as const,
    config: { cacheImages: true, imageCacheMaxMb: 10 },
    documentId: docId,
    content,
    contentFormat: "markdown",
    baseUrl: "https://site.test/post/1",
    lookup,
    ...extra,
  };
}

interface FakeResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: Buffer;
  stream?: Readable;
}
const imageResponse = (body: Buffer = JPEG, type = "image/jpeg"): FakeResponse => ({
  status: 200,
  headers: { "content-type": type, "content-length": String(body.length) },
  body,
});

function fakeTransport(handler: (url: URL, call: number) => FakeResponse | Promise<FakeResponse>) {
  const calls: Array<Parameters<ImageTransport>[0]> = [];
  const fn: ImageTransport = async (request) => {
    calls.push(request);
    const result = await handler(request.url, calls.length);
    return {
      status: result.status ?? 200,
      headers: result.headers ?? {},
      stream: result.stream ?? Readable.from(result.body ? [result.body.subarray(0, 3), result.body.subarray(3)] : []),
    };
  };
  return { fn, calls };
}

beforeAll(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-image-cache-"));
  dataDir = path.join(temp, "data");
  process.env.DATA_DIR = dataDir;
  db = (await import("../../db.js")).db;
  cache = await import("../image-cache.js");
  sources = await import("../sources.js");
  db.prepare("INSERT INTO users(id,email,username,password_hash,created_at,role) VALUES(?,?,?,?,?,'admin')").run(
    USER_ID,
    "image@test.local",
    "imageuser",
    "x",
    new Date().toISOString(),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const id of createdDocs) {
    db.prepare("DELETE FROM document_assets WHERE document_id = ?").run(id);
    db.prepare("DELETE FROM documents WHERE id = ?").run(id);
  }
  createdDocs.clear();
  for (const id of createdSources.splice(0)) {
    db.prepare("DELETE FROM sources WHERE id = ?").run(id);
    fs.rmSync(path.join(dataDir, "attachments", USER_ID, id), { recursive: true, force: true });
  }
});

afterAll(() => {
  db?.close();
  fs.rmSync(temp, { recursive: true, force: true });
});

describe("image cache settings, URLs and extraction", () => {
  it("defaults to disabled and clamps the per-source limit", () => {
    expect(cache.supportsImageCache("cubox")).toBe(true);
    expect(cache.supportsImageCache("camscanner")).toBe(true);
    expect(cache.supportsImageCache("local")).toBe(false);
    expect(cache.imageCacheSettings({}, "cubox")).toEqual({ enabled: false, maxMb: 1024, maxBytes: 1024 * 1024 * 1024 });
    expect(cache.imageCacheSettings({ cacheImages: true, imageCacheMaxMb: 50 }, "local").enabled).toBe(false);
    expect(cache.imageCacheSettings({ cacheImages: "true", imageCacheMaxMb: " 50 " }, "camscanner")).toEqual({ enabled: true, maxMb: 50, maxBytes: 50 * 1024 * 1024 });
    expect(cache.imageCacheSettings({ cacheImages: true, imageCacheMaxMb: "yes" }, "cubox").maxMb).toBe(1024);
    expect(cache.imageCacheSettings({ cacheImages: true, imageCacheMaxMb: 0 }, "cubox").maxMb).toBe(1);
    expect(cache.imageCacheSettings({ cacheImages: true, imageCacheMaxMb: -20 }, "cubox").maxMb).toBe(1);
    expect(cache.imageCacheSettings({ cacheImages: true, imageCacheMaxMb: 0.9 }, "cubox").maxMb).toBe(1);
    expect(cache.imageCacheSettings({ cacheImages: true, imageCacheMaxMb: 999_999 }, "cubox").maxMb).toBe(102400);
    expect(cache.imageCacheSettings({ cacheImages: true, imageCacheMaxMb: 12.9 }, "cubox").maxMb).toBe(12);
    expect(cache.imageCacheSettings({ cacheImages: "false" }, "cubox").enabled).toBe(false);
  });

  it("normalizes only credential-free HTTP(S) image URLs", () => {
    expect(cache.normalizeRemoteImageUrl("https://cdn.test/a.png#frag")).toBe("https://cdn.test/a.png");
    expect(cache.normalizeRemoteImageUrl("//cdn.test/a.png")).toBe("https://cdn.test/a.png");
    expect(cache.normalizeRemoteImageUrl("/a b.png?x=1&amp;y=2", "https://site.test/post/1")).toBe("https://site.test/a%20b.png?x=1&y=2");
    expect(cache.normalizeRemoteImageUrl("../a\\(b\\).png", "https://site.test/post/1")).toBe("https://site.test/a(b).png");
    expect(cache.normalizeRemoteImageUrl("data:image/png;base64,AAAA")).toBeNull();
    expect(cache.normalizeRemoteImageUrl("javascript:alert(1)")).toBeNull();
    expect(cache.normalizeRemoteImageUrl("ftp://cdn.test/a.png")).toBeNull();
    expect(cache.normalizeRemoteImageUrl("blob:https://site.test/x")).toBeNull();
    expect(cache.normalizeRemoteImageUrl("https://user:pass@cdn.test/a.png")).toBeNull();
    expect(cache.normalizeRemoteImageUrl("/relative.png")).toBeNull();
    expect(cache.normalizeRemoteImageUrl("/relative.png", "ftp://site.test/base")).toBeNull();
    expect(cache.normalizeRemoteImageUrl("http://cdn.test/a.png")).toBe("http://cdn.test/a.png");
  });

  it("extracts Markdown and HTML candidates in order while ignoring code and comments", () => {
    const content = [
      "![a](https://cdn.example/a.png?x=1&amp;y=2 \"标题\")",
      '<img src="/img/b.png?x=1&amp;y=2" data-src="https://cdn.example/ignored.png">',
      '<img src="data:image/gif;base64,AAAA" data-src="https://cdn.example/lazy.png" data-original="https://cdn.example/lazy2.png">',
      "`![行内代码](https://cdn.example/code.png)`",
      "```",
      "![代码块](https://cdn.example/block.png)",
      "```",
      "<!-- <img src=\"https://cdn.example/comment.png\"> -->",
      "![空格](<https://cdn.example/with space.png>)",
      "![引用][Ref Label]",
      "![转义](https://cdn.example/a\\(b\\).png)",
      "![重复](https://cdn.example/a.png?x=1&y=2#frag)",
      "![data](data:image/png;base64,AAAA)",
      "![危险](javascript:alert(1))",
      '[Ref Label]: https://cdn.example/ref.png "title"',
    ].join("\n");
    const found = cache.extractRemoteImageCandidates(content, "markdown", "https://site.test/post/1");
    expect(found).toEqual([
      { kind: "content", key: "https://cdn.example/a.png?x=1&y=2" },
      { kind: "content", key: "https://site.test/img/b.png?x=1&y=2" },
      { kind: "content", key: "https://cdn.example/lazy.png" },
      { kind: "content", key: "https://cdn.example/with%20space.png" },
      { kind: "content", key: "https://cdn.example/ref.png" },
      { kind: "content", key: "https://cdn.example/a(b).png" },
    ]);
    expect(cache.extractRemoteImageCandidates("", "markdown")).toEqual([]);
    const plain = cache.extractRemoteImageCandidates('<img data-src="https://cdn.example/x.webp">', "text", null);
    expect(plain).toEqual([{ kind: "content", key: "https://cdn.example/x.webp" }]);
  });
});

describe("SSRF guard and pinned downloader", () => {
  it("classifies public and non-public IPv4/IPv6 addresses", () => {
    for (const address of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "100.128.0.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001:800::200e"]) {
      expect(cache.isPublicIpAddress(address), address).toBe(true);
    }
    for (const address of [
      "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "127.1.2.3", "169.254.169.254", "168.63.129.16", "172.16.0.1", "172.31.255.255",
      "192.0.0.1", "192.0.2.1", "192.88.99.1", "192.168.1.1", "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255",
      "::", "::1", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "2001:db8::1", "2002:c000:0201::1", "64:ff9b::7f00:1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "not-an-ip", "127.1",
    ]) {
      expect(cache.isPublicIpAddress(address), address).toBe(false);
    }
  });

  it("resolves all DNS answers and refuses mixed public/private results", async () => {
    const publicLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 as const }]);
    const valid = await cache.resolvePublicImageUrl("https://cdn.test/a.jpg", publicLookup);
    expect(valid.url.href).toBe("https://cdn.test/a.jpg");
    expect(valid.addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(publicLookup).toHaveBeenCalledWith("cdn.test");

    await expect(cache.resolvePublicImageUrl("https://mixed.test/a.jpg", async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.2", family: 4 },
    ])).rejects.toMatchObject({ kind: "blocked-address" });
    await expect(cache.resolvePublicImageUrl("https://v6.test/a.jpg", async () => [{ address: "fd00::1", family: 6 }])).rejects.toMatchObject({ kind: "blocked-address" });
    const emptyLookup = vi.fn(async () => []);
    await expect(cache.resolvePublicImageUrl("https://empty.test/a.jpg", emptyLookup)).rejects.toMatchObject({ kind: "dns" });
    await expect(cache.resolvePublicImageUrl("https://down.test/a.jpg", async () => { throw new Error("dns down"); })).rejects.toMatchObject({ kind: "dns" });

    const unused = vi.fn(async () => [{ address: "93.184.216.34", family: 4 as const }]);
    await expect(cache.resolvePublicImageUrl("http://127.0.0.1/a.jpg", unused)).rejects.toMatchObject({ kind: "blocked-address" });
    await expect(cache.resolvePublicImageUrl("http://localhost/a.jpg", unused)).rejects.toMatchObject({ kind: "blocked-address" });
    await expect(cache.resolvePublicImageUrl("http://[::1]/a.jpg", unused)).rejects.toMatchObject({ kind: "blocked-address" });
    await expect(cache.resolvePublicImageUrl("http://[::ffff:127.0.0.1]/a.jpg", unused)).rejects.toMatchObject({ kind: "blocked-address" });
    expect(unused).not.toHaveBeenCalled();

    const literal = await cache.resolvePublicImageUrl("http://93.184.216.34/a.jpg", unused);
    expect(literal.addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(unused).not.toHaveBeenCalled();
    const literalV6 = await cache.resolvePublicImageUrl("http://[2606:4700:4700::1111]/a.jpg", unused);
    expect(literalV6.addresses).toEqual([{ address: "2606:4700:4700::1111", family: 6 }]);

    for (const [url, kind] of [
      ["ftp://cdn.test/a.jpg", "invalid-url"],
      ["file:///etc/passwd", "invalid-url"],
      ["data:image/png;base64,AAAA", "invalid-url"],
      ["https://user:pass@cdn.test/a.jpg", "invalid-url"],
      ["/relative.jpg", "invalid-url"],
      ["http://", "invalid-url"],
    ] as const) {
      await expect(cache.resolvePublicImageUrl(url, publicLookup), url).rejects.toMatchObject({ kind });
    }
  });

  it("pins connections to the already validated address family", async () => {
    type LookupCallback = (error: NodeJS.ErrnoException | null, address?: string | ResolvedAddress[], family?: number) => void;
    const pinned = cache.createPinnedLookup([
      { address: "2606:4700:4700::1111", family: 6 },
      { address: "93.184.216.34", family: 4 },
      { address: "1.1.1.1", family: 4 },
    ]) as unknown as (hostname: string, options: unknown, callback: LookupCallback) => void;
    const call = (options: unknown) => new Promise<{ error: NodeJS.ErrnoException | null; address?: string | ResolvedAddress[]; family?: number }>((resolve) => {
      pinned("cdn.test", options, (error, address, family) => resolve({ error, address, family }));
    });
    expect(await call({})).toEqual({ error: null, address: "93.184.216.34", family: 4 });
    expect(await call({ family: 6 })).toEqual({ error: null, address: "2606:4700:4700::1111", family: 6 });
    expect(await call({ all: true })).toEqual({
      error: null,
      address: [{ address: "93.184.216.34", family: 4 }, { address: "1.1.1.1", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }],
      family: undefined,
    });
    const v6Only = cache.createPinnedLookup([{ address: "2606:4700:4700::1111", family: 6 }]) as unknown as (hostname: string, options: unknown, callback: LookupCallback) => void;
    const missing = await new Promise<{ error: NodeJS.ErrnoException | null }>((resolve) => v6Only("cdn.test", { family: 4 }, (error) => resolve({ error })));
    expect(missing.error?.code).toBe("ENOTFOUND");
  });

  it("downloads valid raster images with pinned DNS and no ambient credentials", async () => {
    const fake = fakeTransport((url) => {
      if (url.pathname === "/no-type.jpg") return { status: 200, headers: {}, body: JPEG };
      if (url.pathname === "/sniff.png") return { status: 200, headers: { "content-type": "application/octet-stream" }, body: PNG };
      if (url.pathname === "/gif") return imageResponse(GIF, "image/gif");
      if (url.pathname === "/webp") return imageResponse(WEBP, "image/webp");
      if (url.pathname === "/alias.jpg") return imageResponse(JPEG, "image/jpg; charset=binary");
      return imageResponse(JPEG);
    });
    const lookupSpy = vi.fn(async () => PUBLIC_DNS);
    const result = await cache.downloadRemoteImage("https://cdn.test/pic.jpg?token=abc", { lookup: lookupSpy, transport: fake.fn });
    expect(result.mimeType).toBe("image/jpeg");
    expect(result.buffer.equals(JPEG)).toBe(true);
    expect(result.size).toBe(JPEG.length);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].url.href).toBe("https://cdn.test/pic.jpg?token=abc");
    expect(fake.calls[0].addresses).toEqual(PUBLIC_DNS);
    expect(fake.calls[0].signal).toBeInstanceOf(AbortSignal);
    const headerNames = Object.keys(fake.calls[0].headers).map((name) => name.toLowerCase());
    for (const forbidden of ["cookie", "authorization", "proxy-authorization", "referer", "origin"]) {
      expect(headerNames).not.toContain(forbidden);
    }
    expect(fake.calls[0].headers["Accept-Encoding"]).toBe("identity");

    const noType = await cache.downloadRemoteImage("https://cdn.test/no-type.jpg", { lookup, transport: fake.fn });
    expect(noType.mimeType).toBe("image/jpeg");
    expect(noType.buffer.equals(JPEG)).toBe(true);
    // A server-declared generic binary type is intentionally not accepted even if the bytes look like an image.
    await expect(cache.downloadRemoteImage("https://cdn.test/sniff.png", { lookup, transport: fake.fn })).rejects.toMatchObject({ kind: "invalid-image" });
    expect((await cache.downloadRemoteImage("https://cdn.test/gif", { lookup, transport: fake.fn })).mimeType).toBe("image/gif");
    expect((await cache.downloadRemoteImage("https://cdn.test/webp", { lookup, transport: fake.fn })).mimeType).toBe("image/webp");
    expect((await cache.downloadRemoteImage("https://cdn.test/alias.jpg", { lookup, transport: fake.fn })).mimeType).toBe("image/jpeg");

    expect(cache.detectRasterImageType(JPEG)).toBe("image/jpeg");
    expect(cache.detectRasterImageType(PNG)).toBe("image/png");
    expect(cache.detectRasterImageType(GIF)).toBe("image/gif");
    expect(cache.detectRasterImageType(WEBP)).toBe("image/webp");
    expect(cache.detectRasterImageType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBeNull();
    expect(cache.detectRasterImageType(Buffer.from("<html></html>"))).toBeNull();
    expect(cache.detectRasterImageType(Buffer.alloc(0))).toBeNull();
  });

  it("revalidates every redirect hop and blocks redirects into private networks or unsupported schemes", async () => {
    const fake = fakeTransport((url, call) => {
      if (url.pathname === "/redir") return { status: 302, headers: { location: "/final.jpg" }, body: Buffer.from("redirect") };
      if (url.pathname === "/final.jpg") return imageResponse(JPEG);
      if (url.pathname === "/to-private") return { status: 307, headers: { location: "https://internal.test/secret.jpg" }, body: Buffer.from("redirect") };
      if (url.pathname === "/to-script") return { status: 301, headers: { location: "javascript:alert(1)" }, body: Buffer.from("redirect") };
      if (url.pathname === "/empty-location") return { status: 302, headers: {}, body: Buffer.from("redirect") };
      if (url.pathname === "/no-protocol") return { status: 302, headers: { location: "//cdn.test/final.jpg" }, body: Buffer.from("redirect") };
      if (url.pathname.startsWith("/loop")) return { status: 302, headers: { location: `/loop${call}` }, body: Buffer.from("redirect") };
      return imageResponse(JPEG);
    });
    const mixedLookup: HostLookup = async (host) => host === "internal.test" ? [{ address: "10.0.0.8", family: 4 }] : PUBLIC_DNS;
    const followed = await cache.downloadRemoteImage("https://cdn.test/redir", { lookup: mixedLookup, transport: fake.fn });
    expect(followed.buffer.equals(JPEG)).toBe(true);
    expect(fake.calls.slice(0, 2).map((call) => call.url.href)).toEqual(["https://cdn.test/redir", "https://cdn.test/final.jpg"]);

    const before = fake.calls.length;
    await expect(cache.downloadRemoteImage("https://cdn.test/to-private", { lookup: mixedLookup, transport: fake.fn })).rejects.toMatchObject({ kind: "blocked-address" });
    expect(fake.calls.length).toBe(before + 1);
    expect(fake.calls.at(-1)?.url.hostname).toBe("cdn.test");

    for (const [url, kind] of [
      ["https://cdn.test/to-script", "redirect"],
      ["https://cdn.test/empty-location", "redirect"],
    ] as const) {
      await expect(cache.downloadRemoteImage(url, { lookup, transport: fake.fn }), url).rejects.toMatchObject({ kind });
    }
    const protocolRelative = await cache.downloadRemoteImage("https://cdn.test/no-protocol", { lookup, transport: fake.fn });
    expect(protocolRelative.buffer.equals(JPEG)).toBe(true);
    expect(fake.calls.at(-1)?.url.href).toBe("https://cdn.test/final.jpg");

    const loopCallsBefore = fake.calls.length;
    await expect(cache.downloadRemoteImage("https://cdn.test/loop1", { lookup, transport: fake.fn })).rejects.toMatchObject({ kind: "redirect", message: "图片重定向次数过多" });
    expect(fake.calls.length - loopCallsBefore).toBe(cache.MAX_IMAGE_REDIRECTS + 1);
  });

  it("rejects bad responses, enforces size and budget limits, and reports URL-free errors", async () => {
    const secretUrl = "https://cdn.test/secret-token-123.jpg?token=TOP-SECRET";
    const fake = fakeTransport((url) => {
      if (url.pathname === "/missing.jpg") return { status: 404, headers: {}, body: Buffer.from("nope") };
      if (url.pathname === "/svg") return imageResponse(Buffer.from("<svg></svg>"), "image/svg+xml");
      if (url.pathname === "/html.jpg") return imageResponse(Buffer.from("<html>login</html>"), "text/html");
      if (url.pathname === "/wrong.jpg") return imageResponse(PNG, "image/jpeg");
      if (url.pathname === "/empty.jpg") return imageResponse(Buffer.alloc(0), "image/jpeg");
      if (url.pathname === "/gzip.jpg") return { status: 200, headers: { "content-type": "image/jpeg", "content-encoding": "gzip" }, body: JPEG };
      if (url.pathname === "/big.jpg") return imageResponse(Buffer.concat([JPEG, Buffer.alloc(40)]), "image/jpeg");
      return imageResponse(Buffer.concat([JPEG, Buffer.alloc(40)]), "image/jpeg");
    });
    const expectSafe = async (promise: Promise<unknown>, kind: string) => {
      try {
        await promise;
        throw new Error("expected rejection");
      } catch (error) {
        expect(error).toMatchObject({ kind });
        expect(String((error as Error).message)).not.toContain("cdn.test");
        expect(String((error as Error).message)).not.toContain("TOP-SECRET");
        expect(String((error as Error).message)).not.toContain("secret-token-123");
        return error as Error;
      }
    };
    await expectSafe(cache.downloadRemoteImage("https://cdn.test/missing.jpg?token=TOP-SECRET", { lookup, transport: fake.fn }), "http");
    await expectSafe(cache.downloadRemoteImage(secretUrl, { lookup, transport: async () => { throw new Error(`connect ECONNREFUSED ${secretUrl}`); } }), "network");
    await expectSafe(cache.downloadRemoteImage(secretUrl, { lookup: async () => { throw new Error("dns error for secret-token-123"); }, transport: fake.fn }), "dns");
    for (const pathName of ["/svg", "/html.jpg", "/wrong.jpg", "/empty.jpg", "/gzip.jpg"]) {
      const error = await expectSafe(cache.downloadRemoteImage(`https://cdn.test${pathName}?token=TOP-SECRET`, { lookup, transport: fake.fn }), "invalid-image");
      expect(error.message).not.toContain(pathName);
    }
    await expect(cache.downloadRemoteImage("https://cdn.test/big.jpg?token=TOP-SECRET", { lookup, transport: fake.fn, maxImageBytes: 10 })).rejects.toMatchObject({ kind: "too-large" });
    await expect(cache.downloadRemoteImage("https://cdn.test/big.jpg?token=TOP-SECRET", { lookup, transport: fake.fn, budgetBytes: 10 })).rejects.toMatchObject({ kind: "budget" });
    const zeroFake = fakeTransport(() => imageResponse(JPEG));
    await expect(cache.downloadRemoteImage(secretUrl, { lookup, transport: zeroFake.fn, budgetBytes: 0 })).rejects.toMatchObject({ kind: "budget" });
    expect(zeroFake.calls).toHaveLength(0);
  });

  it("times out stalled streams and honors external cancellation", async () => {
    const stalled: ImageTransport = (request) => new Promise((resolve) => {
      const stream = new Readable({ read() {} });
      request.signal.addEventListener("abort", () => stream.destroy(), { once: true });
      resolve({ status: 200, headers: { "content-type": "image/jpeg" }, stream });
    });
    await expect(cache.downloadRemoteImage("https://cdn.test/stall.jpg", { lookup, transport: stalled, timeoutMs: 25 })).rejects.toMatchObject({ kind: "timeout", message: "图片下载超时" });

    const preAborted = new AbortController();
    preAborted.abort();
    const never = vi.fn<ImageTransport>(async () => ({ status: 200, headers: { "content-type": "image/jpeg", "content-length": String(JPEG.length) }, stream: Readable.from([JPEG]) }));
    await expect(cache.downloadRemoteImage("https://cdn.test/a.jpg", { lookup, transport: never, signal: preAborted.signal })).rejects.toMatchObject({ kind: "aborted", message: "同步已取消" });
    expect(never).not.toHaveBeenCalled();

    const external = new AbortController();
    const slow: ImageTransport = (request) => new Promise((resolve) => {
      const stream = new Readable({ read() {} });
      stream.on("error", () => undefined);
      request.signal.addEventListener("abort", () => stream.destroy(new Error("socket closed")), { once: true });
      resolve({ status: 200, headers: { "content-type": "image/jpeg" }, stream });
      setTimeout(() => external.abort(), 15);
    });
    await expect(cache.downloadRemoteImage("https://cdn.test/slow.jpg", { lookup, transport: slow, timeoutMs: 1000, signal: external.signal })).rejects.toMatchObject({ kind: "aborted", message: "同步已取消" });
  });
});

describe("per-document cache pass, retry and cleanup", () => {
  it("caches content images, reuses them, prunes stale assets and keeps shared files", async () => {
    const sourceId = makeSource("cubox");
    insertDoc(sourceId, "img-doc-1");
    insertDoc(sourceId, "img-doc-2");
    const fake = fakeTransport((url) => {
      if (url.pathname === "/a.jpg") return imageResponse(JPEG);
      if (url.pathname === "/shared.jpg") return imageResponse(PNG, "image/png");
      return { status: 404, headers: {}, body: Buffer.from("missing") };
    });
    const content = "正文 ![a](https://cdn.test/a.jpg) ![shared](https://cdn.test/shared.jpg) ![a dup](https://cdn.test/a.jpg#again) ![data](data:image/gif;base64,AAAA)";
    const first = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-1", content, { transport: fake.fn }));
    expect(first).toEqual({ enabled: true, candidates: 2, cached: 2, reused: 0, failed: 0, limited: 0, truncated: 0, aborted: false, complete: true });
    expect(fake.calls).toHaveLength(2);
    const rows = assetsOf("img-doc-1");
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === "cached" && row.file_name && ["image/jpeg", "image/png"].includes(String(row.mime_type)))).toBe(true);
    for (const row of rows) {
      const filePath = cache.resolveCachedAssetPath(dataDir, USER_ID, sourceId, String(row.file_name));
      expect(filePath).not.toBeNull();
      expect(fs.existsSync(filePath!)).toBe(true);
      expect(fs.statSync(filePath!).isFile()).toBe(true);
    }
    const assets = cache.listCachedDocumentAssets("img-doc-1");
    expect(assets.map((asset) => asset.sourceUrl).sort()).toEqual(["https://cdn.test/a.jpg", "https://cdn.test/shared.jpg"]);
    for (const asset of assets) {
      expect(asset.url).toBe(`/api/documents/img-doc-1/assets/${asset.id}`);
      expect(["image/jpeg", "image/png"]).toContain(asset.mimeType);
      expect(asset.size).toBeGreaterThan(0);
      expect(Object.keys(asset).sort()).toEqual(["id", "kind", "mimeType", "pageIndex", "size", "sourceUrl", "url"]);
    }
    expect(cache.imageCacheStats(sourceId, "cubox", { cacheImages: true })).toEqual({
      enabled: true, cached: 2, failed: 0, limited: 0, bytes: assets.reduce((sum, asset) => sum + asset.size, 0), maxMb: 1024,
    });

    const second = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-1", content, { transport: fake.fn }));
    expect(second).toMatchObject({ candidates: 2, cached: 0, reused: 2, failed: 0, limited: 0, complete: true });
    expect(fake.calls).toHaveLength(2);

    // Another document referencing the same bytes shares the content-addressed file.
    const doc2 = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-2", "![shared](https://cdn.test/shared.jpg)", { transport: fake.fn }));
    expect(doc2).toMatchObject({ candidates: 1, cached: 1, failed: 0, complete: true });
    const sharedRow1 = rowFor("img-doc-1", "https://cdn.test/shared.jpg")!;
    const sharedRow2 = rowFor("img-doc-2", "https://cdn.test/shared.jpg")!;
    expect(sharedRow2.file_name).toBe(sharedRow1.file_name);
    expect(sharedRow2.sha256).toBe(sharedRow1.sha256);
    const sharedName = String(sharedRow1.file_name);
    const sharedPath = cache.resolveCachedAssetPath(dataDir, USER_ID, sourceId, sharedName)!;
    const aName = String(rowFor("img-doc-1", "https://cdn.test/a.jpg")!.file_name);
    const aPath = cache.resolveCachedAssetPath(dataDir, USER_ID, sourceId, aName)!;
    const pngSize = fs.statSync(sharedPath).size;
    const jpegSize = fs.statSync(aPath).size;

    // Updating the body prunes stale rows and unreferenced files only.
    const pruned = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-1", "现在只有 ![a](https://cdn.test/a.jpg)", { transport: fake.fn }));
    expect(pruned).toMatchObject({ candidates: 1, reused: 1, cached: 0, failed: 0, complete: true });
    expect(rowFor("img-doc-1", "https://cdn.test/shared.jpg")).toBeUndefined();
    expect(fs.existsSync(sharedPath)).toBe(true);
    expect(assetsOf("img-doc-1").map((row) => row.source_url)).toEqual(["https://cdn.test/a.jpg"]);

    const removedDoc1 = await cache.removeDocumentImages(dataDir, USER_ID, sourceId, "img-doc-1");
    expect(removedDoc1).toEqual({ removedAssets: 1, removedFiles: 1, freedBytes: jpegSize });
    expect(fs.existsSync(aPath)).toBe(false);
    expect(fs.existsSync(sharedPath)).toBe(true);
    expect(cache.listCachedDocumentAssets("img-doc-1")).toEqual([]);
    expect(cache.listCachedDocumentAssets("img-doc-2")).toHaveLength(1);
    expect(await cache.removeDocumentImages(dataDir, USER_ID, sourceId, "img-doc-1")).toEqual({ removedAssets: 0, removedFiles: 0, freedBytes: 0 });

    const removedDoc2 = await cache.removeDocumentImages(dataDir, USER_ID, sourceId, "img-doc-2");
    expect(removedDoc2).toEqual({ removedAssets: 1, removedFiles: 1, freedBytes: pngSize });
    expect(fs.existsSync(sharedPath)).toBe(false);
    expect(cache.imageCacheStats(sourceId, "cubox", { cacheImages: true })).toMatchObject({ cached: 0, failed: 0, limited: 0, bytes: 0 });
  });

  it("does nothing when caching is disabled and leaves existing cached images intact", async () => {
    const sourceId = makeSource("cubox");
    insertDoc(sourceId, "img-doc-off");
    const fake = fakeTransport(() => imageResponse(JPEG));
    const disabled = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-off", "![a](https://cdn.test/a.jpg)", { config: {}, transport: fake.fn }));
    expect(disabled).toEqual({ enabled: false, candidates: 0, cached: 0, reused: 0, failed: 0, limited: 0, truncated: 0, aborted: false, complete: true });
    expect(fake.calls).toHaveLength(0);
    expect(assetsOf("img-doc-off")).toHaveLength(0);

    await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-off", "![a](https://cdn.test/a.jpg)", { transport: fake.fn }));
    expect(assetsOf("img-doc-off")).toHaveLength(1);
    const again = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-off", "![a](https://cdn.test/a.jpg)", { config: { cacheImages: false }, transport: fake.fn }));
    expect(again.enabled).toBe(false);
    expect(again.cached).toBe(0);
    expect(assetsOf("img-doc-off")).toHaveLength(1);
    expect(cache.listCachedDocumentAssets("img-doc-off")).toHaveLength(1);
  });

  it("records per-image failures without throwing, then retries only unfinished candidates", async () => {
    const sourceId = makeSource("cubox");
    insertDoc(sourceId, "img-doc-retry", JSON.stringify({ custom: "keep", imageCacheComplete: true }));
    const routes = new Map<string, () => FakeResponse>([
      ["/ok.jpg", () => imageResponse(JPEG)],
      ["/missing.jpg", () => ({ status: 404, headers: {}, body: Buffer.from("missing") })],
      ["/wrong.png", () => imageResponse(JPEG, "image/png")],
      ["/svg", () => imageResponse(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), "image/svg+xml")],
      ["/too.jpg", () => imageResponse(Buffer.concat([JPEG, Buffer.alloc(200)]) as Buffer, "image/jpeg")],
    ]);
    const fake = fakeTransport((url) => routes.get(url.pathname)!() ?? { status: 404, headers: {}, body: Buffer.from("missing") });
    const content = "![ok](https://cdn.test/ok.jpg) ![missing](https://cdn.test/missing.jpg) ![wrong](https://cdn.test/wrong.png) ![svg](https://cdn.test/svg) ![too](https://cdn.test/too.jpg)";
    const input = runInput(sourceId, "img-doc-retry", content, { transport: fake.fn, maxImageBytes: 150 });
    const failed = await cache.applyDocumentImageCache(input);
    expect(failed).toMatchObject({ enabled: true, candidates: 5, cached: 1, reused: 0, failed: 4, limited: 0, complete: false });
    expect(failed.truncated).toBe(0);
    expect(fake.calls).toHaveLength(5);
    const failedRows = assetsOf("img-doc-retry");
    expect(failedRows).toHaveLength(5);
    expect(failedRows.filter((row) => row.status === "cached")).toHaveLength(1);
    for (const row of failedRows.filter((item) => item.status === "failed")) {
      expect(row.file_name).toBeNull();
      expect(row.error).toBeTruthy();
      expect(String(row.error)).not.toContain("cdn.test");
      expect(String(row.error)).not.toMatch(/\/missing|wrong\.png|too\.jpg/);
    }
    // Failed/limited rows never appear in the public asset list.
    expect(cache.listCachedDocumentAssets("img-doc-retry").map((asset) => asset.sourceUrl)).toEqual(["https://cdn.test/ok.jpg"]);
    expect(cache.imageCacheStats(sourceId, "cubox", { cacheImages: true })).toMatchObject({ cached: 1, failed: 4, limited: 0 });
    cache.setImageCacheMarker("img-doc-retry", JSON.parse((db.prepare("SELECT metadata FROM documents WHERE id = ?").get("img-doc-retry") as { metadata: string }).metadata), failed.complete);
    expect(cache.hasImageCacheComplete((db.prepare("SELECT metadata FROM documents WHERE id = ?").get("img-doc-retry") as { metadata: string }).metadata)).toBe(false);

    routes.set("/missing.jpg", () => imageResponse(PNG, "image/png"));
    routes.set("/wrong.png", () => imageResponse(PNG, "image/png"));
    routes.set("/svg", () => imageResponse(JPEG, "image/jpeg"));
    routes.set("/too.jpg", () => imageResponse(JPEG, "image/jpeg"));
    const retry = await cache.applyDocumentImageCache(input);
    expect(retry).toMatchObject({ candidates: 5, cached: 4, reused: 1, failed: 0, limited: 0, complete: true });
    expect(fake.calls).toHaveLength(9); // The already-cached image was not downloaded again.
    expect(fake.calls.slice(5).map((call) => call.url.pathname).sort()).toEqual(["/missing.jpg", "/svg", "/too.jpg", "/wrong.png"]);
    expect(assetsOf("img-doc-retry").every((row) => row.status === "cached" && row.file_name && !row.error)).toBe(true);
    expect(cache.listCachedDocumentAssets("img-doc-retry")).toHaveLength(5);
    const currentMeta = (db.prepare("SELECT metadata FROM documents WHERE id = ?").get("img-doc-retry") as { metadata: string }).metadata;
    cache.setImageCacheMarker("img-doc-retry", currentMeta, retry.complete);
    expect(cache.hasImageCacheComplete((db.prepare("SELECT metadata FROM documents WHERE id = ?").get("img-doc-retry") as { metadata: string }).metadata)).toBe(true);
  });

  it("enforces the per-source byte budget across documents and resumes when the limit grows", async () => {
    const sourceId = makeSource("cubox");
    insertDoc(sourceId, "img-doc-budget-1");
    insertDoc(sourceId, "img-doc-budget-2");
    const sixHundred = Buffer.concat([JPEG, Buffer.alloc(600_000)]);
    const fake = fakeTransport(() => imageResponse(sixHundred));
    const config = { cacheImages: true, imageCacheMaxMb: 1 };
    const content = "![one](https://cdn.test/one.jpg) ![two](https://cdn.test/two.jpg)";
    const first = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-budget-1", content, { config, transport: fake.fn }));
    expect(first).toMatchObject({ candidates: 2, cached: 1, failed: 0, limited: 1, complete: false });
    expect(assetsOf("img-doc-budget-1").filter((row) => row.status === "cached")).toHaveLength(1);
    expect(assetsOf("img-doc-budget-1").filter((row) => row.status === "limited")).toHaveLength(1);
    expect(cache.imageCacheStats(sourceId, "cubox", config)).toMatchObject({ cached: 1, failed: 0, limited: 1, bytes: 600_000 + JPEG.length, maxMb: 1 });

    const otherDoc = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-budget-2", "![other](https://cdn.test/other.jpg)", { config, transport: fake.fn }));
    expect(otherDoc).toMatchObject({ cached: 0, reused: 0, failed: 0, limited: 1, complete: false });
    expect(assetsOf("img-doc-budget-2")[0].file_name).toBeNull();

    const again = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-budget-1", content, { config, transport: fake.fn }));
    expect(again).toMatchObject({ cached: 0, reused: 1, limited: 1, complete: false });
    expect(assetsOf("img-doc-budget-1")).toHaveLength(2);

    const raised = { cacheImages: true, imageCacheMaxMb: 2 };
    const resumed = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-budget-1", content, { config: raised, transport: fake.fn }));
    expect(resumed).toMatchObject({ cached: 1, reused: 1, limited: 0, complete: true });
    expect(cache.imageCacheStats(sourceId, "cubox", raised)).toMatchObject({ cached: 2, limited: 1, bytes: 2 * (600_000 + JPEG.length) });
  });

  it("caps candidates per document while keeping the pass complete", async () => {
    const sourceId = makeSource("cubox");
    insertDoc(sourceId, "img-doc-many");
    const fake = fakeTransport(() => imageResponse(JPEG));
    const images: LoadedImageCandidate[] = Array.from({ length: cache.MAX_IMAGES_PER_DOCUMENT + 3 }, (_, index) => ({
      kind: "content",
      key: `https://cdn.test/many-${index}.jpg`,
      getRequest: () => ({ url: `https://cdn.test/many-${index}.jpg` }),
    }));
    const result = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-many", "", { images, transport: fake.fn }));
    expect(result).toMatchObject({ candidates: 200, cached: 200, failed: 0, limited: 0, truncated: 3, complete: true });
    expect(fake.calls).toHaveLength(200);
    expect(fake.calls.some((call) => call.url.pathname.includes("many-200"))).toBe(false);
    expect(assetsOf("img-doc-many")).toHaveLength(200);
    // All 200 rows reference one content-addressed file, which survives until the last row is removed.
    expect(new Set(assetsOf("img-doc-many").map((row) => row.file_name)).size).toBe(1);
  });

  it("caches CamScanner page originals from private requests without persisting tokens", async () => {
    const sourceId = makeSource("camscanner");
    insertDoc(sourceId, "img-doc-pages", JSON.stringify({ docId: "scan-native-1" }));
    const token = "CAMSCANNER-SECRET-TOKEN";
    const fake = fakeTransport((url) => {
      if (url.pathname !== "/download_file") return { status: 404, headers: {}, body: Buffer.from("missing") };
      const page = url.searchParams.get("file_name");
      expect(url.searchParams.get("token")).toBe(token);
      return imageResponse(page === "pageA.jpg" ? PNG : JPEG, page === "pageA.jpg" ? "image/png" : "image/jpeg");
    });
    const images: LoadedImageCandidate[] = [
      {
        kind: "page", key: "camscanner:page:pageA", pageIndex: 1,
        getRequest: () => ({ url: `https://img.test/download_file?token=${token}&file_name=pageA.jpg` }),
      },
      {
        kind: "page", key: "camscanner:page:pageB", pageIndex: 2,
        getRequest: () => ({ url: `https://img.test/download_file?token=${token}&file_name=pageB.jpg` }),
      },
    ];
    const input = runInput(sourceId, "img-doc-pages", "", {
      sourceType: "camscanner",
      contentFormat: "text",
      images,
      transport: fake.fn,
    });
    const result = await cache.applyDocumentImageCache(input);
    expect(result).toMatchObject({ enabled: true, candidates: 2, cached: 2, failed: 0, limited: 0, complete: true });
    expect(fake.calls.map((call) => call.url.pathname)).toEqual(["/download_file", "/download_file"]);
    const rows = assetsOf("img-doc-pages");
    expect(rows.map((row) => ({ kind: row.kind, source_url: row.source_url, page_index: row.page_index, status: row.status }))).toEqual([
      { kind: "page", source_url: "camscanner:page:pageA", page_index: 1, status: "cached" },
      { kind: "page", source_url: "camscanner:page:pageB", page_index: 2, status: "cached" },
    ]);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(JSON.stringify(rows)).not.toContain("download_file");
    expect(JSON.stringify(result)).not.toContain(token);
    const assets = cache.listCachedDocumentAssets("img-doc-pages");
    expect(assets.map((asset) => ({ kind: asset.kind, sourceUrl: asset.sourceUrl, pageIndex: asset.pageIndex }))).toEqual([
      { kind: "page", sourceUrl: "camscanner:page:pageA", pageIndex: 1 },
      { kind: "page", sourceUrl: "camscanner:page:pageB", pageIndex: 2 },
    ]);
    expect(JSON.stringify(assets)).not.toContain(token);
    expect(JSON.stringify(cache.imageCacheStats(sourceId, "camscanner", input.config))).not.toContain(token);

    // A failing page request that embeds the URL/token in its thrown error must stay URL-free in DB state.
    insertDoc(sourceId, "img-doc-pages-fail");
    const failTransport: ImageTransport = async (request) => {
      throw new Error(`request failed: ${request.url.href}`);
    };
    const failImages: LoadedImageCandidate[] = [{
      kind: "page", key: "camscanner:page:pageFail", pageIndex: 3,
      getRequest: () => ({ url: `https://img.test/download_file?token=${token}&file_name=pageFail.jpg` }),
    }];
    const failed = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-pages-fail", "", {
      sourceType: "camscanner", contentFormat: "text", images: failImages, transport: failTransport,
    }));
    expect(failed).toMatchObject({ candidates: 1, cached: 0, failed: 1, complete: false });
    const failedRow = assetsOf("img-doc-pages-fail")[0];
    expect(failedRow).toMatchObject({ kind: "page", source_url: "camscanner:page:pageFail", status: "failed", file_name: null });
    expect(String(failedRow.error)).not.toContain(token);
    expect(String(failedRow.error)).not.toContain("img.test");
    expect(JSON.stringify(failedRow)).not.toContain(token);
    expect(cache.listCachedDocumentAssets("img-doc-pages-fail")).toEqual([]);
  });

  it("reindexes reused CamScanner page assets when the source corrects the physical page order", async () => {
    const sourceId = makeSource("camscanner");
    insertDoc(sourceId, "img-doc-reindex");
    const token = "reindex-secret-token";
    const fake = fakeTransport((url) => {
      const name = url.searchParams.get("file_name");
      return imageResponse(name === "pageB.jpg" ? PNG : JPEG, name === "pageB.jpg" ? "image/png" : "image/jpeg");
    });
    const pageImages = (pages: string[]): LoadedImageCandidate[] =>
      pages.map((page, index) => ({
        kind: "page",
        key: `camscanner:page:${page}`,
        pageIndex: index + 1,
        getRequest: () => ({ url: `https://img.test/download_file?token=${token}&file_name=${page}.jpg` }),
      }));
    const applyPages = (pages: string[]) =>
      cache.applyDocumentImageCache(runInput(sourceId, "img-doc-reindex", "", {
        sourceType: "camscanner",
        contentFormat: "text",
        images: pageImages(pages),
        transport: fake.fn,
      }));

    expect(await applyPages(["pageA", "pageB"])).toMatchObject({ cached: 2, reused: 0, complete: true });
    expect(assetsOf("img-doc-reindex").map((row) => [row.source_url, row.page_index])).toEqual([
      ["camscanner:page:pageA", 1],
      ["camscanner:page:pageB", 2],
    ]);

    expect(await applyPages(["pageB", "pageA"])).toMatchObject({ candidates: 2, cached: 0, reused: 2, complete: true });
    expect(fake.calls).toHaveLength(2);
    expect(assetsOf("img-doc-reindex").map((row) => [row.source_url, row.page_index, row.status])).toEqual([
      ["camscanner:page:pageB", 1, "cached"],
      ["camscanner:page:pageA", 2, "cached"],
    ]);
    expect(cache.listCachedDocumentAssets("img-doc-reindex").map((asset) => [asset.sourceUrl, asset.pageIndex])).toEqual([
      ["camscanner:page:pageB", 1],
      ["camscanner:page:pageA", 2],
    ]);
  });

  it("tracks completion markers and clears one source without touching PDF caches or documents", async () => {
    const sourceId = makeSource("cubox");
    insertDoc(sourceId, "img-doc-clear-1", JSON.stringify({ keep: 1, imageCacheComplete: true }));
    insertDoc(sourceId, "img-doc-clear-2", JSON.stringify({ imageCacheComplete: false, nested: { a: 1 } }));
    insertDoc(sourceId, "img-doc-clear-3", "not-json");
    const rootPdf = path.join(dataDir, "attachments", USER_ID, sourceId, `${"a".repeat(64)}.pdf`);
    fs.mkdirSync(path.dirname(rootPdf), { recursive: true });
    fs.writeFileSync(rootPdf, "%PDF-1.7 original cached pdf");
    const fake = fakeTransport((url) => imageResponse(url.pathname.endsWith(".png") ? PNG : JPEG, url.pathname.endsWith(".png") ? "image/png" : "image/jpeg"));
    const result = await cache.applyDocumentImageCache(runInput(sourceId, "img-doc-clear-1", "![a](https://cdn.test/a.jpg) ![b](https://cdn.test/b.png)", { transport: fake.fn }));
    expect(result.complete).toBe(true);
    cache.setImageCacheMarker("img-doc-clear-1", JSON.stringify({ keep: 1, imageCacheComplete: true }), true);
    cache.setImageCacheMarker("img-doc-clear-2", JSON.stringify({ imageCacheComplete: false, nested: { a: 1 } }), true);
    const updatedBefore = (db.prepare("SELECT updated_at FROM documents WHERE id = ?").get("img-doc-clear-1") as { updated_at: string }).updated_at;
    const metadata3 = (db.prepare("SELECT metadata FROM documents WHERE id = ?").get("img-doc-clear-3") as { metadata: string }).metadata;

    const imagesDir = cache.imageCacheDirectory(dataDir, USER_ID, sourceId);
    expect(fs.existsSync(imagesDir)).toBe(true);
    const statsBefore = cache.imageCacheStats(sourceId, "cubox", { cacheImages: true });
    const cleared = await cache.clearSourceImages(dataDir, USER_ID, sourceId);
    expect(cleared).toEqual({ removedAssets: 2, removedFiles: 2, freedBytes: statsBefore.bytes });
    expect(cache.imageCacheStats(sourceId, "cubox", { cacheImages: true })).toMatchObject({ cached: 0, failed: 0, limited: 0, bytes: 0 });
    expect(cache.listCachedDocumentAssets("img-doc-clear-1")).toEqual([]);
    expect(fs.existsSync(imagesDir)).toBe(false);
    expect(fs.existsSync(rootPdf)).toBe(true);
    expect(fs.readFileSync(rootPdf, "utf8")).toBe("%PDF-1.7 original cached pdf");
    expect(db.prepare("SELECT 1 FROM sources WHERE id = ?").get(sourceId)).toBeTruthy();

    const meta1 = JSON.parse((db.prepare("SELECT metadata FROM documents WHERE id = ?").get("img-doc-clear-1") as { metadata: string }).metadata);
    expect(meta1).toEqual({ keep: 1 });
    const meta2 = JSON.parse((db.prepare("SELECT metadata FROM documents WHERE id = ?").get("img-doc-clear-2") as { metadata: string }).metadata);
    expect(meta2).toEqual({ nested: { a: 1 } });
    expect((db.prepare("SELECT metadata, updated_at FROM documents WHERE id = ?").get("img-doc-clear-1") as { metadata: string; updated_at: string }).updated_at).toBe(updatedBefore);
    expect((db.prepare("SELECT metadata FROM documents WHERE id = ?").get("img-doc-clear-3") as { metadata: string }).metadata).toBe(metadata3);
    expect(await cache.clearSourceImages(dataDir, USER_ID, sourceId)).toEqual({ removedAssets: 0, removedFiles: 0, freedBytes: 0 });
  });

  it("stores the completion marker without clobbering unrelated metadata or timestamps", () => {
    expect(cache.hasImageCacheComplete(null)).toBe(false);
    expect(cache.hasImageCacheComplete("not-json")).toBe(false);
    expect(cache.hasImageCacheComplete("[]")).toBe(false);
    expect(cache.hasImageCacheComplete('{"imageCacheComplete":true}')).toBe(true);
    expect(cache.hasImageCacheComplete('{"imageCacheComplete":"true"}')).toBe(false);
    const sourceId = makeSource("cubox");
    insertDoc(sourceId, "img-doc-marker", JSON.stringify({ keep: "yes" }));
    const before = db.prepare("SELECT metadata, updated_at FROM documents WHERE id = ?").get("img-doc-marker") as { metadata: string; updated_at: string };
    cache.setImageCacheMarker("img-doc-marker", before.metadata, true);
    const marked = db.prepare("SELECT metadata, updated_at FROM documents WHERE id = ?").get("img-doc-marker") as { metadata: string; updated_at: string };
    expect(JSON.parse(marked.metadata)).toEqual({ keep: "yes", imageCacheComplete: true });
    expect(marked.updated_at).toBe(before.updated_at);
    cache.setImageCacheMarker("img-doc-marker", marked.metadata, false);
    const unmarked = db.prepare("SELECT metadata, updated_at FROM documents WHERE id = ?").get("img-doc-marker") as { metadata: string; updated_at: string };
    expect(JSON.parse(unmarked.metadata)).toEqual({ keep: "yes" });
    expect(unmarked.updated_at).toBe(before.updated_at);
    cache.setImageCacheMarker("img-doc-marker", "broken json", true);
    expect(cache.hasImageCacheComplete((db.prepare("SELECT metadata FROM documents WHERE id = ?").get("img-doc-marker") as { metadata: string }).metadata)).toBe(true);
  });

  it("rejects traversal-shaped cache file names", () => {
    expect(cache.resolveCachedAssetPath(dataDir, USER_ID, "src", "../escape.jpg")).toBeNull();
    expect(cache.resolveCachedAssetPath(dataDir, USER_ID, "src", `${"a".repeat(64)}.svg`)).toBeNull();
    expect(cache.resolveCachedAssetPath(dataDir, USER_ID, "src", `${"A".repeat(64)}.jpg`)).toBeNull();
    expect(cache.resolveCachedAssetPath(dataDir, USER_ID, "src", "a.jpg")).toBeNull();
    expect(cache.resolveCachedAssetPath(dataDir, USER_ID, "src", "nested/" + `${"a".repeat(64)}.jpg`)).toBeNull();
    const good = cache.resolveCachedAssetPath(dataDir, USER_ID, "src", `${"a".repeat(64)}.webp`);
    expect(good).toBe(path.join(cache.imageCacheDirectory(dataDir, USER_ID, "src"), `${"a".repeat(64)}.webp`));
    expect(cache.imageCacheDirectory(dataDir, USER_ID, "src")).toBe(path.join(dataDir, "attachments", USER_ID, "src", "images"));
  });
});
