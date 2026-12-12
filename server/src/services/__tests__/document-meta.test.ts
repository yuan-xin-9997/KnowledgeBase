import { describe, expect, it } from "vitest";
import { documentPathInfo } from "../document-meta.js";

describe("document path info", () => {
  it("keeps the path stored by local and SMB connectors", () => {
    expect(documentPathInfo(JSON.stringify({ relativePath: "资料\\金融\\2026\\年度报告.pdf" }), "/mnt/nas/资料/金融/2026/年度报告.pdf", "file", "年度报告"))
      .toEqual({ folder: "资料/金融/2026", relativePath: "资料/金融/2026/年度报告.pdf" });
  });

  it("strips the SMB base path when only the external id survives", () => {
    expect(documentPathInfo(null, "团队共享/资料/金融/年度报告.pdf", "file", "年度报告", "团队共享/"))
      .toEqual({ folder: "资料/金融", relativePath: "资料/金融/年度报告.pdf" });
  });

  it("builds article locations from the collection folder", () => {
    expect(documentPathInfo(JSON.stringify({ folder: "阅读/深度文章" }), "card-1", "article", "如何做知识管理"))
      .toEqual({ folder: "阅读/深度文章", relativePath: "阅读/深度文章/如何做知识管理" });
    expect(documentPathInfo(JSON.stringify({ repository: "产品手册" }), "100/200", "article", "快速开始"))
      .toEqual({ folder: "产品手册", relativePath: "产品手册/快速开始" });
  });

  it("falls back to the title when a source exposes no location", () => {
    expect(documentPathInfo(null, "card-2", "article", "一篇没有目录的文章"))
      .toEqual({ folder: "", relativePath: "一篇没有目录的文章" });
  });
});
