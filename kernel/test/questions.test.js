// 6b-1（#86，docs/specs/questions.md 第 3、7 节）：问题投影 projectQuestions 和「哪些文字算被删的」erasedTextIds。
// 验收测试的作者写，实现者不改（受保护路径）。事件全部手写，期望值按规格手算成字面值。
// 接口：import { projectQuestions, erasedTextIds } from "kernel/js/questions.js"
// 跑法：node --test kernel/test/questions.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { projectQuestions, erasedTextIds } from "../js/questions.js";

const LRN = "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XC";
const OTHER = "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XD";
const CG = "cg_02K9M4P7Q3R5T8V6WY0XCA1BDE";
const DEV1 = "dev_03J7Q2W5E8R7T4V6Y0XCA2BDFH";
const DEV2 = "dev_03J7Q2W5E8R7T4V6Y0XCA2BDFJ";
const pad = (n) => String(n).padStart(26, "0");
const q = (n) => `q_${pad(n)}`;
const t = (n) => `txt_${pad(n)}`;
const evtId = (n) => `evt_${pad(n)}`;
const at = (s) => `2026-11-29T08:00:${String(s).padStart(2, "0")}.000Z`;
const CONTENT = {
  node_id: "biology.genetics.chromosome-intro",
  activity_id: "act.simulation.chromosome-intro-01",
  activity_kind: "simulation",
  activity_version: 1,
  content_release: "rel_" + "5e1f0c9a8b7d6e4f".repeat(4),
};
const NODE_STAR = "math.number.fraction-intro";
const learner = { type: "learner", id: LRN };
const caregiver = { type: "caregiver", id: CG };
const navigator = { type: "system", id: "sys:navigator" };

/** 一条事件。n 决定 event_id；默认 device_seq = n、时间 = 08:00:n 秒、设备 DEV1。 */
function ev(n, verb, payload, o = {}) {
  const e = {
    schema: "event/2", event_id: evtId(n), learner_id: o.learner ?? LRN, device_id: o.dev ?? DEV1,
    device_seq: o.seq ?? n, occurred_at: o.at ?? at(n), actor: o.actor ?? learner, verb, payload,
  };
  if (o.content) e.content = o.content;
  return e;
}
const asked = (n, Q, T, o = {}) => ev(n, "question.asked", { question_id: Q, text_id: T, ...(o.node ? { node_id: o.node } : {}) }, o);
const answered = (n, Q, T, model, o = {}) => ev(n, "question.answered", { question_id: Q, text_id: T, ...(model ? { model } : {}) },
  { actor: model ? navigator : caregiver, ...o });
const erased = (n, Q, o = {}) => ev(n, "question.erased", { question_id: Q, reason: "requested" }, { actor: caregiver, ...o });
const textErased = (n, T, o = {}) => ev(n, "text.erased", { text_id: T, reason: "requested" }, { actor: caregiver, ...o });

const byId = (res, Q) => res.questions.find((x) => x.question_id === Q);
const sorted = (a) => [...a].sort();

// ---------------------------------------------------------------- projectQuestions

test("没有事件：空投影", () => {
  assert.deepEqual(projectQuestions([], LRN), { algorithm_version: 1, questions: [], conflicts: [] });
});

test("一问一答：每个字段照规格第 3 节", () => {
  const res = projectQuestions([asked(1, q(1), t(1)), answered(2, q(1), t(2), "deepseek-flash")], LRN);
  assert.deepEqual(res, {
    algorithm_version: 1,
    questions: [{
      question_id: q(1), asked_at: at(1), node_id: null, question_text_id: t(1), question_text_ids: [t(1)],
      answer: { text_id: t(2), model: "deepseek-flash", at: at(2) }, answer_text_ids: [t(2)], erased: false,
    }],
    conflicts: [],
  });
});

test("还没回答：answer 是 null，answer_text_ids 是空数组", () => {
  const res = projectQuestions([asked(1, q(1), t(1))], LRN);
  assert.deepEqual(res.questions, [{
    question_id: q(1), asked_at: at(1), node_id: null, question_text_id: t(1), question_text_ids: [t(1)],
    answer: null, answer_text_ids: [], erased: false,
  }]);
  assert.deepEqual(res.conflicts, []);
});

test("node_id：活动里提的取 content.node_id，星球页上提的取 payload node_id，都没有是 null", () => {
  const res = projectQuestions([
    asked(1, q(1), t(1), { content: CONTENT }),
    asked(2, q(2), t(2), { node: NODE_STAR }),
    asked(3, q(3), t(3)),
  ], LRN);
  assert.equal(byId(res, q(1)).node_id, "biology.genetics.chromosome-intro");
  assert.equal(byId(res, q(2)).node_id, NODE_STAR);
  assert.equal(byId(res, q(3)).node_id, null);
});

