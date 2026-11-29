// 6b-1（#86，docs/specs/questions.md 第 1、4、7 节）：提问流程、回答存下来、删除。
// 验收测试（测试代理按 questions.md 第 3 稿写），实现者不能改期望值。
// 用假存储（app/test/fake-backup-store.js，加了文字支持）、假的 ai.ask 和手写的固定事件；期望值来自规格和手算。
// 只依赖的接口名：session.js 的 openSession；questions.js 的 askQuestion、retryQuestion
//   askQuestion(session, deps, {question, content?, node_id?, context?})，retryQuestion(session, deps, {question_id, context?})，
//   deps = {ids: {event, text, question}, now, getSettings, ai}；session.committer.submit(raw, receipt, {deleteTexts})。
// 对应验收表的行在每条测试名里写明。跑法：node --test app/test/questions-flow.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { openSession } from "../session.js";
import { askQuestion, retryQuestion } from "../questions.js";
import { projectMastery } from "../../kernel/js/mastery.js";
import { projectQuestions } from "../../kernel/js/questions.js";
import {
  LRN, DEVB, CG, STAR, STAR2, CONTENT, QUIZ_CONTENT, at, evt, qid, tid, attId, raw, askedRaw, answeredRaw, erasedRaw,
  textObj, localReceipt, seededStore, makeDeps, fakeAi, gate, eventsOf, ofVerb, visible, textIds,
} from "./question-kit.js";

/** 等一个调用结束，不管它成功还是抛错。 */
const settle = (p) => Promise.resolve(p).then((value) => ({ value, threw: false }), (error) => ({ error, threw: true }));
const failed = (r) => r.threw || r.value?.ok === false;
const tick = () => new Promise((r) => setTimeout(r, 0));

async function open(store, ai, settings) {
  const deps = makeDeps({ ai, settings });
  const session = await openSession(store, { ids: deps.ids, now: deps.now });
  return { session, deps, store, ai };
}

/** 家长删除：用手写的 question.erased 原文，deleteTexts 是这个问题的全部文字（questions.md 第 7 节）。 */
function eraseQuestion(session, Q, ids, n = 900) {
  const e = erasedRaw(n, Q, { seq: session.committer.nextSeq, at: at(5000 + n) });
  return session.committer.submit(e, localReceipt(n, 5000 + n), { deleteTexts: ids });
}
const idsOf = (snapshot, Q) => {
  const q = projectQuestions(eventsOf(snapshot), LRN).questions.find((x) => x.question_id === Q);
  return [...q.question_text_ids, ...q.answer_text_ids];
};

// ---------------------------------------------------------------- 提问：事件的形状、掌握度

test("验收：「在活动里提问」：question.asked 带 content、不带 attempt_id、payload 没有 node_id；掌握度不变", async () => {
  // 已有：STAR2 上一次做完的测验（答对一题，首答正确率 1，手算：点亮）；STAR 的活动里还有一次没做完的尝试
  const events = [
    raw(1, "attempt.started", { mode: "first" }, { attempt_id: attId(1), content: QUIZ_CONTENT }),
    raw(2, "item.answered", { item_id: "q1", response: "a", correct: true, try: 1, hints_used: 0 }, { attempt_id: attId(1), content: QUIZ_CONTENT }),
    raw(3, "attempt.completed", { duration_ms: 60000 }, { attempt_id: attId(1), content: QUIZ_CONTENT }),
    raw(4, "attempt.started", { mode: "first" }, { attempt_id: attId(2), content: CONTENT }),
  ];
  const store = seededStore({ events, nextSeq: 5 });
  const ai = fakeAi(() => ({ ok: true, answer: "染色体是一条一条的线。" }));
  const { session, deps } = await open(store, ai);
  const before = projectMastery(eventsOf(await store.snapshot()));
  assert.equal(before.nodes[STAR2].state, "lit", "测试自己的前提：手算这颗星已点亮");
  assert.equal(before.nodes[STAR].state, "untouched", "没做完的尝试不算");

  const r = await askQuestion(session, deps, { question: "为什么有 23 对染色体？", content: CONTENT, context: { where: "activity" } });
  assert.equal(r.ok, true);

  const snap = await store.snapshot();
  const asked = ofVerb(snap, "question.asked");
  assert.equal(asked.length, 1);
  const e = asked[0];
  assert.deepEqual(e.content, CONTENT, "带这次活动的来源");
  assert.equal("attempt_id" in e, false, "不带 attempt_id");
  assert.deepEqual(Object.keys(e.payload).sort(), ["question_id", "text_id"], "payload 没有 node_id");
  assert.deepEqual(e.actor, { type: "learner", id: LRN });
  assert.equal(e.device_seq, 6, "5 号被打开外壳时补写的 attempt.abandoned 占了（没做完的那次尝试）");
  assert.deepEqual(projectMastery(eventsOf(snap)), before, "掌握度的结果一点没变");
});

