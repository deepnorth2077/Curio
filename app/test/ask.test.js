// 6b-2 问领航员的界面（#277）：app/ask.js 的状态机和画面，以及外壳侧的两处改动（动手探索转交提问、事件排到时才填序号）。
// 实现者测试（Claude 写）。存储和流程函数的验收测试在 questions-*.test.js，这里不重复。
import test from "node:test";
import assert from "node:assert/strict";
import { createAsker, recentFor, stationGroups, qaHtml, askPanelHtml, stationHtml, recordsHtml, dayText, ASK_TEXT } from "../ask.js";
import { openSession } from "../session.js";
import { mountExploration } from "../exploration.js";
import { readQuestions } from "../questions.js";
import { STAR, STAR2, CONTENT, LRN, fakeAi, makeDeps, seededStore, gate, ofVerb, eventsOf } from "./question-kit.js";

const tick = () => new Promise((r) => setImmediate(r));
const q = (id, node_id, asked_at, extra = {}) => ({
  question_id: id, node_id, asked_at, question_text: "问" + id, question_text_id: "t" + id, question_text_ids: [], answer: null,
  answer_text: null, answer_text_ids: [], erased: false, ...extra,
});

test("recentFor：这颗星最近 3 条，从旧到新", () => {
  const items = [q("5", STAR, "5"), q("4", STAR2, "4"), q("3", STAR, "3"), q("2", STAR, "2"), q("1", STAR, "1")]; // 从新到旧
  assert.deepEqual(recentFor(items, STAR).map((x) => x.question_id), ["2", "3", "5"]);
  assert.deepEqual(recentFor(items, "none"), []);
});

test("stationGroups：组按最近一次提问从新到旧，组内从新到旧；没有星的归「别的问题」", () => {
  const items = [q("5", null, "5"), q("4", STAR2, "4"), q("3", STAR, "3"), q("2", STAR2, "2"), q("1", null, "1")];
  const g = stationGroups(items, (id) => ({ [STAR]: "染色体", [STAR2]: "几分之一" })[id] || null);
  assert.deepEqual(g.map((x) => [x.title, x.items.map((i) => i.question_id)]),
    [[ASK_TEXT.other, ["5", "1"]], ["几分之一", ["4", "2"]], ["染色体", ["3"]]]);
  assert.equal(stationGroups([q("1", "x.y", "1")], () => null)[0].title, "x.y", "发布包里没有这颗星时用 id");
});

test("qaHtml：文字转义；文字不在这台设备上写原话；没回答时才有「再问一次」；模型名用小字", () => {
  const evil = q("1", STAR, "2026-11-29T02:00:00.000Z", { question_text: "<b>为什么</b>" });
  const h = qaHtml(evil, { retry: true });
  assert.match(h, /&lt;b&gt;为什么&lt;\/b&gt;/);
  assert.doesNotMatch(h, /<b>为什么/);
  assert.match(h, new RegExp(ASK_TEXT.noAnswer));
  assert.match(h, /data-retry="1"/);
  const answered = q("2", STAR, "x", { answer: { text_id: "a", model: "deepseek-flash", at: "x" }, answer_text: null, question_text: null });
  const h2 = qaHtml(answered, { retry: true });
  assert.equal(h2.split(ASK_TEXT.missing).length - 1, 2, "问题和回答两段都不在：各写一次");
  assert.doesNotMatch(h2, /data-retry/);
  assert.match(h2, /<small class="qa-model">deepseek-flash<\/small>/);
});

test("dayText：几月几日；没有时间是空的", () => {
  assert.equal(dayText(new Date(2026, 10, 29, 9).toISOString()), "11月29日");
  assert.equal(dayText(null), "");
});

