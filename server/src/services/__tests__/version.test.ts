import { describe, expect, it } from "vitest";
import openapi from "../../openapi.js";
import { APP_VERSION } from "../../version.js";

describe("应用版本号", () => {
  it("来自 package.json 且为 semver 格式", () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("OpenAPI 文档复用同一版本号", () => {
    expect(openapi.info.version).toBe(APP_VERSION);
  });
});