test("questions 按提问的排序键从新到旧", () => {
  const res = projectQuestions([asked(2, q(2), t(2)), asked(1, q(1), t(1)), asked(3, q(3), t(3))], LRN);
  assert.deepEqual(res.questions.map((x) => x.question_id), [q(3), q(2), q(1)]);
});

test("排序不看数组顺序，看完整排序键（occurred_at，再 device_id，再 device_seq）", () => {
  // 同一毫秒：DEV2 排在 DEV1 之后，所以 DEV2 那条更新；同设备同时间：device_seq 大的更新
  const a = asked(1, q(1), t(1), { at: at(5), dev: DEV1, seq: 1 });
  const b = asked(2, q(2), t(2), { at: at(5), dev: DEV2, seq: 1 });
  const c = asked(3, q(3), t(3), { at: at(5), dev: DEV1, seq: 2 });
  const d = asked(4, q(4), t(4), { at: at(4), dev: DEV2, seq: 9 });
  // 键：d(04,DEV2) < a(05,DEV1,1) < c(05,DEV1,2) < b(05,DEV2,1)；从新到旧：b c a d
  for (const input of [[a, b, c, d], [d, c, b, a], [b, d, a, c]]) {
    assert.deepEqual(projectQuestions(input, LRN).questions.map((x) => x.question_id), [q(2), q(3), q(1), q(4)]);
  }
});

test("同一个问题有两个回答：排序键最小的生效，两段文字都在 answer_text_ids 里，没生效的回答不进 conflicts", () => {
  const A1 = answered(2, q(1), t(2), "model-late", { at: at(20) });
  const A2 = answered(3, q(1), t(3), "model-early", { at: at(10), dev: DEV2 });
  for (const input of [[asked(1, q(1), t(1)), A1, A2], [A2, A1, asked(1, q(1), t(1))]]) {
    const res = projectQuestions(input, LRN);
    const x = byId(res, q(1));
    assert.deepEqual(x.answer, { text_id: t(3), model: "model-early", at: at(10) });
    assert.deepEqual(sorted(x.answer_text_ids), sorted([t(2), t(3)]));
    assert.deepEqual(res.conflicts, []);
  }
});

test("回答的排序键逐级比：occurred_at 相同看 device_id，再看 device_seq，再看 event_id", () => {
  const base = asked(1, q(1), t(1), { at: at(1) });
  // device_id：DEV1 < DEV2
  let r = projectQuestions([base, answered(2, q(1), t(2), "m2", { at: at(9), dev: DEV2, seq: 1 }), answered(3, q(1), t(3), "m3", { at: at(9), dev: DEV1, seq: 7 })], LRN);
  assert.equal(byId(r, q(1)).answer.text_id, t(3));
  // device_seq：同设备同时间，seq 小的生效（按整数比：2 < 10，不是按字符串）
  r = projectQuestions([base, answered(2, q(1), t(2), "m2", { at: at(9), seq: 10 }), answered(3, q(1), t(3), "m3", { at: at(9), seq: 2 })], LRN);
  assert.equal(byId(r, q(1)).answer.text_id, t(3));
  // event_id：设备、序号都相同时（日志不会接收，但投影照排序键办），event_id 小的生效
  r = projectQuestions([base, answered(8, q(1), t(2), "m2", { at: at(9), seq: 5 }), answered(7, q(1), t(3), "m3", { at: at(9), seq: 5 })], LRN);
  assert.equal(byId(r, q(1)).answer.text_id, t(3));
  // occurred_at 最先比：时间早的生效，哪怕 device_id 更大、seq 更大
  r = projectQuestions([base, answered(2, q(1), t(2), "m2", { at: at(8), dev: DEV2, seq: 99 }), answered(3, q(1), t(3), "m3", { at: at(9), dev: DEV1, seq: 1 })], LRN);
  assert.equal(byId(r, q(1)).answer.text_id, t(2));
});

test("同一个问题有两条提问：排序键最小的生效；asked_at、node_id、question_text_id 都跟着它；没生效的进 conflicts", () => {
  const late = asked(2, q(1), t(2), { at: at(30), node: NODE_STAR });
  const early = asked(1, q(1), t(1), { at: at(10), content: CONTENT });
  for (const input of [[late, early], [early, late]]) {
    const res = projectQuestions(input, LRN);
    assert.equal(res.questions.length, 1);
    const x = res.questions[0];
    assert.equal(x.asked_at, at(10));
    assert.equal(x.node_id, "biology.genetics.chromosome-intro");
    assert.equal(x.question_text_id, t(1));
    assert.deepEqual(sorted(x.question_text_ids), sorted([t(1), t(2)]));
    assert.equal(res.conflicts.length, 1);
    assert.equal(res.conflicts[0].event_id, evtId(2));
    assert.equal(typeof res.conflicts[0].reason, "string");
  }
});