test("界面上的字没有「学习」二字", () => {
  const all = Object.values(ASK_TEXT).join("");
  assert.doesNotMatch(all, /学习/);
  const asker = { waiting: () => "问", notice: () => "x", busy: () => true, draft: () => "" };
  const html = askPanelHtml({ key: "k", title: ASK_TEXT.button, items: [q("1", STAR, "1")], asker, enabled: false, why: ASK_TEXT.readonly }) +
    stationHtml({ items: [q("1", STAR, "1")], titleOf: () => "星", asker }) +
    recordsHtml({ items: [q("1", STAR, "1")], titleOf: () => "星", confirming: "1", enabled: true });
  assert.doesNotMatch(html, /学习/);
  assert.match(html, /disabled/, "不能问时输入框和按钮置灰");
});

/* ---------------- createAsker：接真流程（questions.js）和假存储 ---------------- */

async function harness({ ai = fakeAi(), store = seededStore(), canAsk = () => true } = {}) {
  const deps = makeDeps({ ai });
  const session = await openSession(store, deps);
  let changes = 0;
  const asker = createAsker({
    session: () => session, canAsk, deps: () => deps,
    contextFor: (nodeId, where) => ({ age_band: "G3-4", context: nodeId ? { node: { id: nodeId }, where } : null }),
    onChange: () => { changes++; },
  });
  return { asker, ai, store, session, deps, changes: () => changes };
}

test("提问成功：问题和回答都存下，草稿清掉，没有提示；发给 AI 的带年龄段和上下文", async () => {
  const h = await harness();
  h.asker.setDraft("star:" + STAR, "为什么我的眼睛像妈妈？");
  await h.asker.ask("star:" + STAR, { text: "为什么我的眼睛像妈妈？", node_id: STAR, where: "star" });
  const snap = await h.store.snapshot();
  assert.equal(ofVerb(snap, "question.asked").length, 1);
  assert.equal(ofVerb(snap, "question.answered").length, 1);
  assert.equal(h.asker.draft("star:" + STAR), "");
  assert.equal(h.asker.notice("star:" + STAR), "");
  assert.equal(h.ai.calls[0].input.age_band, "G3-4");
  assert.deepEqual(h.ai.calls[0].input.context, { node: { id: STAR }, where: "star" });
  assert.equal(ofVerb(snap, "question.asked")[0].payload.node_id, STAR);
  assert.ok(h.changes() >= 2, "开始等和结束各通知一次");
});

test("存问题失败：不问 AI，孩子打的字留着，提示「没存上，再点一次」", async () => {
  const store = seededStore();
  store.failOn.commit = 1;
  const h = await harness({ store });
  await h.asker.ask("star:" + STAR, { text: "我的问题", node_id: STAR, where: "star" });
  assert.equal(h.ai.calls.length, 0);
  assert.equal(h.asker.draft("star:" + STAR), "我的问题");
  assert.equal(h.asker.notice("star:" + STAR), ASK_TEXT.saveFailed);
  assert.equal(ofVerb(await h.store.snapshot(), "question.asked").length, 0);
});

test("问 AI 失败：问题存着、草稿清掉，提示孩子那句话再加「问题先存着……」", async () => {
  const h = await harness({ ai: fakeAi(() => ({ ok: false, error: "unreachable" })) });
  await h.asker.ask("star:" + STAR, { text: "断网时问", node_id: STAR, where: "star" });
  assert.equal(h.asker.notice("star:" + STAR), "信号没连上，等一下再试。" + ASK_TEXT.keepHint);
  assert.equal(h.asker.draft("star:" + STAR), "");
  const items = readQuestions(await h.store.snapshot());
  assert.equal(items.length, 1);
  assert.equal(items[0].answer, null);
});

