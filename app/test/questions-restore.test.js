// 6b-1（#86，docs/specs/questions.md 第 7、8 节，backup.md 第 5、6 节）：删除、清理、导出、恢复里和问答文字有关的行为。
// 验收测试（测试代理按 questions.md 第 3 稿写），实现者不能改期望值。
// 假存储：app/test/fake-backup-store.js（加了文字支持）；备份文件的明文是手工拼的（question-kit.js 的 docBytes），
// 导出以后用 peek 自己解开逐行核对，不靠被测的读取代码。
// 对应验收表的行写在每条测试名里。跑法：node --test app/test/questions-restore.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { openSession } from "../session.js";
import { askQuestion } from "../questions.js";
import { readBackup } from "../backup.js";
import { planRestore, runRestore, abandonRestore } from "../restore.js";
import { projectQuestions } from "../../kernel/js/questions.js";
import {
  LRN, OTHER_LRN, DEVL, DEVB, CG, STAR, QUIZ_CONTENT, at, qid, tid, attId, raw, askedRaw, answeredRaw, erasedRaw,
  textObj, localReceipt, seededStore, makeDeps, fakeAi, eventsOf, ofVerb, visible, textIds,
  sourceFile, exportBackup, peek, padding,
} from "./question-kit.js";
import { createFakeBackupStore } from "./fake-backup-store.js";

const NOW = at(200000);
const BATCH = "imp_00000000000000000000000007";
const never = () => false;
const plan = (snap, file) => planRestore(snap, file, { batchId: BATCH, now: NOW, inputKey: "123456" });

/** 取快照、算计划、要求计划成功。 */
async function planOf(store, file) {
  const p = plan(await store.snapshot(), file);
  assert.equal(p.ok, true, `计划应该成功：${JSON.stringify(p).slice(0, 200)}`);
  return p;
}
async function restoreAll(store, file, deps = { lockLost: never }) {
  return runRestore(store, await planOf(store, file), deps);
}
const textItems = (p) => p.items.filter((i) => i.text !== undefined).map((i) => i.text.text_id);
const proj = (snap, Q) => projectQuestions(eventsOf(snap), LRN).questions.find((q) => q.question_id === Q);
const abandon = async (store) => abandonRestore(store, await store.snapshot(), { now: at(210000) });
/** 做备份，自己解开：返回里面的 text_id，并核对 counts.text 等于实际行数。 */
async function exported(store, snapshot) {
  const p = await peek(await exportBackup(snapshot ?? (await store.snapshot())));
  assert.equal(p.manifest.counts.text, p.texts.length, "counts.text 等于实际的文字行数");
  assert.equal(p.end.lines, 1 + Object.values(p.manifest.counts).reduce((a, b) => a + b, 0));
  return { ids: p.texts.map((t) => t.text_id), texts: p.texts, doc: p.doc, peek: p };
}

// ================================================================ 第 10～13 行：删除先应用

test("验收 10：「本机删了问题 Q（问法 A）；旧备份带来 Q 的另一条问法 B（排序键更早）和一条回答」：Q 不显示，B 和回答不在 texts，计划里本来就没有，以后的备份里也没有", async () => {
  const Q = qid(1), Q2 = qid(2);
  const store = seededStore({
    events: [askedRaw(1, Q, tid(1), { node: STAR, at: at(10) }), erasedRaw(2, Q, { at: at(20) })],
    nextSeq: 3, texts: [], // 清理已经做过，问法 A 的文字没了
  });
  const file = await sourceFile({
    inbox: [
      askedRaw(31, Q, tid(31), { dev: DEVB, seq: 1, at: at(5), node: STAR }), // 问法 B，排序键比 A 早
      answeredRaw(32, Q, tid(32), "模型乙", { dev: DEVB, seq: 2, at: at(6) }),
      askedRaw(33, Q2, tid(33), { dev: DEVB, seq: 3, at: at(30), node: STAR }), // 无关的问答，要照常恢复
      answeredRaw(34, Q2, tid(34), "模型乙", { dev: DEVB, seq: 4, at: at(31) }),
    ],
    texts: [textObj(tid(31), "B：另一种问法"), textObj(tid(32), "回答（来自备份）"), textObj(tid(33), "无关的问题"), textObj(tid(34), "无关的回答")],
  });
  const p = await planOf(store, file);
  assert.deepEqual(textItems(p).sort(), [tid(33), tid(34)], "计划里本来就没有 B 和回答的文字，只有无关问答的");
  assert.deepEqual(await runRestore(store, p, { lockLost: never }), { ok: true });
  const snap = await store.snapshot();
  assert.deepEqual(textIds(snap), [tid(33), tid(34)], "B 和回答都不在 texts 里");
  assert.equal(proj(snap, Q).erased, true);
  assert.deepEqual(visible(snap).map((v) => v.question_id), [Q2], "Q 不显示，无关的照常显示");
  const out = await exported(store, snap);
  assert.deepEqual(out.ids, [tid(33), tid(34)], "以后的备份里也没有");
  assert.ok(!out.doc.includes("B：另一种问法") && !out.doc.includes("回答（来自备份）"));
});

