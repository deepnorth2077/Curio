// 由 tools/tests/test_question_storage.py 在 Chromium 的独立窗口调用，只使用真实的 IndexedDB。
import { openStore } from "../store.js";
import { localReceipt, openSession, submitCaregiver } from "../session.js";
import { askQuestion, readQuestions, retryQuestion } from "../questions.js";
import { buildBackup, decodeBackup, readBackup } from "../backup.js";
import { abandonRestore, isClean, planRestore, runRestore } from "../restore.js";
import { projectMastery } from "../../kernel/js/mastery.js";

const id = (prefix, n) => prefix + "_" + String(n).padStart(26, "0");
const L = id("lrn", 1), D = id("dev", 1), other = id("dev", 2);
const now = "2026-11-29T10:00:00.000Z", key = "123456";
const backupOpts = { digits: key, now, appCommit: "83f75b6", iterations: 100000, compression: "none", random: (n) => new Uint8Array(n) };
const restoreOpts = { batchId: id("imp", 1), now, inputKey: key };
const locked = { lockLost: () => false };

function equal(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(label + "：" + JSON.stringify({ actual, expected }));
}
function deps() {
  let n = 100;
  return { ids: { learner: () => L, device: () => D, event: () => id("evt", ++n), text: () => id("txt", ++n),
    question: () => id("q", ++n), caregiver: () => id("cg", 1) }, now: () => now,
    getSettings: () => ({ model: "model-A" }), ai: { ask: async () => ({ ok: true, answer: "回答" }) } };
}
const fixture = async (version) => {
  const response = await fetch("/tests/fixtures/backup/v" + version + "-none.curio");
  return readBackup(new Uint8Array(await response.arrayBuffer()), key);
};
async function backup(snapshot) {
  const file = await buildBackup(snapshot, backupOpts);
  equal(file.ok, true, "备份自检");
  const decoded = await readBackup(file.bytes, key);
  equal(decoded.ok, true, "读回备份");
  return { decoded, plain: new TextDecoder().decode((await decodeBackup(file.bytes, key)).doc) };
}
async function restore(store, file) {
  const p = planRestore(await store.snapshot(), file, restoreOpts);
  equal(p.ok, true, "计划");
  equal(await runRestore(store, p, locked), { ok: true }, "写完");
}

