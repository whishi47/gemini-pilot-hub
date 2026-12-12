// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
let checked = 0;

/** 仅扫描源码、脚本、测试与站点代码，不加载运行期的配置和用户文件。 */
function checkFolder(dir) {
    for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
        const target = path.join(dir, entry.name);
        if (entry.isDirectory() && path.basename(dir) === "tests") {
            checkFolder(target);
        } else if (entry.isFile() && /\.(?:[cm]?js)$/.test(entry.name)) {
            const result = spawnSync(process.execPath, ["--check", target], {stdio:"inherit", windowsHide:true});
            if (result.error) { throw result.error; }
            if (result.status !== 0) { process.exitCode = 1; }
            checked++;
        }
    }
}

for (const relative of ["core", "core/server", "core/runtime", "core/tools", "scripts", "tests", "docs"]) {
    const dir = path.join(root, relative);
    // 发布包没有测试和站点源码。只检查实际存在的目录。
    if (fs.existsSync(dir)) { checkFolder(dir); }
}
console.log(`[check] node --check ran on ${checked} files`);
