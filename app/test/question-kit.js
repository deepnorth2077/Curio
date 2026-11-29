// 6b-1（#86，docs/specs/questions.md）验收测试的公用零件：固定 ID、手写事件、假的 AI、假的外壳依赖、读问答的小函数。
// 验收测试（测试代理按 questions.md 第 3 稿写），实现者不能改期望值。
// 事件都是手写的 JSON 文字，ID 和时间固定；这里不用被测的写入代码来造期望值。
import { createHash } from "node:crypto";
import { encodeBackup, decodeBackup, readBackup, buildBackup } from "../backup.js";
import { replayInbox } from "../../kernel/js/log.js";
import { erasedTextIds, projectQuestions } from "../../kernel/js/questions.js";
import { createFakeBackupStore } from "./fake-backup-store.js";

export const LRN = "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XC";
export const OTHER_LRN = "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XD";
export const DEVL = "dev_03J7Q2W5E8R7T4V6Y0XCA2BDFH"; // 本机
export const DEVB = "dev_03J7Q2W5E8R7T4V6Y0XCA2BDFJ"; // 另一台设备
export const CG = "cg_02K9M4P7Q3R5T8V6WY0XCA1BDE";
export const STAR = "biology.genetics.chromosome-intro";
export const STAR2 = "math.number.fraction-intro";
export const CONTENT = {
  node_id: STAR,
  activity_id: "act.simulation.chromosome-intro-01",
  activity_kind: "simulation",
  activity_version: 1,
  content_release: "rel_" + "5e1f0c9a8b7d6e4f".repeat(4),
};
export const QUIZ_CONTENT = {
  node_id: STAR2, activity_id: "act.quiz.fraction-intro-01", activity_kind: "quiz", activity_version: 1,
  content_release: "rel_" + "5e1f0c9a8b7d6e4f".repeat(4),
};

const pad = (n) => String(n).padStart(26, "0");
export const evt = (n) => `evt_${pad(n)}`;
export const qid = (n) => `q_${pad(n)}`;
export const tid = (n) => `txt_${pad(n)}`;
export const attId = (n) => `att_${pad(n)}`;
export const impId = (n) => `imp_${pad(n)}`;

const T0 = Date.parse("2026-11-29T08:00:00.000Z");
/** 第 s 秒的时间（固定）。 */
export const at = (s) => new Date(T0 + s * 1000).toISOString();

const learner = { type: "learner", id: LRN };
const caregiver = { type: "caregiver", id: CG };
const navigator = { type: "system", id: "sys:navigator" };

/**
 * 手写一条事件的原文。n 决定 event_id；默认 device_seq = n、时间 = 第 n 秒、设备 DEVL。
 * @param {number} n @param {string} verb @param {object} payload
 * @param {{dev?: string, seq?: number, at?: string, actor?: object, content?: object, attempt_id?: string, learner?: string}} [o]
 */
export function raw(n, verb, payload, o = {}) {
  const e = {
    schema: "event/2", event_id: evt(n), learner_id: o.learner ?? LRN, device_id: o.dev ?? DEVL,
    device_seq: o.seq ?? n, occurred_at: o.at ?? at(n), actor: o.actor ?? (o.learner ? { type: "learner", id: o.learner } : learner), verb,
  };
  if (o.attempt_id) e.attempt_id = o.attempt_id;
  if (o.content) e.content = o.content;
  e.payload = payload;
  return JSON.stringify(e);
}
export const askedRaw = (n, Q, T, o = {}) => raw(n, "question.asked", { question_id: Q, text_id: T, ...(o.node ? { node_id: o.node } : {}) }, o);
export const answeredRaw = (n, Q, T, model = "deepseek-flash", o = {}) =>
  raw(n, "question.answered", { question_id: Q, text_id: T, model }, { actor: navigator, ...o });
export const erasedRaw = (n, Q, o = {}) => raw(n, "question.erased", { question_id: Q, reason: "requested" }, { actor: caregiver, ...o });

