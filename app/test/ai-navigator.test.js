import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { buildMessages } from "../ai-navigator.js";

// 黄金向量由验收测试代理照 docs/specs/ai.md 第 4.3 节逐字手写；实现者不能改期望值。
const dir = new URL("../vectors/ai/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();

test("黄金向量目录里有 8 个向量", () => {
  assert.equal(files.length, 8);
});

for (const file of files) {
  const v = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
  test(`buildMessages 黄金向量：${v.name}（${v.source}）`, () => {
    assert.deepStrictEqual(buildMessages(v.input), v.expected);
  });
}