test("验收：「在星球页上提问」：不带 content，payload 有 node_id", async () => {
  const store = seededStore();
  const { session, deps } = await open(store, fakeAi());
  await askQuestion(session, deps, { question: "分数是什么？", node_id: STAR2 });
  const e = ofVerb(await store.snapshot(), "question.asked")[0];
  assert.equal("content" in e, false);
  assert.equal("attempt_id" in e, false);
  assert.equal(e.payload.node_id, STAR2);
});

// ---------------------------------------------------------------- 第 2 行：写入失败

test("验收 2：「提问时存储写入失败」：不调 ai.ask，输入保留（失败或 reject），存储里什么都没多；再点一次能成功", async () => {
  const store = seededStore();
  const ai = fakeAi();
  const { session, deps } = await open(store, ai);
  const before = store.dumpAll();
  const input = "为什么影子会变长？"; // 调用方（界面）手里的字
  store.failOn.commit = 1;
  const out = await settle(askQuestion(session, deps, { question: input, node_id: STAR }));
  assert.ok(failed(out), "要么 reject，要么返回 ok:false，不能当成成功");
  assert.equal(ai.calls.length, 0, "没存上就不能问 AI");
  assert.deepEqual(store.dumpAll(), before, "事件、收据、文字、序号一样都没多");
  assert.equal(session.committer.nextSeq, 1, "内存里的序号也没往前走");
  assert.equal(input, "为什么影子会变长？");
  // 「没存上，再点一次」：同样的字再来一遍
  const again = await askQuestion(session, deps, { question: input, node_id: STAR });
  assert.equal(again.ok, true);
  assert.equal(ai.calls.length, 1);
  assert.equal(ai.calls[0].input.question, input);
  const snap = await store.snapshot();
  assert.equal(ofVerb(snap, "question.asked").length, 1);
  assert.equal(ofVerb(snap, "question.asked")[0].device_seq, 1, "序号接着原来的走，没有跳号");
});

// ---------------------------------------------------------------- 第 3 行：回答和模型名

test("验收 3：「AI 回答」：model 是发请求那一刻的模型名（ai.ask 回来前换了配置也不变）；回答文字在 texts 里", async () => {
  const store = seededStore();
  const ai = fakeAi(async () => {
    deps.state.settings = { model: "换掉以后的模型" }; // 请求在路上时家长换了配置
    return { ok: true, answer: "  因为染色体成对出现。  " };
  });
  const { session, deps } = await open(store, ai, { model: "发请求时的模型" });
  const r = await askQuestion(session, deps, { question: "为什么成对？", node_id: STAR });
  assert.equal(r.ok, true);
  const snap = await store.snapshot();
  const [a] = ofVerb(snap, "question.answered");
  assert.ok(a, "有 question.answered");
  assert.equal(a.payload.model, "发请求时的模型");
  assert.deepEqual(a.actor, { type: "system", id: "sys:navigator" });
  assert.equal(a.payload.question_id, ofVerb(snap, "question.asked")[0].payload.question_id);
  const body = snap.texts.find((t) => t.text_id === a.payload.text_id);
  assert.ok(body, "回答文字在 texts 里");
  assert.equal(body.text, "因为染色体成对出现。", "去掉首尾空白");
  assert.equal(body.schema, "private-text/1");
  assert.equal(body.learner_id, LRN);
  assert.equal(snap.texts.length, 2, "只有问题和回答两段文字");
  // 回答的文字不在事件里
  assert.ok(!snap.inbox.join("").includes("因为染色体成对出现"));
});