/** 11、12 行共用：本机有悬空回答 answered(Q, R)；备份第 1 批是 erased(Q)，第 2 批是 asked(Q, T)。 */
async function danglingScenario() {
  const Q = qid(1);
  const R = tid(1);
  const store = seededStore({ events: [answeredRaw(1, Q, R, "模型甲", { at: at(10) })], nextSeq: 2, texts: [textObj(R, "悬空的回答文字")] });
  const inbox = [erasedRaw(100, Q, { dev: DEVB, seq: 1, at: at(20) }), ...padding(499, { firstSeq: 2 }), askedRaw(101, Q, tid(101), { dev: DEVB, seq: 501, at: at(21), node: STAR })];
  const file = await sourceFile({ inbox, texts: [textObj(tid(101), "后到的问法")] });
  const p = await planOf(store, file);
  // 测试自己的前提：分成两批，删除在第 1 批，问法在第 2 批
  assert.equal(p.batches.length, 2);
  assert.ok(p.batches[0].items.some((i) => i.inbox === inbox[0]), "erased(Q) 在第 1 批");
  assert.ok(p.batches[1].items.some((i) => i.inbox === inbox.at(-1)), "asked(Q, T) 在第 2 批");
  assert.deepEqual(textItems(p), [], "T 也不放进计划：Q 已经有删除记录");
  return { Q, R, store, file, p };
}
const NOTE = "悬空的回答文字";

test("验收 11：「本机有悬空回答，备份第 1 批 erased(Q)、第 2 批 asked(Q, T)，做完第 1 批就点不恢复了」：abandonRestore 返回以后（没重新打开外壳）texts 里没有 R，以后的备份里也没有（失锁打断）", async () => {
  const { Q, R, store, file } = await danglingScenario();
  const p = await planOf(store, file);
  const r = await runRestore(store, p, { lockLost: () => (store.calls.restoreBatch ?? 0) >= 1 }); // 第 1 批提交以后失锁
  assert.equal(r.ok, false);
  assert.equal(r.error, "lock_lost");
  assert.equal(r.wrote, 1);
  assert.notEqual((await store.snapshot()).restoring, null, "标记还在");
  assert.deepEqual(await abandon(store), { ok: true });
  const snap = await store.snapshot();
  assert.equal(snap.restoring, null);
  assert.ok(!textIds(snap).includes(R), "R 已经清掉，不用等重新打开外壳");
  assert.equal(snap.imports.at(-1).partial, true);
  assert.equal(ofVerb(snap, "question.erased").length, 1, "第 1 批里的删除已提交");
  assert.equal(ofVerb(snap, "question.asked").length, 0, "第 2 批的问法没写进去");
  assert.equal(proj(snap, Q).erased, true);
  assert.ok(!(await exported(store, snap)).doc.includes(NOTE), "以后的备份里没有 R");
});

test("验收 11（存储失败打断）：同一情形，清理那一步存储失败，之后点不恢复了，R 也被清掉", async () => {
  const { R, store, file } = await danglingScenario();
  const p = await planOf(store, file);
  store.failOn.deleteTexts = 1;
  const r = await runRestore(store, p, { lockLost: never });
  assert.equal(r.ok, false);
  assert.equal(r.error, "store_failed");
  assert.deepEqual(await abandon(store), { ok: true });
  const snap = await store.snapshot();
  assert.ok(!textIds(snap).includes(R));
  assert.ok(!(await exported(store, snap)).doc.includes(NOTE));
});