test("再问一次：同一个问题补上回答，问题没有多出一条；提示清掉", async () => {
  let fail = true;
  const h = await harness({ ai: fakeAi(() => (fail ? { ok: false, error: "timeout" } : { ok: true, answer: "补上的回答" })) });
  await h.asker.ask("star:" + STAR, { text: "等会儿再问", node_id: STAR, where: "star" });
  const [first] = readQuestions(await h.store.snapshot());
  fail = false;
  await h.asker.retry("q:" + first.question_id, { question_id: first.question_id, node_id: STAR, question_text: first.question_text });
  const items = readQuestions(await h.store.snapshot());
  assert.equal(items.length, 1);
  assert.equal(items[0].question_id, first.question_id);
  assert.equal(items[0].answer_text, "补上的回答");
  assert.equal(h.asker.notice("q:" + first.question_id), "");
});

test("一次只问一个：等回答时外壳的提问不受理；模块送来的照样先存，AI 回 busy，提示「先存着」", async () => {
  const g = gate();
  let n = 0;
  const h = await harness({ ai: fakeAi(() => (n++ === 0 ? g.promise : { ok: false, error: "busy" })) });
  const first = h.asker.ask("star:" + STAR, { text: "第一个", node_id: STAR, where: "star" });
  await tick(); await tick();
  assert.equal(h.asker.busy(), true);
  assert.equal(h.asker.waiting("star:" + STAR), "第一个");
  await h.asker.ask("star:" + STAR2, { text: "外壳的第二个", node_id: STAR2, where: "star" });
  assert.equal(ofVerb(await h.store.snapshot(), "question.asked").length, 1, "外壳的按钮置灰：第二个没存");
  await h.asker.ask("act:" + STAR, { text: "模块里的", content: CONTENT, where: "activity", fromModule: true });
  assert.equal(h.asker.notice("act:" + STAR), "上一个问题还在等回答，请稍等。" + ASK_TEXT.keepHint);
  g.resolve({ ok: true, answer: "第一个的回答" });
  await first;
  const items = readQuestions(await h.store.snapshot());
  assert.deepEqual(items.map((x) => [x.question_text, x.answer_text]), [["模块里的", null], ["第一个", "第一个的回答"]]);
  assert.equal(h.asker.busy(), false);
});

test("只读窗口（不能写）：不存、不问，提示「请在正在用的那个窗口里问」", async () => {
  const h = await harness({ canAsk: () => false });
  await h.asker.ask("star:" + STAR, { text: "能问吗", node_id: STAR, where: "star" });
  assert.equal(h.ai.calls.length, 0);
  assert.equal(h.asker.notice("star:" + STAR), ASK_TEXT.readonly);
  assert.equal(eventsOf(await h.store.snapshot()).length, 0);
});

test("问题太长（没存）：字留着，提示「问题太长啦」", async () => {
  const h = await harness();
  const long = "字".repeat(201);
  h.asker.setDraft("star:" + STAR, long);
  await h.asker.ask("star:" + STAR, { text: long, node_id: STAR, where: "star" });
  assert.equal(h.asker.notice("star:" + STAR), "问题太长啦，说短一点再问。");
  assert.equal(h.asker.draft("star:" + STAR), long);
  assert.equal(h.ai.calls.length, 0);
});

/* ---------------- 动手探索：转交提问；和提问交错写入时序号不撞 ---------------- */

const LEGACY = { ...CONTENT, activity_id: "act.simulation.chromosome-pack-01" }; // 1.1 的老活动按站数表认