test("验收 3（反例）：后一次提问用后来的模型名，不会沿用前一次的", async () => {
  const store = seededStore();
  const { session, deps } = await open(store, fakeAi(() => ({ ok: true, answer: "好" })), { model: "第一个模型" });
  await askQuestion(session, deps, { question: "一？", node_id: STAR });
  deps.state.settings = { model: "第二个模型" };
  await askQuestion(session, deps, { question: "二？", node_id: STAR });
  const models = ofVerb(await store.snapshot(), "question.answered").map((e) => e.payload.model);
  assert.deepEqual(models, ["第一个模型", "第二个模型"]);
});

// ---------------------------------------------------------------- 第 4 行：回答超长

const stored = async (store) => {
  const snap = await store.snapshot();
  const a = ofVerb(snap, "question.answered")[0];
  return snap.texts.find((t) => t.text_id === a.payload.text_id).text;
};
const cp = (s) => [...s].length;

test("验收 4：「AI 回答 600 个字，第 499、500 个是非 BMP 字符」：存前 499 个码点加「…」，没有半个字", async () => {
  const answer = "字".repeat(498) + "😀" + "😁" + "字".repeat(100); // 600 个码点，第 499、500 个是 emoji
  assert.equal(cp(answer), 600);
  const store = seededStore();
  const { session, deps } = await open(store, fakeAi(() => ({ ok: true, answer })));
  await askQuestion(session, deps, { question: "讲长一点", node_id: STAR });
  const text = await stored(store);
  assert.equal(text, "字".repeat(498) + "😀" + "…");
  assert.equal(cp(text), 500, "499 个码点加一个省略号");
  assert.ok(text.isWellFormed(), "没有单独的代理项（半个字）");
  assert.ok(!text.includes("😁"));
});

test("验收 4（边界）：恰好 500 个码点原样存；501 个码点按 499 + 「…」截；先去首尾空白再数", async () => {
  const exact = "字".repeat(499) + "😀";
  const over = "字".repeat(500) + "😀";
  for (const [answer, expected] of [
    [exact, exact],
    [over, "字".repeat(499) + "…"],
    ["\n\t " + exact + "  \n", exact],
    ["  " + over + " ", "字".repeat(499) + "…"],
  ]) {
    const store = seededStore();
    const { session, deps } = await open(store, fakeAi(() => ({ ok: true, answer })));
    await askQuestion(session, deps, { question: "边界", node_id: STAR });
    const text = await stored(store);
    assert.equal(text, expected);
    assert.ok(cp(text) <= 500);
    assert.ok(text.isWellFormed());
  }
});

// ---------------------------------------------------------------- 第 5、6 行：失败和再问一次

test("验收 5：「问 AI 失败」：只有 question.asked 和问题文字，没有回答；投影里 answer 为 null", async () => {
  for (const reply of [{ ok: false, error: "network" }, { ok: false, error: "busy" }, { ok: false, error: "timeout" }]) {
    const store = seededStore();
    const ai = fakeAi(() => reply);
    const { session, deps } = await open(store, ai);
    const out = await settle(askQuestion(session, deps, { question: "为什么月亮有圆缺？", node_id: STAR }));
    assert.ok(failed(out), `${reply.error}：要告诉调用方失败了`);
    const snap = await store.snapshot();
    assert.deepEqual(eventsOf(snap).map((e) => e.verb), ["question.asked"], `${reply.error}：只有一条提问事件`);
    assert.equal(snap.texts.length, 1);
    assert.equal(snap.texts[0].text, "为什么月亮有圆缺？");
    const [q] = projectQuestions(eventsOf(snap), LRN).questions;
    assert.equal(q.answer, null, "信号站据此显示「再问一次」");
    assert.deepEqual(q.answer_text_ids, []);
    assert.deepEqual(visible(snap).map((v) => [v.answered, v.question]), [[false, "为什么月亮有圆缺？"]]);
  }
});