test("验收 11（第 2 批写不进去）：第 1 批提交以后第 2 批存储失败，之后点不恢复了，R 被清掉", async () => {
  const { R, store, file } = await danglingScenario();
  const p = await planOf(store, file);
  store.failOn.restoreBatch = 2;
  const r = await runRestore(store, p, { lockLost: never });
  assert.deepEqual([r.ok, r.error, r.wrote], [false, "store_failed", 1]);
  assert.deepEqual(await abandon(store), { ok: true });
  assert.ok(!textIds(await store.snapshot()).includes(R));
});

test("验收 12：「同一情形但恢复一口气做完」：runRestore 返回以后（没重新打开外壳）texts 里已经没有 R；T 也没有", async () => {
  const { Q, R, store, file } = await danglingScenario();
  assert.deepEqual(await restoreAll(store, file), { ok: true });
  const snap = await store.snapshot();
  assert.equal(snap.restoring, null);
  assert.deepEqual(textIds(snap), [], "R 清掉了，T 一直没写进来");
  assert.equal(proj(snap, Q).erased, true);
  assert.equal(ofVerb(snap, "question.asked").length, 1, "第 2 批的问法事件在");
  assert.ok(!(await exported(store, snap)).doc.includes(NOTE));
});

/** 13 行：本机有 Q（文字都在）；备份第 1 批是无关的记录，第 2 批才是 erased(Q)。 */
async function lateEraseScenario() {
  const Q = qid(1);
  const store = seededStore({
    events: [askedRaw(1, Q, tid(1), { node: STAR, at: at(10) }), answeredRaw(2, Q, tid(2), "模型甲", { at: at(11) })],
    nextSeq: 3, texts: [textObj(tid(1), "本机的问题"), textObj(tid(2), "本机的回答")],
  });
  const inbox = [...padding(500, { firstSeq: 1 }), erasedRaw(200, Q, { dev: DEVB, seq: 501, at: at(30) })];
  const file = await sourceFile({ inbox });
  const p = await planOf(store, file);
  assert.equal(p.batches.length, 2);
  assert.ok(p.batches[1].items.some((i) => i.inbox === inbox.at(-1)), "erased(Q) 在第 2 批");
  return { Q, store, file };
}

test("验收 13：「删除记录在备份第 2 批，做完第 1 批就点不恢复了」：本机那个问题照旧在，文字照旧在（失锁和存储失败两种打断）", async () => {
  for (const how of ["lock_lost", "store_failed"]) {
    const { Q, store, file } = await lateEraseScenario();
    const p = await planOf(store, file);
    const r = how === "lock_lost"
      ? await runRestore(store, p, { lockLost: () => (store.calls.restoreBatch ?? 0) >= 1 })
      : (store.failOn.restoreBatch = 2, await runRestore(store, p, { lockLost: never }));
    assert.equal(r.error, how);
    assert.equal(r.wrote, 1);
    assert.deepEqual(await abandon(store), { ok: true });
    const snap = await store.snapshot();
    assert.deepEqual(textIds(snap), [tid(1), tid(2)], `${how}：文字照旧在`);
    assert.deepEqual(visible(snap).map((v) => [v.question_id, v.question, v.answer]), [[Q, "本机的问题", "本机的回答"]], `${how}：问题照旧显示`);
    assert.equal(ofVerb(snap, "question.erased").length, 0, "没有删除记录就不删文字");
  }
});

test("验收 13（对照）：同样的备份一口气做完，第 2 批的删除生效，本机的文字被清掉", async () => {
  const { Q, store, file } = await lateEraseScenario();
  assert.deepEqual(await restoreAll(store, file), { ok: true });
  const snap = await store.snapshot();
  assert.deepEqual(textIds(snap), []);
  assert.deepEqual(visible(snap), []);
  assert.equal(proj(snap, Q).erased, true);
});

// ================================================================ 第 14、15 行：导出按快照过滤

/**
 * 14 行的起点：本机有 Q1（要删）、Q2（无关）两个问答；删除事件已经提交（直接用存储写，没有清理）；
 * 还有一次没做完的恢复（备份 F 里有一个 Q3，没写进来）。
 */
