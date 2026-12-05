import { readFileSync } from "node:fs";

const packageJson = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { version?: unknown };

const version = packageJson.version;
if (typeof version !== "string" || version.length === 0) {
  throw new Error("package.json 缺少有效的 version 字段");
}

/** 应用版本号的唯一来源：根目录 package.json。 */
export const APP_VERSION = version;
