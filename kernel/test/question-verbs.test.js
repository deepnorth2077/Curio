// 6b-1（#86，docs/specs/questions.md 第 2 节）：question.asked、question.answered、question.erased、text.erased 的校验。
// 验收测试的作者写，实现者不改（受保护路径）。样例全在 question-verbs.fixtures.json，手写；
// 同一份样例 Python 那边（tools/tests/test_questions_backup.py）也核对一遍 schemas/event.schema.json 和 backup_ref 的事件检查。
// 跑法：node --test kernel/test/question-verbs.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLog } from "../js/log.js";
import { checkEnvelope, checkVerb, SLICE_VERBS } from "../js/validate.js";

const { cases } = JSON.parse(readFileSync(new URL("./question-verbs.fixtures.json", import.meta.url), "utf8"));

test("样例文件自身：有通过也有不通过的样例，四个动词都有", () => {
  assert.ok(cases.length >= 40);
  for (const verb of ["question.asked", "question.answered", "question.erased", "text.erased"]) {
    assert.ok(cases.some((c) => c.event.verb === verb && c.ok), `${verb} 缺通过样例`);
    assert.ok(cases.some((c) => c.event.verb === verb && !c.ok), `${verb} 缺不通过样例`);
  }
});

test("SLICE_VERBS 认三个提问动词和 text.erased", () => {
  for (const v of ["question.asked", "question.answered", "question.erased", "text.erased"]) {
    assert.ok(SLICE_VERBS.includes(v), `${v} 不在 SLICE_VERBS 里`);
  }
});

for (const c of cases) {
  test(`${c.ok ? "接收" : "拒收"}：${c.name}`, () => {
    const verdict = checkEnvelope(c.event) || checkVerb(c.event);
    const res = createLog().check(JSON.stringify(c.event));
    if (c.ok) {
      assert.equal(verdict, null, `校验说：${verdict}`);
      assert.equal(res.result, "accepted");
    } else {
      assert.notEqual(verdict, null, "应该被校验拒收");
      assert.equal(res.result, "quarantined");
      assert.equal(res.reason, "invalid");
    }
  });
}

test("摄入：question.asked 活动形式进日志后原样可取（不被改写）", () => {
  const c = cases.find((x) => x.name.startsWith("asked 活动里"));
  const log = createLog();
  assert.equal(log.ingest(JSON.stringify(c.event)).result, "accepted");
  assert.deepEqual(log.events()[0], c.event);
});