async function exportScenario() {
  const Q1 = qid(1), Q2 = qid(2), Q3 = qid(3);
  const store = seededStore({
    events: [
      askedRaw(1, Q1, tid(11), { node: STAR, at: at(10) }), answeredRaw(2, Q1, tid(12), "模型甲", { at: at(11) }),
      askedRaw(3, Q2, tid(21), { node: STAR, at: at(12) }), answeredRaw(4, Q2, tid(22), "模型甲", { at: at(13) }),
    ],
    nextSeq: 5,
    texts: [textObj(tid(11), "要删的问题"), textObj(tid(12), "要删的回答"), textObj(tid(21), "无关的问题"), textObj(tid(22), "无关的回答")],
  });
  const file = await sourceFile({
    inbox: [askedRaw(41, Q3, tid(41), { dev: DEVB, seq: 1, at: at(14), node: STAR }), answeredRaw(42, Q3, tid(42), "模型乙", { dev: DEVB, seq: 2, at: at(15) })],
    texts: [textObj(tid(41), "备份里的问题"), textObj(tid(42), "备份里的回答")],
  });
  const p = await planOf(store, file);
  await store.restoreBegin(p.marker, null, null); // 上次恢复开了头就断了
  // 删除已提交：直接用存储写事件，不删文字，也不走清理
  const e = erasedRaw(5, Q1, { at: at(20) });
  await store.commit(e, localReceipt(5, 20));
  const snap = await store.snapshot();
  assert.deepEqual(textIds(snap).sort(), [tid(11), tid(12), tid(21), tid(22)], "测试自己的前提：被删问题的文字还在存储里");
  return { Q1, Q2, Q3, store, file };
}
const CLEAN_GONE = ["要删的问题", "要删的回答"];
function checkExport(out, { keep, gone = [tid(11), tid(12)] }) {
  for (const id of gone) assert.ok(!out.ids.includes(id), `${id} 是被删的，不能在备份里`);
  for (const id of keep) assert.ok(out.ids.includes(id), `${id} 没删，要在备份里`);
  for (const s of CLEAN_GONE) assert.ok(!out.doc.includes(s), `明文里不能出现「${s}」`);
}

test("验收 14：「删除已提交、清理还没做，只读窗口导出」：被删的文字不在备份里，无关的问答照旧在；counts.text 等于实际行数", async () => {
  const { store } = await exportScenario();
  checkExport(await exported(store), { keep: [tid(21), tid(22)] });
  // 没有碰存储
  assert.deepEqual(textIds(await store.snapshot()).sort(), [tid(11), tid(12), tid(21), tid(22)]);
});

test("验收 14（接着恢复之后再导出）：被删的文字不在，无关的在，恢复来的也在", async () => {
  const { store, file } = await exportScenario();
  assert.deepEqual(await restoreAll(store, file), { ok: true });
  const out = await exported(store);
  checkExport(out, { keep: [tid(21), tid(22), tid(41), tid(42)] });
  assert.equal(out.texts.length, 4);
});

test("验收 14（不恢复了之后再导出）：被删的文字不在，无关的在", async () => {
  const { store } = await exportScenario();
  assert.deepEqual(await abandon(store), { ok: true });
  const out = await exported(store);
  checkExport(out, { keep: [tid(21), tid(22)] });
  assert.equal(out.texts.length, 2);
});

test("验收 15：「只有删除事件、文字还在」：在 openSession 之前导出，备份里也没有；openSession 之后清理掉", async () => {
  const Q1 = qid(1), Q2 = qid(2);
  const store = seededStore({
    events: [
      askedRaw(1, Q1, tid(11), { node: STAR, at: at(10) }), answeredRaw(2, Q1, tid(12), "模型甲", { at: at(11) }),
      askedRaw(3, Q2, tid(21), { node: STAR, at: at(12) }), answeredRaw(4, Q2, tid(22), "模型甲", { at: at(13) }),
      erasedRaw(5, Q1, { at: at(20) }),
    ],
    nextSeq: 6,
    texts: [textObj(tid(11), "要删的问题"), textObj(tid(12), "要删的回答"), textObj(tid(21), "无关的问题"), textObj(tid(22), "无关的回答")],
  });
  const before = await store.snapshot();
  assert.equal(before.texts.length, 4);
  checkExport(await exported(store, before), { keep: [tid(21), tid(22)] });
  const deps = makeDeps();
  await openSession(store, { ids: deps.ids, now: deps.now });
  assert.deepEqual(textIds(await store.snapshot()), [tid(21), tid(22)], "openSession 之后被删的文字清掉了");
  checkExport(await exported(store), { keep: [tid(21), tid(22)] });
});