test("验收 6：「再问一次成功」：同一个 question_id 有了回答，问题没有多出一条，用的是存着的问题文字", async () => {
  const store = seededStore();
  let n = 0;
  const ai = fakeAi(() => (n++ === 0 ? { ok: false, error: "network" } : { ok: true, answer: "这次答上来了。" }));
  const { session, deps } = await open(store, ai, { model: "模型甲" });
  await settle(askQuestion(session, deps, { question: "为什么会下雨？", node_id: STAR }));
  const snap1 = await store.snapshot();
  const [q1] = projectQuestions(eventsOf(snap1), LRN).questions;
  assert.equal(q1.answer, null);

  deps.state.settings = { model: "模型乙" }; // 再问时用的是再问那一刻的模型
  const r = await retryQuestion(session, deps, { question_id: q1.question_id });
  assert.equal(r.ok, true);
  assert.equal(ai.calls.length, 2);
  assert.equal(ai.calls[1].input.question, "为什么会下雨？", "用存着的那段问题文字");

  const snap2 = await store.snapshot();
  assert.equal(ofVerb(snap2, "question.asked").length, 1, "没有新建问题");
  const answered = ofVerb(snap2, "question.answered");
  assert.equal(answered.length, 1);
  assert.equal(answered[0].payload.question_id, q1.question_id);
  assert.equal(answered[0].payload.model, "模型乙");
  const proj = projectQuestions(eventsOf(snap2), LRN).questions;
  assert.equal(proj.length, 1);
  assert.equal(proj[0].question_id, q1.question_id);
  assert.equal(proj[0].answer.text_id, answered[0].payload.text_id);
  assert.deepEqual(visible(snap2).map((v) => [v.question, v.answer]), [["为什么会下雨？", "这次答上来了。"]]);
  assert.equal(snap2.texts.length, 2, "问题文字没有重复存");
});

// ---------------------------------------------------------------- 第 7 行：等回答时被删

test("验收 7：「问题等回答时被家长删了，回答才回来」：回答不存（没有 question.answered，也没有回答文字）", async () => {
  const store = seededStore();
  const g = gate();
  const ai = fakeAi(() => g.promise);
  const { session, deps } = await open(store, ai);
  const asking = settle(askQuestion(session, deps, { question: "等回答的问题", node_id: STAR }));
  while (ai.calls.length === 0) await tick();
  // 问题已经存着，回答还没回来：家长删除这个问题
  let snap = await store.snapshot();
  const Q = ofVerb(snap, "question.asked")[0].payload.question_id;
  await eraseQuestion(session, Q, idsOf(snap, Q));
  assert.deepEqual(textIds(await store.snapshot()), [], "问题文字删掉了");
  g.resolve({ ok: true, answer: "来晚了的回答" });
  await asking;
  snap = await store.snapshot();
  assert.equal(ofVerb(snap, "question.answered").length, 0, "没有 question.answered 事件");
  assert.deepEqual(textIds(snap), [], "也没有回答文字");
  assert.ok(!JSON.stringify(snap).includes("来晚了的回答"));
  assert.deepEqual(visible(snap), []);
});

test("验收 7（直接提交）：对已删的问题交 question.answered，不写事件也不写文字", async () => {
  const Q = qid(1);
  const store = seededStore({ events: [askedRaw(1, Q, tid(1)), erasedRaw(2, Q, { dev: DEVB, seq: 1 })], texts: [], nextSeq: 2 });
  const { session } = await open(store, fakeAi());
  const before = store.dumpAll();
  const late = answeredRaw(50, Q, tid(50), "某模型", { seq: session.committer.nextSeq });
  await settle(session.committer.submit(late, localReceipt(50), { putTexts: [textObj(tid(50), "迟到的回答")] }));
  assert.deepEqual(store.dumpAll(), before);
  assert.equal(session.log.events().some((e) => e.event_id === evt(50)), false, "日志里也没有");
});

