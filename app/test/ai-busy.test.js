// 6b-1（#86，docs/specs/questions.md 第 4 节第 3 条）：外壳 AI 接口一次只问一个。
// 有一个问题还没回来时又收到另一个问题，回 { ok: false, error: "busy" }，不能把前一个问题的回答交给后一个。
// 验收测试的作者写，实现者不改（受保护路径）。
// 不测：同一个问题（文字完全相同）同时问两次——可以合并，也可以回 busy，规格没定。
// 跑法：node --test app/test/ai-busy.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { createAi } from "../ai-client.js";
import { defaultSettings } from "../ai-settings.js";

const settings = { ...defaultSettings(), key: "example-key" };
const reply = (text, status = 200) => status === 200
  ? Response.json({ choices: [{ message: { content: text } }] })
  : Response.json({ error: "服务出错" }, { status });
/** 等一个 promise，最多 200 毫秒；没等到就当它挂住了（A 没放行时 B 必须已经有结果）。 */
const soon = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r({ ok: false, error: "（挂住了，没有立刻返回）" }), 200))]);

/** 假的 fetch：每次请求都停住，等测试一个一个放行。 */
function setup() {
  const values = new Map();
  const sent = [];
  const waiting = [];
  const deps = {
    storage: { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, v) },
    now: () => Date.parse("2026-11-29T08:00:00Z"),
    fetch: (url, options) => {
      const messages = JSON.parse(options.body).messages;
      sent.push(messages.at(-1).content);
      return new Promise((resolve) => waiting.push(resolve));
    },
    setTimeout: (call) => call,
    clearTimeout: () => {},
  };
  return { deps, sent, release: (i, text, status) => waiting[i](reply(text, status)), pending: () => waiting.length };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("A 还没回来时问 B：B 立刻得到 busy，A 的回答只给 A", async () => {
  const f = setup();
  const ai = createAi(f.deps);
  const a = ai.ask("tutor.ask", { question: "问题甲", settings });
  await tick();
  assert.deepEqual(f.sent, ["问题甲"]);
  // A 还没放行，B 就必须已经有结果
  const b = await soon(ai.ask("tutor.ask", { question: "问题乙", settings }));
  assert.deepEqual(b, { ok: false, error: "busy" });
  assert.deepEqual(f.sent, ["问题甲"], "B 不能发出请求");
  f.release(0, "给甲的回答");
  const ra = await a;
  assert.equal(ra.ok, true);
  assert.equal(ra.answer, "给甲的回答");
});

test("A 完成以后可以问 B；B 得到的是自己的回答", async () => {
  const f = setup();
  const ai = createAi(f.deps);
  const a = ai.ask("tutor.ask", { question: "问题甲", settings });
  await tick();
  assert.equal((await soon(ai.ask("tutor.ask", { question: "问题乙", settings }))).error, "busy");
  f.release(0, "给甲的回答");
  assert.equal((await a).answer, "给甲的回答");
  const b = ai.ask("tutor.ask", { question: "问题乙", settings });
  await tick();
  assert.deepEqual(f.sent, ["问题甲", "问题乙"]);
  f.release(1, "给乙的回答");
  const rb = await b;
  assert.equal(rb.ok, true);
  assert.equal(rb.answer, "给乙的回答");
});

test("A 失败（服务返回 500）以后也能问 B，busy 不会卡住", async () => {
  const f = setup();
  const ai = createAi(f.deps);
  const a = ai.ask("tutor.ask", { question: "问题甲", settings });
  await tick();
  assert.equal((await soon(ai.ask("tutor.ask", { question: "问题乙", settings }))).error, "busy");
  f.release(0, "x", 500);
  assert.equal((await a).ok, false);
  const b = ai.ask("tutor.ask", { question: "问题乙", settings });
  await tick();
  assert.equal(f.pending(), 2);
  f.release(1, "给乙的回答");
  assert.equal((await b).answer, "给乙的回答");
});

test("B 收到 busy 的时候，A 的请求没有被取消或重发", async () => {
  const f = setup();
  const ai = createAi(f.deps);
  const a = ai.ask("tutor.ask", { question: "问题甲", settings });
  await tick();
  for (const q of ["问题乙", "问题丙"]) assert.equal((await soon(ai.ask("tutor.ask", { question: q, settings }))).error, "busy");
  assert.equal(f.pending(), 1);
  f.release(0, "给甲的回答");
  assert.equal((await a).answer, "给甲的回答");
});