test("验收 15（text.erased 也算）：被 text.erased 直接指到的文字，导出时也不带，openSession 以后清掉", async () => {
  const store = seededStore({
    events: [
      askedRaw(1, qid(1), tid(11), { node: STAR }),
      raw(2, "text.erased", { text_id: tid(11), reason: "requested" }, { actor: { type: "caregiver", id: CG } }),
    ],
    nextSeq: 3, texts: [textObj(tid(11), "被直接删的文字"), textObj(tid(99), "孤儿文字，没有人删它")],
  });
  const out = await exported(store);
  assert.deepEqual(out.ids, [tid(99)]);
  const deps = makeDeps();
  await openSession(store, { ids: deps.ids, now: deps.now });
  assert.deepEqual(textIds(await store.snapshot()), [tid(99)]);
});

// ================================================================ 第 16、17 行：往返

/** 本机问两个问题，两个模型。 */
async function twoQuestions() {
  const store = seededStore();
  let k = 0;
  const answers = ["回答一：染色体是线。", "回答二：像一本说明书。😀"];
  const deps = makeDeps({ ai: fakeAi(() => ({ ok: true, answer: answers[k++] })), settings: { model: "模型甲" } });
  const session = await openSession(store, { ids: deps.ids, now: deps.now });
  await askQuestion(session, deps, { question: "为什么有 23 对染色体？", node_id: STAR });
  deps.state.settings = { model: "模型乙" };
  await askQuestion(session, deps, { question: "说明书里写了什么？", content: { ...QUIZ_CONTENT, node_id: STAR } });
  return { store, session, deps };
}
const EXPECT_TWO = [ // 信号站从新到旧
  { node_id: STAR, model: "模型乙", answered: true, question: "说明书里写了什么？", answer: "回答二：像一本说明书。😀" },
  { node_id: STAR, model: "模型甲", answered: true, question: "为什么有 23 对染色体？", answer: "回答一：染色体是线。" },
];
const strip = (v) => v.map(({ question_id, ...rest }) => rest);

for (const compression of ["none", "gzip"]) {
  test(`验收 16：「备份（2 条问答）→ 干净设备恢复」（${compression}）：问题、回答、模型名逐字对得上`, async () => {
    const { store } = await twoQuestions();
    const original = await store.snapshot();
    assert.deepEqual(strip(visible(original)), EXPECT_TWO, "测试自己的前提：原设备上就是这两条");
    const bytes = await exportBackup(original, { compression });
    const peeked = await peek(bytes);
    assert.equal(peeked.manifest.schema, "backup-manifest/2");
    assert.equal(peeked.texts.length, 4);

    // 干净设备：只有自己的身份
    const clean = createFakeBackupStore({ identity: { learner_id: OTHER_LRN, device_id: DEVB }, nextSeq: 1 });
    const read = await readBackup(bytes, "123456");
    assert.equal(read.ok, true);
    assert.deepEqual(await restoreAll(clean, { header: read.header, backup: read.backup }), { ok: true });
    const snap = await clean.snapshot();
    assert.equal(snap.identity.learner_id, LRN, "身份换成备份里的孩子");
    assert.equal(snap.identity.device_id, DEVB, "device_id 不变");
    assert.deepEqual(strip(visible(snap)), EXPECT_TWO);
    assert.deepEqual(snap.texts, original.texts, "四段文字逐字一样");
    assert.deepEqual(visible(snap), visible(original), "连 question_id 都一样");
  });
}

test("验收 17：「备份做好以后删了一条 → 用这份旧备份恢复到原设备」：被删的那条不回来", async () => {
  const { store, session } = await twoQuestions();
  const original = await store.snapshot();
  const bytes = await exportBackup(original);
  const read = await readBackup(bytes, "123456");
  const Q1 = visible(original)[1].question_id; // 较早的那条
  const ids = [proj(original, Q1).question_text_id, ...proj(original, Q1).answer_text_ids];
  const e = erasedRaw(900, Q1, { seq: session.committer.nextSeq, at: at(250000) });
  await session.committer.submit(e, localReceipt(900, 250000), { deleteTexts: ids });
  const after = await store.snapshot();
  assert.deepEqual(strip(visible(after)), [EXPECT_TWO[0]], "测试自己的前提：删了一条");

  const file = { header: read.header, backup: read.backup };
  const p = await planOf(store, file);
  assert.deepEqual(textItems(p), [], "旧备份里被删那条的文字不放进计划");
  assert.deepEqual(await runRestore(store, p, { lockLost: never }), { ok: true });
  const snap = await store.snapshot();
  for (const id of ids) assert.ok(!textIds(snap).includes(id), `${id} 不能回来`);
  assert.deepEqual(strip(visible(snap)), [EXPECT_TWO[0]]);
  assert.equal(snap.texts.length, 2);
  assert.ok(!(await exported(store, snap)).doc.includes("为什么有 23 对染色体"));
});