// ---------------------------------------------------------------- 第 8 行：history

/** 一条问答：问法在 node 上，回答可以缺文字。day 控制隔了几天。 */
function qa(k, day, o = {}) {
  const Q = qid(k), T = tid(k * 10), R = tid(k * 10 + 1);
  const t = day * 86400;
  const events = [
    askedRaw(k * 10, Q, T, { dev: DEVB, seq: k * 10, at: at(t), ...(o.content ? { content: o.content } : { node: o.node ?? STAR }) }),
    answeredRaw(k * 10 + 1, Q, R, "旧模型", { dev: DEVB, seq: k * 10 + 1, at: at(t + 5) }),
  ];
  const texts = [textObj(T, `问题${k}`, { at: at(t) }), ...(o.noAnswerText ? [] : [textObj(R, `回答${k}`, { at: at(t + 5) })])];
  return { events, texts };
}
const gather = (...parts) => ({ events: parts.flatMap((p) => p.events), texts: parts.flatMap((p) => p.texts) });

test("验收 8：「同一颗星已有 5 条问答（1 条被删、1 条回答文字不在这台设备上）」：history 是两段都在、没删的最近 3 条，从旧到新", async () => {
  const q1 = qa(1, 0), q2 = qa(2, 1), q3 = qa(3, 2, { noAnswerText: true }), q4 = qa(4, 3), q5 = qa(5, 9);
  const other = qa(6, 10, { node: STAR2 }); // 别的星的，不能进来
  const erase = erasedRaw(70, qid(2), { dev: DEVB, seq: 70, at: at(4 * 86400) });
  const all = gather(q1, q2, q3, q4, q5, other);
  const store = seededStore({ events: [...all.events, erase], texts: all.texts });
  const ai = fakeAi(() => ({ ok: true, answer: "新回答" }));
  const { session, deps } = await open(store, ai);
  await askQuestion(session, deps, { question: "接着问", node_id: STAR });
  assert.deepEqual(ai.calls[0].input.history, [
    { q: "问题1", a: "回答1" },
    { q: "问题4", a: "回答4" },
    { q: "问题5", a: "回答5" },
  ]);
  assert.equal(ai.calls[0].input.question, "接着问");
});

test("验收 8（只取最近 3 条）：同一颗星有 5 条都好的问答，history 是最近 3 条，从旧到新", async () => {
  const all = gather(qa(1, 0), qa(2, 1), qa(3, 2), qa(4, 3), qa(5, 40));
  const store = seededStore({ events: all.events, texts: all.texts });
  const ai = fakeAi(() => ({ ok: true, answer: "新回答" }));
  const { session, deps } = await open(store, ai);
  await askQuestion(session, deps, { question: "接着问", node_id: STAR });
  assert.deepEqual(ai.calls[0].input.history.map((h) => h.q), ["问题3", "问题4", "问题5"]);
  // 刚问的这一条没有回答，下一次问的时候才进来
  await askQuestion(session, deps, { question: "再问一个", node_id: STAR });
  assert.deepEqual(ai.calls[1].input.history.map((h) => h.q), ["问题4", "问题5", "接着问"]);
  assert.deepEqual(ai.calls[1].input.history.at(-1), { q: "接着问", a: "新回答" });
});

test("验收 8（问题文字也不在）：问题文字取不到的那条同样跳过；「这段文字不在这台设备上」不会进 history", async () => {
  const gone = qa(2, 1);
  gone.texts = gone.texts.filter((t) => t.text_id !== tid(20)); // 问题文字不在
  const all = gather(qa(1, 0), gone, qa(3, 2));
  const store = seededStore({ events: all.events, texts: all.texts });
  const ai = fakeAi(() => ({ ok: true, answer: "新回答" }));
  const { session, deps } = await open(store, ai);
  await askQuestion(session, deps, { question: "接着问", node_id: STAR });
  assert.deepEqual(ai.calls[0].input.history.map((h) => h.q), ["问题1", "问题3"]);
  assert.ok(!JSON.stringify(ai.calls[0].input.history).includes("不在这台设备上"));
});