test("没有提问的回答：不生效，进 conflicts，不出现在有 answer 的问题里", () => {
  const res = projectQuestions([answered(1, q(9), t(9), "m")], LRN);
  assert.deepEqual(res.conflicts.map((c) => c.event_id), [evtId(1)]);
  assert.equal(typeof res.conflicts[0].reason, "string");
  const x = byId(res, q(9));
  assert.ok(x === undefined || (x.answer === null && x.question_text_id === null), "悬空回答不能被当成已回答的问题");
});

test("其他孩子的事件一律不看：不出现在 questions，也不进 conflicts，也不影响本孩子的问题", () => {
  const res = projectQuestions([
    asked(1, q(1), t(1)),
    asked(2, q(2), t(2), { learner: OTHER }),
    answered(3, q(1), t(3), "m", { learner: OTHER, actor: { type: "system", id: "sys:navigator" } }),
    erased(4, q(1), { learner: OTHER }),
    answered(5, q(7), t(7), "m", { learner: OTHER }),
  ], LRN);
  assert.deepEqual(res.questions.map((x) => x.question_id), [q(1)]);
  const x = res.questions[0];
  assert.equal(x.answer, null);
  assert.deepEqual(x.answer_text_ids, []);
  assert.equal(x.erased, false);
  assert.deepEqual(res.conflicts, []);
  // 换成那个孩子来看，看到的是他自己的
  assert.deepEqual(projectQuestions([asked(2, q(2), t(2), { learner: OTHER })], OTHER).questions.map((y) => y.question_id), [q(2)]);
});

test("question.erased：erased 为 true，问题仍然在 questions 里，文字编号照旧列出", () => {
  const res = projectQuestions([asked(1, q(1), t(1)), answered(2, q(1), t(2), "m"), erased(3, q(1))], LRN);
  const x = byId(res, q(1));
  assert.equal(x.erased, true);
  assert.equal(x.question_text_id, t(1));
  assert.deepEqual(x.question_text_ids, [t(1)]);
  assert.deepEqual(x.answer_text_ids, [t(2)]);
  assert.deepEqual(res.conflicts, []);
});

test("删除标记不看先后：删除的排序键比提问和回答还早，也算删了", () => {
  const res = projectQuestions([erased(1, q(1), { at: at(1) }), asked(2, q(1), t(1), { at: at(20) }), answered(3, q(1), t(2), "m", { at: at(30) })], LRN);
  assert.equal(byId(res, q(1)).erased, true);
});

test("删除只管它指的那个问题", () => {
  const res = projectQuestions([asked(1, q(1), t(1)), asked(2, q(2), t(2)), erased(3, q(1))], LRN);
  assert.equal(byId(res, q(1)).erased, true);
  assert.equal(byId(res, q(2)).erased, false);
});

test("只有 question.erased、没有提问：也出现在 questions 里，erased 为 true，其余为空", () => {
  const res = projectQuestions([erased(1, q(5))], LRN);
  assert.deepEqual(res.questions, [{
    question_id: q(5), asked_at: null, node_id: null, question_text_id: null, question_text_ids: [],
    answer: null, answer_text_ids: [], erased: true,
  }]);
  assert.deepEqual(res.conflicts, []);
});

test("验收表第 3 行（本机删了 Q，旧备份带来更早的第二条提问 B 和一条回答）：Q 仍是删的，B 和回答的文字都被列出", () => {
  // 本机：提问 A（08:00:40）+ 删除；旧备份：提问 B（08:00:10，排序键更早）+ 回答 R。投影不看事件到达的先后。
  const A = asked(1, q(1), t(1), { at: at(40) });
  const E = erased(2, q(1), { at: at(50) });
  const B = asked(3, q(1), t(2), { at: at(10), dev: DEV2 });
  const R = answered(4, q(1), t(3), "old-model", { at: at(11), dev: DEV2 });
  for (const input of [[A, E, B, R], [B, R, A, E]]) {
    const res = projectQuestions(input, LRN);
    assert.equal(res.questions.length, 1);
    const x = res.questions[0];
    assert.equal(x.erased, true);
    assert.deepEqual(sorted(x.question_text_ids), sorted([t(1), t(2)]));
    assert.deepEqual(x.answer_text_ids, [t(3)]);
    assert.deepEqual(erasedTextIds(input, LRN), new Set([t(1), t(2), t(3)]));
  }
});

