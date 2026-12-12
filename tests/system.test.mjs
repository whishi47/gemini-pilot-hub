import test from "node:test";
import assert from "node:assert/strict";
import { systemInspect } from "../core/runtime/system-inspect.mjs";
import { runDoctor } from "../core/doctor.mjs";

test("环境自检只返回就绪状态，去重检查元数据并执行路径校验", async () => {
    const info = await runDoctor();
    assert.equal(info.ok, true);
    assert.ok(!JSON.stringify(info).includes(process.cwd()));
    const args = { action: "file_stat", paths: ["package.json", "package.json"] };
    const result = await systemInspect(args, String);
    assert.equal(result.items.length, 1);
    await assert.rejects(systemInspect(args, () => { throw new Error("denied"); }), /denied/);
});