test("验收 8（活动里提的和星球页上提的算同一颗星）：content.node_id 和 payload node_id 都按 node_id 归星", async () => {
  const all = gather(qa(1, 0, { node: STAR }), qa(2, 1, { content: CONTENT }));
  const store = seededStore({ events: all.events, texts: all.texts });
  const ai = fakeAi(() => ({ ok: true, answer: "新回答" }));
  const { session, deps } = await open(store, ai);
  await askQuestion(session, deps, { question: "活动里接着问", content: CONTENT });
  assert.deepEqual(ai.calls[0].input.history.map((h) => h.q), ["问题1", "问题2"]);
});

test("验收 8：「不在任何星里的问题」history 为空（哪怕别处有别的问答）", async () => {
  const all = gather(qa(1, 0), qa(2, 1));
  const store = seededStore({ events: all.events, texts: all.texts });
  const ai = fakeAi(() => ({ ok: true, answer: "新回答" }));
  const { session, deps } = await open(store, ai);
  await askQuestion(session, deps, { question: "没有星的问题" });
  assert.deepEqual(ai.calls[0].input.history, []);
  const e = ofVerb(await store.snapshot(), "question.asked").at(-1); // 最后一条是刚问的
  assert.equal(e.payload.text_id.startsWith("txt_"), true);
  assert.equal("content" in e, false);
  assert.equal("node_id" in e.payload, false);
});

// ---------------------------------------------------------------- 第 9 行：家长删除

/** 本机问 Q1（有本机的回答 R1 和另一台设备的回答 R2），另有无关的 Q2。 */
function eraseFixture() {
  const Q1 = qid(1), Q2 = qid(2);
  const events = [
    askedRaw(1, Q1, tid(11), { node: STAR }),
    answeredRaw(2, Q1, tid(12), "模型甲", { seq: 2 }),
    answeredRaw(3, Q1, tid(13), "模型乙", { dev: DEVB, seq: 1 }), // 另一台设备上的回答
    askedRaw(4, Q2, tid(21), { node: STAR, dev: DEVB, seq: 2 }),
    answeredRaw(5, Q2, tid(22), "模型乙", { dev: DEVB, seq: 3 }),
  ];
  const texts = [
    textObj(tid(11), "问题一"), textObj(tid(12), "回答一（本机）"), textObj(tid(13), "回答一（另一台设备）"),
    textObj(tid(21), "问题二"), textObj(tid(22), "回答二"),
  ];
  return { Q1, Q2, events, texts, nextSeq: 3 };
}

test("验收 9：「家长删除一条（两条回答来自两台设备）」：只有一条 question.erased；问题和两段回答文字都不在 texts；信号站不显示；history 不含它", async () => {
  const fx = eraseFixture();
  const store = seededStore({ events: fx.events, texts: fx.texts, nextSeq: fx.nextSeq });
  const ai = fakeAi(() => ({ ok: true, answer: "新回答" }));
  const { session, deps } = await open(store, ai);
  const before = await store.snapshot();
  assert.deepEqual(idsOf(before, fx.Q1).sort(), [tid(11), tid(12), tid(13)], "测试自己的前提：这个问题有三段文字");

  await eraseQuestion(session, fx.Q1, idsOf(before, fx.Q1));
  const snap = await store.snapshot();
  assert.equal(snap.inbox.length, before.inbox.length + 1, "只多了一条事件");
  const erased = ofVerb(snap, "question.erased");
  assert.equal(erased.length, 1);
  assert.equal(erased[0].payload.question_id, fx.Q1);
  assert.deepEqual(erased[0].actor, { type: "caregiver", id: CG });
  assert.deepEqual(textIds(snap), [tid(21), tid(22)], "Q1 的三段文字都没了，Q2 的还在");
  assert.deepEqual(visible(snap).map((v) => v.question_id), [fx.Q2]);
  // 事件原样留着：问题和两条回答的事件都还在
  assert.equal(ofVerb(snap, "question.asked").length, 2);
  assert.equal(ofVerb(snap, "question.answered").length, 3);

  await askQuestion(session, deps, { question: "新的问题", node_id: STAR });
  assert.deepEqual(ai.calls[0].input.history, [{ q: "问题二", a: "回答二" }], "history 不含删掉的");
});

