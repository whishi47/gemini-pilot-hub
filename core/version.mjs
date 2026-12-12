// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";

// 服务、浏览器桥和外部 MCP 客户端均以当前安装包为唯一版本来源。
const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8").replace(/^\uFEFF/, ""));
if (!pkg.version) { throw new Error("安装包缺少版本信息"); }
export const APP_VERSION = pkg.version;