function frameHost({ contract = "activity/1.2", onQuestion, session, activityCompleted = false, content = contract === "activity/1.2" ? CONTENT : LEGACY }) {
  const win = new EventTarget(), frame = new EventTarget();
  const messages = [];
  let serial = 0;
  win.setTimeout = () => 1; win.clearTimeout = () => {};
  win.requestAnimationFrame = (fn) => setTimeout(fn, 0); win.cancelAnimationFrame = clearTimeout;
  frame.setAttribute = () => {}; frame.style = {}; frame.remove = () => {};
  frame.contentWindow = { postMessage: (m) => messages.push(m) };
  const signal = (type, payload = {}) => {
    const e = new Event("message");
    Object.assign(e, { origin: "null", source: frame.contentWindow, data: { contract, type, payload } });
    win.dispatchEvent(e);
  };
  const statuses = [];
  const handle = mountExploration({
    container: { ownerDocument: { defaultView: win, createElement: () => frame }, append() {} },
    manifest: { id: content.activity_id, contract, ...(contract === "activity/1.2" ? { kit: 2, station_count: 3 } : {}), type: "simulation",
      version: content.activity_version, targets: [content.node_id], age_band: "G3-4", pedagogy: "explain", emits: ["observed"] },
    html: "<!DOCTYPE html><html><body></body></html>", session,
    now: () => new Date(0).toISOString(),
    ids: { attempt: () => "att_00000000000000000000000001", event: () => "evt_7" + String(++serial).padStart(25, "0") },
    content, onQuestion, activityCompleted, onStatus: (s) => statuses.push(s),
    palette: null, scheme: "light",
  });
  return { handle, messages, signal, statuses, start: async () => {
    signal("ready"); frame.dispatchEvent(new Event("load"));
    for (let i = 0; i < 400 && !statuses.includes("active"); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(statuses.includes("active"), "活动开始了");
  } };
}

test("1.2 模块：外壳给了 onQuestion 才告诉模块能问；note_question 转给外壳（领过星卡的重玩也转）", async () => {
  const fakeSession = { identity: { learner_id: LRN, device_id: "d" }, committer: { nextSeq: 1, submit: async () => "accepted", freeze() {} } };
  const got = [];
  const a = frameHost({ session: fakeSession, onQuestion: (t) => got.push(t), activityCompleted: true });
  await a.start();
  assert.equal(a.messages.find((m) => m.type === "init").payload.question_available, true);
  a.signal("note_question", { text: "为什么是三份？" });
  a.signal("note_question", { text: 42 });
  a.signal("note_question", { text: "x", extra: 1 });
  assert.deepEqual(got, ["为什么是三份？"], "只收 {text: 字符串}");

  const b = frameHost({ session: fakeSession });
  await b.start();
  assert.equal(b.messages.find((m) => m.type === "init").payload.question_available, false, "没给 onQuestion：照旧 false");

  const got11 = [];
  const c = frameHost({ contract: "activity/1.1", session: fakeSession, onQuestion: (t) => got11.push(t) });
  await c.start();
  assert.equal(c.messages.find((m) => m.type === "init").payload.question_available, false, "1.1（生命座三颗）不接");
  c.signal("note_question", { text: "问" });
  assert.deepEqual(got11, []);
});

test("提问在等存储时，动手探索记一站：两条都存下，序号连着，提交器没有被冻住", async () => {
  const store = seededStore();
  const g = gate();
  const commit = store.commit.bind(store);
  let first = false;
  // 打开闸门以后的第一笔写入（提问）卡在存储里，这时活动发来一站
  store.commit = async (...args) => { if (first) { first = false; await g.promise; } return commit(...args); };
  const deps = makeDeps({ ai: fakeAi() });
  const session = await openSession(store, deps);
  const host = frameHost({ session, onQuestion: () => {} });
  await host.start(); // attempt.started 已经存下
  const asker = createAsker({ session: () => session, canAsk: () => true, deps: () => deps,
    contextFor: () => ({ age_band: "G3-4", context: null }), onChange() {} });
  first = true;
  const asking = asker.ask("act:" + STAR, { text: "我有个问题", content: CONTENT, where: "activity", fromModule: true });
  await tick();
  host.signal("event", { verb: "observed", result: { station: 1, item: "station-complete" } });
  await tick();
  g.resolve();
  await asking;
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(session.committer.frozen, false);
  assert.ok(!host.statuses.includes("failed"), "活动没有停下");
  const evs = eventsOf(await store.snapshot());
  assert.deepEqual(evs.map((e) => e.verb), ["attempt.started", "question.asked", "sim.observed", "question.answered"]);
  assert.deepEqual(evs.map((e) => e.device_seq), [1, 2, 3, 4]);
});