// ================================================================ 第 18 行：恢复做到一半被打断

/**
 * 本机：Qa 被删（删除已提交、文字已清）、Qk 照常（文字在）。备份（设备 B）：先是 Qa 的另一条问法和回答（带文字），
 * 再是 497 条无关事件，第 500 项是 Q9 的提问，它的文字是第 501 项（下一批）。
 */
async function interruptedScenario() {
  const Qa = qid(1), Qk = qid(2), Q9 = qid(9);
  const events = [
    askedRaw(1, Qa, tid(11), { node: STAR, at: at(10) }), answeredRaw(2, Qa, tid(12), "模型甲", { at: at(11) }), erasedRaw(3, Qa, { at: at(12) }),
    askedRaw(4, Qk, tid(21), { node: STAR, at: at(13) }), answeredRaw(5, Qk, tid(22), "模型甲", { at: at(14) }),
  ];
  const store = seededStore({ events, nextSeq: 6, texts: [textObj(tid(21), "留下的问题"), textObj(tid(22), "留下的回答")] });
  const inbox = [
    askedRaw(51, Qa, tid(51), { dev: DEVB, seq: 1, at: at(5), node: STAR }), answeredRaw(52, Qa, tid(52), "模型乙", { dev: DEVB, seq: 2, at: at(6) }),
    ...padding(497, { firstSeq: 3 }),
    askedRaw(59, Q9, tid(59), { dev: DEVB, seq: 500, at: at(40), node: STAR }),
  ];
  const file = await sourceFile({ inbox, texts: [textObj(tid(51), "被删问题的另一种问法"), textObj(tid(52), "被删问题的回答（备份里）"), textObj(tid(59), "第九个问题")] });
  const p = await planOf(store, file);
  assert.equal(p.batches.length, 2, "测试自己的前提：分两批");
  assert.equal(p.batches[0].items.at(-1).inbox, inbox.at(-1), "Q9 的提问是第 500 项");
  assert.equal(p.batches[1].items[0].text?.text_id, tid(59), "它的文字是第 501 项");
  assert.deepEqual(textItems(p), [tid(59)], "被删问题的文字不在计划里");
  return { Qa, Qk, Q9, store, file, events };
}