/** private-text/1 对象。 */
export const textObj = (T, text, o = {}) => ({
  schema: "private-text/1", text_id: T, learner_id: o.learner ?? LRN, created_at: o.at ?? at(1), text,
});

/** 本机的收据（local）。 */
export const localReceipt = (n, s = n) => ({ event_id: evt(n), recorded_at: at(s), source: "local" });
/** 别的设备带来的收据（import）。 */
export const importReceipt = (n, s = n) => ({ event_id: evt(n), recorded_at: at(s), source: "import", batch_id: impId(1) });

/**
 * 用手写的原文预先摆好一台设备的存储。events 是 [原文, ...]；本机（DEVL）的事件配 local 收据，别的设备的配 import 收据。
 * @param {{events?: string[], texts?: object[], nextSeq?: number, device?: string, learner?: string, restoring?: object|null}} o
 */
export function seededStore({ events = [], texts = [], nextSeq = 1, device = DEVL, learner: lrn = LRN, restoring = null } = {}) {
  const receipts = events.map((r) => {
    const e = JSON.parse(r);
    return e.device_id === device
      ? { event_id: e.event_id, recorded_at: e.occurred_at, source: "local" }
      : { event_id: e.event_id, recorded_at: e.occurred_at, source: "import", batch_id: impId(1) };
  });
  return createFakeBackupStore({ identity: { learner_id: lrn, device_id: device }, nextSeq, inbox: events, receipts, texts, restoring });
}

/** 外壳依赖：固定的 ID 序列和单调的时间。起点很大，不会和手写的 ID 撞。 */
export function makeDeps({ ai, settings = { model: "deepseek-flash" } } = {}) {
  let e = 90000, t = 90000, q = 90000, secs = 100 * 86400; // 第 100 天：比手写的事件都晚
  const state = { settings };
  return {
    state,
    ids: {
      learner: () => LRN, device: () => DEVL, caregiver: () => CG,
      event: () => evt(e++), text: () => tid(t++), question: () => qid(q++),
    },
    now: () => at(secs++),
    getSettings: () => state.settings,
    ai,
  };
}

/**
 * 假的 ai.ask：按脚本回答。script 是 (capability, input, callIndex) => 结果或 Promise。
 * calls 里是每次调用收到的参数（深拷贝）。
 */
export function fakeAi(script = () => ({ ok: true, answer: "默认回答" })) {
  const calls = [];
  return {
    calls,
    async ask(capability, input) {
      calls.push({ capability, input: structuredClone(input) });
      return script(capability, input, calls.length - 1);
    },
  };
}

/** 一个可以手动放行的 Promise。 */
export function gate() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** 一份快照里已接收的事件（照外壳重放的办法）。 */
export const eventsOf = (snapshot) => replayInbox(snapshot.inbox).events();

/** 快照里指定动词的事件。 */
export const ofVerb = (snapshot, verb) => eventsOf(snapshot).filter((e) => e.verb === verb);

/**
 * 信号站看到的问答：从同一份快照算出，被删的问题不列，被删的文字当作不在。
 * 正文取不到时是 null（界面显示「这段文字不在这台设备上」）。
 */
export function visible(snapshot) {
  const events = eventsOf(snapshot);
  const lrn = snapshot.identity.learner_id;
  const erased = erasedTextIds(events, lrn);
  const texts = new Map(snapshot.texts.filter((v) => !erased.has(v.text_id)).map((v) => [v.text_id, v.text]));
  return projectQuestions(events, lrn).questions.filter((q) => !q.erased).map((q) => ({
    question_id: q.question_id, node_id: q.node_id, model: q.answer?.model ?? null, answered: q.answer !== null,
    question: texts.get(q.question_text_id) ?? null, answer: q.answer ? texts.get(q.answer.text_id) ?? null : null,
  }));
}

/** 快照里所有文字的 text_id。 */
export const textIds = (snapshot) => snapshot.texts.map((v) => v.text_id);

