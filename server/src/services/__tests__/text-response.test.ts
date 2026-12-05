import { describe, expect, it } from "vitest";
import iconv from "iconv-lite";
import { contentTypeForText, isTextualContentType } from "../text-response.js";

describe("text response charset", () => {
  it("labels UTF-8 Markdown so browsers do not fall back to a legacy default", () => {
    expect(contentTypeForText("text/markdown", Buffer.from("---\ntitle: 五中转折信号\n---\n正文")))
      .toBe("text/markdown; charset=utf-8");
    expect(contentTypeForText("text/plain", Buffer.from("中文文本"))).toBe("text/plain; charset=utf-8");
    expect(contentTypeForText("text/html", Buffer.from("<p>中文</p>"))).toBe("text/html; charset=utf-8");
  });

  it("keeps an explicit charset from the source", () => {
    expect(contentTypeForText("text/html; charset=gbk", Buffer.from("<p>中文</p>")))
      .toBe("text/html; charset=gbk");
  });

  it("uses the detected encoding for legacy Chinese files", () => {
    const gbk = iconv.encode("五中转折信号、稳不稳看什么。这是一份政事堂的文字稿，需要逐段核对。", "gb18030");
    const big5 = iconv.encode("五中轉折信號、穩不穩看什麼。這是一份政事堂的文字稿，需要逐段核對。", "big5");
    expect(contentTypeForText("text/plain", gbk)).toBe("text/plain; charset=gb18030");
    expect(contentTypeForText("text/plain", big5)).toBe("text/plain; charset=big5");
  });

  it("does not treat a sample cut inside a UTF-8 character as a legacy file", () => {
    const sample = Buffer.from("五中转折信号", "utf8");
    expect(contentTypeForText("text/plain", sample.subarray(0, sample.length - 1)))
      .toBe("text/plain; charset=utf-8");
    expect(contentTypeForText("text/plain", sample.subarray(0, sample.length - 2)))
      .toBe("text/plain; charset=utf-8");
  });

  it("handles BOM and empty samples", () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("五中转折信号", "utf16le")]);
    expect(contentTypeForText("text/plain", utf16)).toBe("text/plain; charset=utf-16le");
    expect(contentTypeForText("text/plain", Buffer.alloc(0))).toBe("text/plain; charset=utf-8");
  });

  it("leaves binary, missing and already-labelled types alone", () => {
    expect(contentTypeForText("application/pdf", Buffer.from("%PDF-1.7"))).toBe("application/pdf");
    expect(contentTypeForText(null, Buffer.from("x"))).toBe("application/octet-stream");
    expect(contentTypeForText("text/plain", undefined)).toBe("text/plain");
    expect(isTextualContentType("image/svg+xml")).toBe(true);
    expect(isTextualContentType("application/pdf")).toBe(false);
  });
});
