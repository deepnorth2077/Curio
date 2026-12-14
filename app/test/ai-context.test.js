import test from "node:test";
import assert from "node:assert/strict";
import { buildContext, buildMessages, NAVIGATOR_VERSION } from "../ai-navigator.js";

const nowMs = Date.parse("2026-11-29T00:00:00Z");
const learnerId = "captain";
const simId = "act.simulation.chromosome-pack-01";
const secondId = "act.simulation.dna-book-01";
const card = {
  id: "star", title: "星", driving_question: "怎么装下？", objectives: ["试着卷一卷。"],
  lenses: [
    { band: "G1-2", approach: "低年级讲法" },
    { band: "G5-6", approach: "高年级讲法" },
    { band: "G7-8", approach: "近似初中讲法" },
    { band: "G7-9", approach: "初中讲法" },
  ],
  misconceptions: ["A", "B", "C", "D"].map((id) => ({ id, text: "想法" + id })),
  sources: ["不应发出"], activities: ["missing", "quiz", simId, secondId],
};

function simulation(id, title) {
  return {
    entry: { id, kind: "simulation" },
    module: { manifest: { id, title, targets: [card.id], age_band: "G3-4" } },
  };
}
const activities = new Map([
  ["quiz", { entry: { id: "quiz", kind: "quiz" }, def: { targets: ["star"] } }],
  ["other-quiz", { entry: { id: "other-quiz", kind: "quiz" }, def: { targets: ["elsewhere"] } }],
  [simId, simulation(simId, "探索一")],
  [secondId, simulation(secondId, "探索二")],
]);
const inputs = {
  card, activities, events: [], learnerId, nowMs, where: "star",
  profile: { entry_year: 2019, textbooks: { math: "不应发出" }, name: "不应发出" },
};

function simEvent(verb, seq, payload) {
  return {
    verb, payload, device_seq: seq, event_id: "id-" + seq, attempt_id: "run", device_id: "device",
    learner_id: learnerId, actor: { type: "learner", id: learnerId },
    content: { activity_kind: "simulation", activity_id: simId, node_id: "star" },
  };
}

test("星页和活动入口共用探索与有效进度，只有 where 随入口变化", () => {
  const events = [
    simEvent("attempt.started", 1, { mode: "first" }),
    simEvent("sim.observed", 2, { observable: "station.completed", value: 1 }),
  ];
  const onStar = buildContext({ ...inputs, events });
  const inActivity = buildContext({ ...inputs, events, where: "activity" });
  assert.deepEqual(onStar, {
    age_band: "G7-9",
    context: {
      node: { id: "star", title: "星", driving_question: "怎么装下？", objectives: ["试着卷一卷。"], lens: "初中讲法" },
      exploration: { id: simId, title: "探索一", station_count: 4 },
      progress: { completed_stations: [1], activity_completed: false }, where: "star", wrong_guesses: [],
    },
  });
  assert.deepEqual(inActivity.context, { ...onStar.context, where: "activity" });
  events.push(simEvent("attempt.completed", 3, { duration_ms: 800 }));
  assert.deepEqual(buildContext({ ...inputs, events }).context.progress,
    { completed_stations: [1, 2, 3, 4], activity_completed: true });
  assert.equal(JSON.stringify(onStar).includes("不应发出"), false);
});

test("无星也用舰长本学年的年龄，没资料或年级越界才使用缺省年龄", () => {
  for (const [year, age_band] of [
    [2026, "G1-2"], [2024, "G3-4"], [2022, "G5-6"], [2020, "G7-9"],
    [2017, "G10-12"], [2015, "G10-12"], [2014, "G3-4"], [2027, "G3-4"], [null, "G3-4"],
  ]) {
    const profile = year === null ? null : { entry_year: year };
    assert.deepEqual(buildContext({ ...inputs, card: null, profile }), { age_band, context: null });
  }
});

test("镜头先同学段，再按起始年级距离，平手选低年级；无镜头和无探索时省略字段", () => {
  const result = buildContext({ ...inputs, profile: null });
  assert.equal(result.context.node.lens, "低年级讲法");
  const nearest = buildContext({ ...inputs, profile: null, card: { ...card, lenses: [card.lenses[2]] } });
  assert.equal(nearest.context.node.lens, "近似初中讲法");
  const plain = buildContext({ ...inputs, card: { ...card, lenses: null, activities: ["missing", "quiz"] } });
  assert.equal(Object.hasOwn(plain.context.node, "lens"), false);
  assert.equal(Object.hasOwn(plain.context, "exploration"), false);
  assert.equal(Object.hasOwn(plain.context, "progress"), false);
});

test("误区只来自这个孩子、目标含本星的挑战错答；按事件时间取最近三种", () => {
  const answer = (id, seq, overrides = {}) => ({
    learner_id: learnerId, verb: "item.answered", content: { activity_id: "quiz", node_id: "star" },
    payload: { correct: false, misconception: id, response: "私人文字" },
    occurred_at: new Date(nowMs + seq * 1000).toISOString(),
    device_id: "computer", device_seq: seq, event_id: "ans-" + seq, ...overrides,
  });
  const events = [
    answer("A", 1), answer("C", 9), answer("A", 7), answer("B", 4), answer("C", 2), answer("D", 5),
    answer("unknown", 11), answer("B", 12, { verb: "poe.predicted" }), answer("B", 13, { learner_id: "other" }),
    answer("B", 14, { content: { activity_id: "other-quiz" } }), answer("B", 15, { content: { activity_id: simId } }),
    answer("B", 16, { payload: { correct: true, misconception: "B" } }), answer(undefined, 17),
  ];
  assert.deepEqual(buildContext({ ...inputs, events }).context.wrong_guesses, ["想法C", "想法A", "想法D"]);
});

test("站号排序去重；历史先跳过缺项或空白的轮次，再取最近三轮，保留原文", () => {
  const { age_band, context } = buildContext(inputs);
  context.progress.completed_stations = [2, 1, 2];
  const history = [
    { q: "old", a: "old" }, { q: "q1", a: "a1" }, { q: " q2 ", a: "a2" },
    { q: "q3", a: "a3" }, { q: "", a: "skip" }, { q: "skip", a: "  " }, null, { q: "skip" },
  ];
  const messages = buildMessages({ question: "现在？", age_band, context, history });
  assert.equal(NAVIGATOR_VERSION, 2);
  assert.match(messages[0].content, /已经做完第 1、2 站，一共 4 站。/);
  assert.deepEqual(context.progress.completed_stations, [2, 1, 2]);
  assert.deepEqual(messages.slice(1).map((message) => message.content),
    ["q1", "a1", " q2 ", "a2", "q3", "a3", "现在？"]);
});