// ---------------------------------------------------------------- 备份文件（手工拼明文，不用被测的写入代码）
export const DIGITS = "123456";
export const CREATED = "2026-11-29T10:00:00.000Z";
const line = (o) => JSON.stringify(o) + "\n";

/**
 * 手工拼 backup-manifest 的明文文档。texts 会按 text_id 排好；/1 不带 text 部分。
 * @param {{schema?: string, learner?: string, device?: string, created?: string, inbox?: string[], receipts?: object[], texts?: object[]}} o
 */
export function docBytes({ schema = "backup-manifest/2", learner = LRN, device = DEVB, created = CREATED, inbox = [], receipts = [], texts = [] } = {}) {
  const v2 = schema === "backup-manifest/2";
  const sorted = [...texts].sort((a, b) => (a.text_id < b.text_id ? -1 : a.text_id > b.text_id ? 1 : 0));
  const counts = { inbox: inbox.length, receipt: receipts.length, import: 0, archive: 0, release: 0, ...(v2 ? { text: sorted.length } : {}) };
  const body = [
    line({ schema, created_at: created, learner_id: learner, device_id: device, app_commit: "abc1234", counts }),
    ...inbox.map((r) => line({ t: "inbox", raw: r })),
    ...receipts.map((v) => line({ t: "receipt", v })),
    ...(v2 ? sorted.map((v) => line({ t: "text", v })) : []),
  ].join("");
  const lines = body.split("\n").length - 1;
  const sha256 = createHash("sha256").update(body, "utf8").digest("hex");
  return new TextEncoder().encode(body + line({ t: "end", lines, sha256 }));
}

/** 明文文档 → 文件字节（测试用的小参数，够快）。 */
export const fileBytes = (doc, compression = "none", created = CREATED) => encodeBackup(doc, {
  digits: DIGITS, iterations: 100000, chunkSize: 4096, createdAt: created,
  salt: new Uint8Array(16).fill(7), noncePrefix: new Uint8Array(7).fill(9), compression,
});

/** 手工拼一个备份并读出来：{header, backup}，给 planRestore 用。 */
export async function sourceFile(o = {}, compression = "none") {
  const r = await readBackup(await fileBytes(docBytes(o), compression, o.created ?? CREATED), DIGITS);
  if (!r.ok) throw new Error(`测试自己拼的备份读不出来：${JSON.stringify(r)}`);
  return { header: r.header, backup: r.backup };
}

/** 用被测的 buildBackup 做一份备份（从快照），返回文件字节。 */
export async function exportBackup(snapshot, { compression = "none", now = at(300000) } = {}) {
  const r = await buildBackup(snapshot, {
    digits: DIGITS, now, random: (n) => new Uint8Array(n).fill(3), appCommit: "abc1234", compression, iterations: 100000, chunkSize: 4096,
  });
  if (!r.ok) throw new Error(`做备份失败：${JSON.stringify(r)}`);
  return r.bytes;
}

/** 不靠被测的读取代码，直接解开备份的明文，按行看：清单、各行、text 行。 */
export async function peek(bytes) {
  const d = await decodeBackup(bytes, DIGITS);
  if (!d.ok) throw new Error(`解不开：${JSON.stringify(d)}`);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(d.doc);
  const rows = text.slice(0, -1).split("\n").map((l) => JSON.parse(l));
  return { doc: text, rows, manifest: rows[0], texts: rows.filter((r) => r.t === "text").map((r) => r.v), end: rows.at(-1) };
}

/** 一串没有文字的无关事件（单独的尝试），用来把项目数撑过 500，让恢复分成两批。 */
export function padding(count, { dev = DEVB, firstSeq = 1, firstN = 5000 } = {}) {
  return Array.from({ length: count }, (_, i) =>
    raw(firstN + i, "attempt.started", { mode: "first" }, { dev, seq: firstSeq + i, at: at(1000 + i), attempt_id: attId(firstN + i), content: QUIZ_CONTENT }));
}