function openDb(name, version, upgrade) {
  return new Promise((resolve, reject) => {
    const req = version ? indexedDB.open(name, version) : indexedDB.open(name);
    req.onupgradeneeded = () => upgrade(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const request = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
async function dump(db, names) {
  const tx = db.transaction(names, "readonly");
  const done = new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
  const stores = await Promise.all(names.map(async (name) => {
    const store = tx.objectStore(name);
    return [name, store.keyPath, store.autoIncrement, await Promise.all([request(store.getAllKeys()), request(store.getAll())])];
  }));
  await done;
  return JSON.stringify(stores);
}

export async function upgradePopulated(from) {
  const name = "populated-" + from;
  if (!from) {
    const store = await openStore({ name });
    equal((await store.snapshot()).texts, [], "空设备");
    store.close();
    return;
  }
  const db = await openDb(name, from, (db) => {
    db.createObjectStore("inbox", { autoIncrement: true });
    db.createObjectStore("receipts", { keyPath: "event_id" });
    db.createObjectStore("meta");
    if (from === 2) {
      db.createObjectStore("imports", { keyPath: "batch_id" });
      db.createObjectStore("archive", { autoIncrement: true });
      db.createObjectStore("releases", { keyPath: "release_id" });
    }
  });
  const names = [...db.objectStoreNames];
  const tx = db.transaction(names, "readwrite");
  tx.objectStore("inbox").add('{ "original": 1.0,\n "文字":"📌" }');
  tx.objectStore("receipts").add(localReceipt(id("evt", 1), now));
  const meta = tx.objectStore("meta");
  meta.put({ learner_id: L, device_id: D }, "identity");
  meta.put(63, "nextSeq");
  meta.put({ id: id("cg", 1) }, "caregiver");
  if (from === 2) {
    meta.put({ digits: "000007", confirmed_at: now }, "recoveryKey");
    meta.put({ at: now, file_name: "旧文件.curio" }, "lastBackup");
    meta.put({ batch_id: id("imp", 2), file_salt: "test", started_at: now }, "restoring");
    tx.objectStore("imports").add({ batch_id: id("imp", 1), partial: true });
    tx.objectStore("archive").add({ kind: "receipt", v: localReceipt(id("evt", 2), now) });
    tx.objectStore("releases").add({ release_id: "rel_" + "a".repeat(64), raw: '{"保留":"原文"}\n' });
  }
  await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
  const before = await dump(db, names);
  db.close();
  const store = await openStore({ name });
  equal((await store.snapshot()).texts, [], "升级后 texts 为空");
  const after = await openDb(name);
  equal(after.version, 3, "设备版本");
  equal(await dump(after, names), before, "旧主键、仓库配置和数据逐字节保留");
  after.close();
  store.close();
}

export async function localQuestions() {
  const store = await openStore({ name: "local-questions" });
  const d = deps(), s = await openSession(store, d);
  let calls = 0;
  d.ai.ask = async () => { calls++; return { ok: false, error: "unreachable" }; };
  const node = "math.number.fraction-intro";
  const content = { node_id: node, activity_id: "act.quiz.test", activity_kind: "quiz", activity_version: 1, content_release: "rel_" + "a".repeat(64) };
  const mastery = projectMastery(s.log.events());
  const first = await askQuestion(s, d, { question: "在活动里问", content });
  equal(first.error, "unreachable", "失败后可以重试");
  const original = await store.snapshot(), [ask] = s.log.events();
  equal(original.texts.map((v) => v.text), ["在活动里问"], "失败只留问题正文");
  equal([ask.content, ask.attempt_id, ask.payload.node_id], [content, undefined, undefined], "活动提问的范围");
  equal(projectMastery(s.log.events()), mastery, "提问不进掌握度");

  // 新事件和收据请求都排在 texts.add 前面，重复的文本主键让真实 IDB 事务整体中止。
  const rawInput = { question: "舰长打的字", node_id: node };
  const newTextId = d.ids.text;
  d.ids.text = () => original.texts[0].text_id;
  let failed = false;
  try { await askQuestion(s, d, rawInput); } catch { failed = true; }
  equal([failed, rawInput.question, calls], [true, "舰长打的字", 1], "失败保留输入并且不请求 AI");
  equal(await store.snapshot(), original, "失败不留下事件、收据、文字或序号");
  equal(s.log.raw(), original.inbox, "失败不改内存日志");
  d.ids.text = newTextId;

  const settings = { model: "model-A" };
  d.getSettings = () => settings;
  const long = "字".repeat(498) + "🧭🌌" + "字".repeat(100);
  d.ai.ask = async (_cap, input) => {
    equal(input.settings.model, "model-A", "发出时的模型");
    settings.model = "model-B";
    return { ok: true, answer: "  " + long + "  " };
  };
  await retryQuestion(s, d, first);
  const [q] = readQuestions(await store.snapshot());
  equal([q.question_id, q.answer.model, q.answer_text], [first.question_id, "model-A", "字".repeat(498) + "🧭…"], "原问题补上回答，按码点截断");

  const erase = (question_id) => submitCaregiver(s, d, { verb: "question.erased", payload: { question_id, reason: "requested" } });
  const previous = [];
  let history;
  d.ai.ask = async (_cap, input) => { history = input.history; return { ok: true, answer: "答" + input.question }; };
  for (const question of ["一", "二", "三", "四", "五"]) previous.push(await askQuestion(s, d, { question, node_id: node }));
  const toRemove = readQuestions(await store.snapshot()).find((r) => r.question_id === previous[1].question_id);
  await store.deleteTexts([toRemove.answer.text_id]); // 模拟只有事件、没有正文
  await erase(previous[3].question_id);
  await askQuestion(s, d, { question: "不同星", node_id: "other.star" });
  await askQuestion(s, d, { question: "再说说", node_id: node });
  equal(history, ["一", "三", "五"].map((v) => ({ q: v, a: "答" + v })), "只发本星可读的最近三轮，旧到新");
  await askQuestion(s, d, { question: "没有星" });
  equal(history, [], "没有星时不带历史");

  let release, sent;
  const started = new Promise((resolve) => { sent = resolve; });
  d.ai.ask = () => { sent(); return new Promise((resolve) => { release = resolve; }); };
  const waiting = askQuestion(s, d, { question: "等回答时删除", node_id: node });
  await started;
  const last = s.log.events().at(-1);
  equal([last.content, last.payload.node_id], [undefined, node], "星球页提问的范围");
  await erase(last.payload.question_id);
  release({ ok: true, answer: "这段回答不应保存" });
  equal((await waiting).error, "erased", "迟到回答被丢弃");
  equal(s.log.events().at(-1).verb, "question.erased", "没有迟到的回答事件");
  equal((await store.snapshot()).texts.some((v) => v.text.includes("等回答时删除") || v.text.includes("不应保存")), false, "删除和回答竞态");
  const late = { ...last, event_id: d.ids.event(), device_seq: s.committer.nextSeq, payload: { ...last.payload, text_id: d.ids.text() } };
  const body = { schema: "private-text/1", learner_id: L, text_id: late.payload.text_id, created_at: now, text: "后来才到的问法" };
  const unrelated = { ...body, text_id: d.ids.text(), text: "同一次写入的无关文字" };
  await s.committer.submit(JSON.stringify(late), localReceipt(late.event_id, now), { putTexts: [body, unrelated] });
  const texts = (await store.snapshot()).texts;
  equal(texts.some((v) => v.text_id === body.text_id), false, "迟到的问法接收后立即清理");
  equal(texts.some((v) => v.text_id === unrelated.text_id), true, "无关文字仍在");
  store.close();
}

export async function restoreFixtures() {
  const store = await openStore({ name: "fixtures" });
  await openSession(store, deps());
  const v2 = await fixture(2), v1 = await fixture(1);
  await restore(store, v2);
  const original = await store.snapshot();
  const pairs = (snap) => readQuestions(snap).map((q) => [q.question_text, q.answer_text, q.answer.model]);
  const expected = [["半杯水再加半杯呢？", "杯子一样大，就刚好是一杯。🔎", "test-model-2"],
    ["影子为什么会变长？", "光照的方向变了，影子的长度也会变。", "test-model-1"]];
  equal(pairs(original), expected, "干净设备恢复两条完整问答");
  const dirty = { ...original, inbox: [], receipts: [], imports: [], archive: [], identity: { learner_id: L, device_id: D } };
  equal(isClean(dirty), false, "只有文字不算干净");
  equal(planRestore(dirty, v2, restoreOpts).reason, "other_learner", "有文字不能换孩子");
  const bad = structuredClone(v2);
  bad.backup.texts[0].text += "不同";
  equal(planRestore(original, bad, restoreOpts), { ok: false, reason: "text_conflict" }, "同号不同内容在写标记前停止");
  equal(await store.snapshot(), original, "冲突没写任何东西");
  await restore(store, v1);
  equal(pairs(await store.snapshot()), expected, "恢复旧文件保留已有问答");
  const d = deps(), target = readQuestions(original).at(-1);
  const old = structuredClone(v2);
  // 旧设备还带着更早的问法和另一个模型的回答。
  for (const [i, raw] of v2.backup.inbox.slice(0, 2).entries()) {
    const e = JSON.parse(raw), tid = id("txt", 601 + i);
    Object.assign(e, { event_id: id("evt", 601 + i), device_id: other, occurred_at: "2026-10-01T00:00:00.000Z" });
    e.payload.text_id = tid;
    old.backup.inbox.push(JSON.stringify(e));
    old.backup.texts.push({ ...v2.backup.texts[i], text_id: tid, text: "旧设备的" + i });
  }
  // 两台设备的回答都已经在；一次家长删除把两问、两答一起清掉。
  await restore(store, old);
  const reopened = await openSession(store, d);
  await submitCaregiver(reopened, d, { verb: "question.erased", payload: { question_id: target.question_id, reason: "requested" } });
  equal((await store.snapshot()).texts, v2.backup.texts.slice(2), "删除涉及全部问法和回答");
  // 再导入一个以前没有见过的问法。即便它比生效过的问法还早，也不能把答案带回来。
  for (const [i, raw] of old.backup.inbox.slice(-2).entries()) {
    const e = JSON.parse(raw), text_id = id("txt", 701 + i);
    Object.assign(e, { event_id: id("evt", 701 + i), device_seq: 701 + i, occurred_at: "2026-09-01T00:00:00.000Z" });
    e.payload.text_id = text_id;
    old.backup.inbox.push(JSON.stringify(e));
    old.backup.texts.push({ ...v2.backup.texts[i], text_id, text: "更早的" + i });
  }
  await restore(store, old);
  equal(pairs(await store.snapshot()), expected.slice(0, 1), "恢复旧文件不复活问答");
  equal((await backup(await store.snapshot())).decoded.backup.texts, v2.backup.texts.slice(2), "再备份也只有另一条问答");
  store.close();
}

async function incoming(deleteFirst) {
  const { backup: fixtureData } = await fixture(2);
  const [ask] = fixtureData.inbox.map(JSON.parse);
  const targetId = ask.payload.question_id;
  const event = (n, verb, actor, payload) => JSON.stringify({
    ...ask, event_id: id("evt", 500 + n), device_id: other, device_seq: n, occurred_at: now, verb, actor, payload,
  });
  const erase = event(1, "question.erased", { type: "caregiver", id: id("cg", 1) }, { question_id: targetId, reason: "requested" });
  const newAsk = event(2, "question.asked", ask.actor, { question_id: id("q", 3), text_id: id("txt", 5) });
  const lateAsk = event(3, "question.asked", ask.actor, { question_id: targetId, text_id: id("txt", 6) });
  // 第 500 项恰好是 newAsk，正文单独算第 501 项。
  const filler = Array.from({ length: deleteFirst ? 498 : 499 }, (_, i) => "不可解析的原文-" + i);
  const inbox = deleteFirst ? [erase, ...filler, newAsk, lateAsk] : [...filler, newAsk, erase, lateAsk];
  const snap = { identity: { learner_id: ask.learner_id, device_id: other }, inbox, receipts: [], imports: [], releases: [], archive: [],
    texts: [{ ...fixtureData.texts[0], text_id: id("txt", 5), text: "批次边界上的问题" }] };
  return (await backup(snap)).decoded;
}

export async function interrupt(name, deleteFirst) {
  const store = await openStore({ name });
  const { backup: base } = await fixture(2);
  await store.init({ learner_id: base.manifest.learner_id, device_id: D });
  // 先到删除的情形：本机只有悬空回答。另外一条完整问答始终作对照。
  let seq = 1;
  for (const raw of base.inbox.slice(deleteFirst ? 1 : 0)) {
    const e = JSON.parse(raw);
    e.device_id = D;
    e.device_seq = seq++;
    const body = base.texts.find((v) => v.text_id === e.payload.text_id);
    await store.commit(JSON.stringify(e), localReceipt(e.event_id, now), { putTexts: [body] });
  }
  const plan = planRestore(await store.snapshot(), await incoming(deleteFirst), restoreOpts);
  equal(plan.batches[0].items.length, 500, "每批最多 500 项");
  equal(JSON.parse(plan.batches[0].items.at(-1).inbox).payload.question_id, id("q", 3), "事件在第一批");
  equal(plan.batches[1].items[0].text.text_id, id("txt", 5), "正文在第二批");
  let committed = 0;
  const batch = store.restoreBatch;
  store.restoreBatch = async (...args) => { await batch(...args); committed++; };
  equal(await runRestore(store, plan, { lockLost: () => committed === 1 }),
    { ok: false, error: "lock_lost", wrote: 1 }, "第一批已提交、还没清理就失锁");
  equal((await store.snapshot()).restoring.batch_id, restoreOpts.batchId, "中断保留标记");
  store.close();
}

export async function checkReadonlyExport(name, deleted, beforeCleanup) {
  const reader = await openStore({ name });
  const snapshot = await reader.snapshot();
  const { decoded, plain } = await backup(snapshot);
  const targetAnswer = "光照的方向变了，影子的长度也会变。";
  const present = (texts) => texts.some((v) => v.text === targetAnswer);
  equal(present(snapshot.texts), beforeCleanup || !deleted, "本机正文是否已经物理清理");
  equal(present(decoded.backup.texts), !deleted, "导出过滤同一份快照的已提交删除");
  equal(plain.includes(targetAnswer), !deleted, "解开的明文里能否找到旧回答");
  equal(plain.includes("杯子一样大，就刚好是一杯。🔎"), true, "无关的回答保留");
  equal(decoded.backup.manifest.counts.text, decoded.backup.texts.length, "过滤后计数");
  equal(await reader.snapshot(), snapshot, "只读窗口没有写入");
  reader.close();
}

export async function finish(name, deleteFirst, resume) {
  const store = await openStore({ name });
  const d = deps();
  if (resume) {
    // 单独验证打开外壳取得写锁就清理，随后再计划同一个文件。
    await openSession(store, d);
    const state = await store.snapshot();
    equal(state.texts.some((v) => v.text_id === id("txt", 2)), !deleteFirst, "启动清理只认已提交的删除");
    const plan = planRestore(state, await incoming(deleteFirst), { ...restoreOpts, batchId: id("imp", 9) });
    equal(plan.batchId, restoreOpts.batchId, "接着恢复沿用原标记");
    equal(plan.items.filter((i) => i.text?.text_id === id("txt", 5)).length, 1, "事件已在也要补正文");
    equal(await runRestore(store, plan, locked), { ok: true }, "接着恢复");
  } else {
    equal(await abandonRestore(store, await store.snapshot(), { now }), { ok: true }, "不恢复了");
  }
  const state = await store.snapshot();
  equal(state.restoring, null, "标记已清除");
  equal(state.imports.at(-1).partial, !resume, "partial 导入记录");
  equal(state.texts.some((v) => v.text_id === id("txt", 5)), resume, "未提交的正文只有接着恢复才补上");
  const session = await openSession(store, d);
  const firstSeq = session.committer.nextSeq;
  equal((await askQuestion(session, d, { question: "还能提问吗？" })).ok, true, "恢复结束后照常提问");
  equal(session.committer.nextSeq, firstSeq + 2, "序号接着走");
  store.close();
}