test("验收 9（同一个事务）：写入在事务里失败，事件和文字都不变", async () => {
  const fx = eraseFixture();
  const store = seededStore({ events: fx.events, texts: fx.texts, nextSeq: fx.nextSeq });
  const { session } = await open(store, fakeAi());
  const before = await store.snapshot();
  const ids = idsOf(before, fx.Q1);
  const dump = store.dumpAll();
  store.failOn.commit = 1;
  const out = await settle(eraseQuestion(session, fx.Q1, ids));
  assert.ok(failed(out), "写入失败要让调用方知道");
  assert.deepEqual(store.dumpAll(), dump, "事件、收据、序号、文字一样都没变");
  assert.equal(ofVerb(await store.snapshot(), "question.erased").length, 0);
  assert.equal(session.log.events().some((e) => e.verb === "question.erased"), false, "内存里的日志也没变");
  // 事务恢复以后同样的删除能成功
  await eraseQuestion(session, fx.Q1, ids);
  assert.deepEqual(textIds(await store.snapshot()), [tid(21), tid(22)]);
});

test("验收 9（不能分成两个事务）：删文字这一步失败时，要么事件和文字一起生效，要么都不变，不能只有一半", async () => {
  const fx = eraseFixture();
  const store = seededStore({ events: fx.events, texts: fx.texts, nextSeq: fx.nextSeq });
  const { session } = await open(store, fakeAi());
  const before = await store.snapshot();
  const ids = idsOf(before, fx.Q1);
  store.failOn.deleteTexts = 1; // 单独的删文字事务会在这里失败；一个事务就做完的写法根本不会走到这里
  await settle(eraseQuestion(session, fx.Q1, ids));
  const snap = await store.snapshot();
  const hasEvent = ofVerb(snap, "question.erased").length === 1;
  const allThere = ids.every((id) => textIds(snap).includes(id));
  const noneThere = ids.every((id) => !textIds(snap).includes(id));
  assert.ok((hasEvent && noneThere) || (!hasEvent && allThere),
    `一半生效：事件${hasEvent ? "在" : "不在"}，文字${allThere ? "都在" : noneThere ? "都不在" : "有的在有的不在"}`);
  if (!hasEvent) assert.equal(snap.nextSeq, fx.nextSeq, "事件没写进去，序号就不能往前走");
});

test("验收 9（迟到的问法）：删除以后才接收的 question.asked，文字一来就被清掉（questions.md 第 7 节清理时机）", async () => {
  const fx = eraseFixture();
  const store = seededStore({ events: fx.events, texts: fx.texts, nextSeq: fx.nextSeq });
  const { session } = await open(store, fakeAi());
  await eraseQuestion(session, fx.Q1, idsOf(await store.snapshot(), fx.Q1));
  // 同一个问题又来了一条问法（例如别处带来的），带着自己的文字
  const late = askedRaw(60, fx.Q1, tid(60), { seq: session.committer.nextSeq, at: at(7000) });
  await settle(session.committer.submit(late, localReceipt(60, 7000), { putTexts: [textObj(tid(60), "迟到的问法", { at: at(7000) })] }));
  const snap = await store.snapshot();
  assert.ok(!textIds(snap).includes(tid(60)), "被删问题的文字，接收以后马上清掉");
  assert.deepEqual(textIds(snap), [tid(21), tid(22)]);
  assert.deepEqual(visible(snap).map((v) => v.question_id), [fx.Q2]);
});