test("验收表第 4 行（悬空回答 answered(Q,R) + question.erased(Q)，提问还没到）：Q 是删的，R 在 answer_text_ids 里", () => {
  const res = projectQuestions([answered(1, q(1), t(7), "m"), erased(2, q(1))], LRN);
  const x = byId(res, q(1));
  assert.equal(x.erased, true);
  assert.deepEqual(x.answer_text_ids, [t(7)]);
  assert.deepEqual(x.question_text_ids, []);
  assert.equal(x.question_text_id, null);
  assert.equal(x.asked_at, null);
  assert.equal(x.answer, null, "没有提问的回答不生效");
  assert.deepEqual(erasedTextIds([answered(1, q(1), t(7), "m"), erased(2, q(1))], LRN), new Set([t(7)]));
  // 提问后来到了：同一个问题、同样是删的
  const later = projectQuestions([answered(1, q(1), t(7), "m"), erased(2, q(1)), asked(3, q(1), t(8))], LRN);
  assert.equal(byId(later, q(1)).erased, true);
  assert.deepEqual(byId(later, q(1)).question_text_ids, [t(8)]);
});

test("投影不读文字，也不改传进来的事件", () => {
  const input = [asked(1, q(1), t(1)), answered(2, q(1), t(2), "m")];
  const copy = JSON.parse(JSON.stringify(input));
  projectQuestions(input, LRN);
  assert.deepEqual(input, copy);
});

// ---------------------------------------------------------------- erasedTextIds（第 7 节「哪些文字算被删的」）

test("erasedTextIds 返回 Set；没有删除时是空的", () => {
  const s = erasedTextIds([asked(1, q(1), t(1)), answered(2, q(1), t(2), "m")], LRN);
  assert.ok(s instanceof Set);
  assert.equal(s.size, 0);
});

test("question.erased：这个问题所有提问和回答的 text_id 都算被删，别的问题的不算", () => {
  const events = [
    asked(1, q(1), t(1)), answered(2, q(1), t(2), "m"), answered(3, q(1), t(3), "m2", { dev: DEV2, at: at(30) }),
    asked(4, q(2), t(4)), answered(5, q(2), t(5), "m"),
    erased(6, q(1)),
  ];
  assert.deepEqual(erasedTextIds(events, LRN), new Set([t(1), t(2), t(3)]));
});

test("text.erased 直接指到的文字算被删，但它所在的问题不因此算删", () => {
  const events = [asked(1, q(1), t(1)), answered(2, q(1), t(2), "m"), textErased(3, t(2))];
  assert.deepEqual(erasedTextIds(events, LRN), new Set([t(2)]));
  assert.equal(byId(projectQuestions(events, LRN), q(1)).erased, false);
});

test("text.erased 指到一段没有任何事件引用的文字，也算", () => {
  assert.deepEqual(erasedTextIds([textErased(1, t(99))], LRN), new Set([t(99)]));
});

test("两种来源合在一起；同一段文字只出现一次", () => {
  const events = [asked(1, q(1), t(1)), erased(2, q(1)), textErased(3, t(1)), textErased(4, t(50))];
  assert.deepEqual(erasedTextIds(events, LRN), new Set([t(1), t(50)]));
});

test("其他孩子的删除不算：同一个 question_id、同一个 text_id 也不受影响", () => {
  const events = [asked(1, q(1), t(1)), erased(2, q(1), { learner: OTHER }), textErased(3, t(1), { learner: OTHER })];
  assert.equal(erasedTextIds(events, LRN).size, 0);
});

test("其他孩子的提问、回答里的文字，不因为本孩子的删除而被列出", () => {
  const events = [asked(1, q(1), t(1)), asked(2, q(1), t(2), { learner: OTHER }), erased(3, q(1))];
  assert.deepEqual(erasedTextIds(events, LRN), new Set([t(1)]));
});

test("只有 question.erased、没有任何提问和回答：集合是空的", () => {
  assert.equal(erasedTextIds([erased(1, q(1))], LRN).size, 0);
});

test("事件到达的顺序不影响结果", () => {
  const events = [asked(1, q(1), t(1)), answered(2, q(1), t(2), "m"), erased(3, q(1)), asked(4, q(2), t(4))];
  const a = erasedTextIds(events, LRN);
  const b = erasedTextIds([...events].reverse(), LRN);
  assert.deepEqual(a, b);
  assert.deepEqual(a, new Set([t(1), t(2)]));
});