for (const how of ["lock_lost", "store_failed"]) {
  for (const next of ["resume", "abandon"]) {
    test(`验收 18：「恢复做到一半被打断（${how}），然后${next === "resume" ? "接着恢复" : "不恢复了"}」：已有记录完好；被删的问答不显示；再导出没有被删的文字；之后能正常提问，序号接着走`, async () => {
      const { Qa, Qk, Q9, store, file, events } = await interruptedScenario();
      const before = await store.snapshot();
      const p = await planOf(store, file);
      const r = how === "lock_lost"
        ? await runRestore(store, p, { lockLost: () => (store.calls.restoreBatch ?? 0) >= 1 })
        : (store.failOn.restoreBatch = 2, await runRestore(store, p, { lockLost: never }));
      assert.deepEqual([r.ok, r.error, r.wrote], [false, how, 1]);
      const mid = await store.snapshot();
      assert.notEqual(mid.restoring, null);
      assert.ok(!textIds(mid).includes(tid(59)), "测试自己的前提：Q9 的事件在，文字还没写");

      if (next === "resume") {
        const p2 = await planOf(store, file); // 同一个文件，沿用标记
        assert.deepEqual(textItems(p2), [tid(59)], "事件已经在、文字还没写的，要补上");
        assert.equal(p2.items.filter((i) => i.inbox !== undefined).length, 0, "事件不用再写");
        assert.deepEqual(await runRestore(store, p2, { lockLost: never }), { ok: true });
      } else {
        assert.deepEqual(await abandon(store), { ok: true });
      }

      const snap = await store.snapshot();
      assert.equal(snap.restoring, null);
      // 已有记录完好
      assert.deepEqual(snap.inbox.slice(0, before.inbox.length), before.inbox, "原来的原文一条不少、顺序不变");
      for (const rc of before.receipts) assert.deepEqual(snap.receipts.find((x) => x.event_id === rc.event_id), rc);
      assert.ok(textIds(snap).includes(tid(21)) && textIds(snap).includes(tid(22)), "没删的问答文字在");
      assert.equal(snap.texts.find((t) => t.text_id === tid(21)).text, "留下的问题");
      // 被删的问答不显示，文字不在
      assert.ok(!visible(snap).some((v) => v.question_id === Qa));
      assert.equal(proj(snap, Qa).erased, true);
      for (const id of [tid(11), tid(12), tid(51), tid(52)]) assert.ok(!textIds(snap).includes(id), `${id} 不能在`);
      assert.deepEqual(visible(snap).find((v) => v.question_id === Qk)?.question, "留下的问题");
      if (next === "resume") assert.equal(visible(snap).find((v) => v.question_id === Q9)?.question, "第九个问题");
      else assert.equal(visible(snap).find((v) => v.question_id === Q9)?.question, null, "放弃：文字没写，显示「不在这台设备上」");

      // 再导出一次
      const out = await exported(store, snap);
      for (const id of [tid(11), tid(12), tid(51), tid(52)]) assert.ok(!out.ids.includes(id));
      assert.ok(out.ids.includes(tid(21)) && out.ids.includes(tid(22)));
      assert.ok(!out.doc.includes("被删问题的另一种问法") && !out.doc.includes("被删问题的回答（备份里）"));

      // 之后还能正常提问，序号接着走：本机原来的事件 5 条，下一条是 6
      const ai = fakeAi(() => ({ ok: true, answer: "新的回答" }));
      const deps = makeDeps({ ai });
      const session = await openSession(store, { ids: deps.ids, now: deps.now });
      assert.equal(session.committer.nextSeq, events.length + 1);
      const res = await askQuestion(session, deps, { question: "打断之后问的", node_id: STAR });
      assert.equal(res.ok, true);
      const mine = ofVerb(await store.snapshot(), "question.asked").filter((e) => e.device_id === DEVL);
      assert.deepEqual(mine.map((e) => e.device_seq), [1, 4, 6], "原来的 1、4 号和新的 6 号");
      assert.equal(ofVerb(await store.snapshot(), "question.answered").filter((e) => e.device_id === DEVL).at(-1).device_seq, 7);
    });
  }
}

// ================================================================ 第 19 行：同号不同内容

test("验收 19：「备份里某个 text_id 和本机同号不同内容」：恢复前停下，什么都不写（text 不同；text 一样但 created_at 不同）", async () => {
  const Q = qid(1);
  const local = textObj(tid(1), "本机的问题", { at: at(10) });
  const variants = {
    "text 不同": textObj(tid(1), "备份里的这个号是另一句话", { at: at(10) }),
    "text 一样、created_at 不同": textObj(tid(1), "本机的问题", { at: at(11) }),
  };
  for (const [name, other] of Object.entries(variants)) {
    const store = seededStore({ events: [askedRaw(1, Q, tid(1), { node: STAR, at: at(10) })], nextSeq: 2, texts: [local] });
    const file = await sourceFile({
      inbox: [askedRaw(31, qid(3), tid(1), { dev: DEVB, seq: 1, at: at(10), node: STAR })],
      texts: [other],
    });
    const snap = await store.snapshot();
    const frozen = structuredClone(snap);
    const dump = store.dumpAll();
    const p = plan(snap, file);
    assert.equal(p.ok, false, `${name}：计划不能成功`);
    assert.equal(p.items, undefined, `${name}：没有要写的东西`);
    assert.deepEqual(snap, frozen, `${name}：planRestore 不改传进去的快照`);
    assert.deepEqual(store.dumpAll(), dump, `${name}：存储逐项不变`);
    assert.equal(store.log.filter((x) => x.m !== "snapshot").length, 0, `${name}：没有任何写调用`);
  }
});

test("验收 19（对照）：同号、内容完全一样不算冲突；文字已经在，不再放进计划", async () => {
  const store = seededStore({ events: [askedRaw(1, qid(1), tid(1), { node: STAR, at: at(10) })], nextSeq: 2, texts: [textObj(tid(1), "本机的问题", { at: at(10) })] });
  const file = await sourceFile({
    inbox: [askedRaw(1, qid(1), tid(1), { node: STAR, at: at(10) }), askedRaw(32, qid(2), tid(2), { dev: DEVB, seq: 1, at: at(12), node: STAR })],
    texts: [textObj(tid(1), "本机的问题", { at: at(10) }), textObj(tid(2), "新的问题", { at: at(12) })],
  });
  const p = await planOf(store, file);
  assert.deepEqual(textItems(p), [tid(2)]);
  assert.deepEqual(await runRestore(store, p, { lockLost: never }), { ok: true });
  assert.deepEqual(textIds(await store.snapshot()), [tid(1), tid(2)]);
});

// ================================================================ 第 20 行：只有文字的设备不算干净

test("验收 20：「只有文字、没有别的记录的设备」：不算干净，不能直接换成备份里那个孩子", async () => {
  const other = await sourceFile({ learner: OTHER_LRN, inbox: [raw(1, "attempt.started", { mode: "first" }, { dev: DEVB, learner: OTHER_LRN, attempt_id: attId(1), content: QUIZ_CONTENT })] });
  // 本机：别的孩子，只有一段文字
  const onlyText = createFakeBackupStore({ identity: { learner_id: LRN, device_id: DEVL }, nextSeq: 1, texts: [textObj(tid(1), "孤零零的一段文字")] });
  const p = plan(await onlyText.snapshot(), other);
  assert.equal(p.ok, false, "不能直接换成备份里那个孩子");
  // 对照：什么都没有才是干净的设备，换得了
  const empty = createFakeBackupStore({ identity: { learner_id: LRN, device_id: DEVL }, nextSeq: 1 });
  const q = plan(await empty.snapshot(), other);
  assert.equal(q.ok, true);
  assert.equal(q.identity.learner_id, OTHER_LRN);
  assert.equal(q.changeIdentity, true);
  // 同一个孩子的备份还是可以合并进来的
  const same = await sourceFile({ inbox: [raw(1, "attempt.started", { mode: "first" }, { dev: DEVB, attempt_id: attId(1), content: QUIZ_CONTENT })] });
  const r = plan(await onlyText.snapshot(), same);
  assert.equal(r.ok, true);
  assert.equal(r.changeIdentity, false);
});

// ================================================================ 第 21 行：第 1 版备份

test("验收 21：「用第 1 版备份恢复到有问答的设备」：照旧成功，原有问答还在", async () => {
  const { store } = await twoQuestions();
  const original = await store.snapshot();
  const file = await sourceFile({
    schema: "backup-manifest/1",
    inbox: [raw(701, "attempt.started", { mode: "first" }, { dev: DEVB, seq: 1, at: at(40), attempt_id: attId(701), content: QUIZ_CONTENT })],
  });
  assert.deepEqual(file.backup.texts ?? [], [], "/1 当作没有文字");
  const p = await planOf(store, file);
  assert.equal(p.report.accepted, 1);
  assert.deepEqual(await runRestore(store, p, { lockLost: never }), { ok: true });
  const snap = await store.snapshot();
  assert.equal(snap.inbox.length, original.inbox.length + 1);
  assert.deepEqual(snap.inbox.slice(0, original.inbox.length), original.inbox);
  assert.deepEqual(snap.texts, original.texts, "文字一段不少");
  assert.deepEqual(visible(snap), visible(original), "原有问答还在");
  assert.deepEqual(strip(visible(snap)), EXPECT_TWO);
});

test("验收 21（干净设备）：第 1 版备份恢复到干净设备，也成功，没有文字", async () => {
  const clean = createFakeBackupStore({ identity: { learner_id: OTHER_LRN, device_id: DEVB }, nextSeq: 1 });
  const file = await sourceFile({
    schema: "backup-manifest/1",
    inbox: [raw(701, "attempt.started", { mode: "first" }, { dev: DEVL, seq: 1, at: at(40), attempt_id: attId(701), content: QUIZ_CONTENT })],
  });
  assert.deepEqual(await restoreAll(clean, file), { ok: true });
  const snap = await clean.snapshot();
  assert.equal(snap.identity.learner_id, LRN);
  assert.deepEqual(snap.texts, []);
});
