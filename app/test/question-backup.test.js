import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { buildBackup, decodeBackup, readBackup } from "../backup.js";
import { askQuestion, readQuestions } from "../questions.js";
import { openSession } from "../session.js";
import { replayInbox } from "../../kernel/js/log.js";
import { CONTENT, STAR, fakeAi, makeDeps, seededStore } from "./question-kit.js";
import { planRestore } from "../restore.js";
import { defaultSettings, defaultStore, prepareSettings, readSettings, readStore } from "../ai-settings.js";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/backup/", import.meta.url));
const ref = fileURLToPath(new URL("../../tools/backup_ref.py", import.meta.url));
const key = "123456";
const decodePython = (path) => {
  const r = spawnSync("python3", [ref, "decode", path, key]);
  assert.equal(r.status, 0, r.stderr?.toString());
  return r.stdout;
};

test("提问时空的 node_id 表示没有星球", async (t) => {
  for (const [name, source] of [["普通提问", {}], ["活动内提问", { content: CONTENT }]]) {
    await t.test(name, async () => {
      const store = seededStore();
      const deps = makeDeps({ ai: fakeAi() });
      const session = await openSession(store, deps);
      const result = await askQuestion(session, deps, { question: "为什么？", node_id: null, ...source });

      const { inbox } = await store.snapshot();
      assert.deepEqual(replayInbox(inbox).quarantined(), []);
      assert.equal(result.ok, true);
      const asked = session.log.events().filter((e) => e.verb === "question.asked");
      assert.equal(asked.length, 1);
      assert.equal(Object.hasOwn(asked[0].payload, "node_id"), false);
      assert.deepEqual(asked[0].content, source.content);
    });
  }

  await t.test("活动和星球同时指定时拒绝写入", async () => {
    const store = seededStore();
    const deps = makeDeps({ ai: fakeAi() });
    const session = await openSession(store, deps);
    const result = await askQuestion(session, deps, { question: "为什么？", content: CONTENT, node_id: STAR });
    assert.deepEqual(result, { ok: false, error: "bad_request" });
    assert.deepEqual((await store.snapshot()).inbox, []);
  });
});

for (const version of [1, 2]) {
  for (const kind of ["none", "gzip"]) {
    test(`固定样例 v${version}-${kind} 在 JS 和 Python 中解出相同的原文`, async () => {
      const path = join(fixtures, `v${version}-${kind}.curio`);
      const expected = readFileSync(join(fixtures, version === 1 ? "expected-doc.jsonl" : "expected-v2-doc.jsonl"));
      const bytes = readFileSync(path);
      assert.deepEqual(Buffer.from((await decodeBackup(bytes, key)).doc), expected);
      assert.deepEqual(decodePython(path), expected);
      const { backup, header } = await readBackup(bytes, key);
      assert.equal(header.compression, kind);
      assert.equal(backup.manifest.schema, `backup-manifest/${version}`);
      const lines = expected.toString().trimEnd().split("\n").map((s) => JSON.parse(s));
      assert.deepEqual(backup.texts, lines.filter((l) => l.t === "text").map((l) => l.v));
    });
  }
}

test("新外壳写的 gzip 备份由 Python 原样解开，清理前的快照也只导出可见正文", async (t) => {
  const { backup } = await readBackup(readFileSync(join(fixtures, "v2-none.curio")), key);
  const { learner_id, device_id, created_at } = backup.manifest;
  const [ask] = backup.inbox.map(JSON.parse);
  const erased = { ...ask, event_id: "evt_" + "9".padStart(26, "0"), device_seq: 9, verb: "question.erased",
    actor: { type: "caregiver", id: "cg_" + "0".repeat(26) }, payload: { question_id: ask.payload.question_id, reason: "requested" } };
  const snapshot = { identity: { learner_id, device_id }, inbox: [...backup.inbox, JSON.stringify(erased)],
    receipts: backup.receipt, imports: [], archive: [], releases: [], texts: backup.texts };
  const result = await buildBackup(snapshot, { digits: key, now: created_at, appCommit: "83f75b6",
    iterations: 100000, compression: "gzip", random: (n) => crypto.getRandomValues(new Uint8Array(n)) });
  assert.equal(result.ok, true);
  const dir = mkdtempSync(join(tmpdir(), "curio-questions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, result.fileName);
  writeFileSync(file, result.bytes);
  const doc = decodePython(file);
  assert.deepEqual(Buffer.from((await decodeBackup(result.bytes, key)).doc), doc);
  const rows = doc.toString().trimEnd().split("\n").map((s) => JSON.parse(s));
  assert.equal(rows[0].schema, "backup-manifest/2");
  assert.equal(rows[0].counts.text, 2);
  assert.deepEqual(rows.filter((r) => r.t === "text").map((r) => r.v), backup.texts.slice(2));
  for (const v of backup.texts.slice(0, 2)) assert.ok(!doc.toString().includes(v.text));
  assert.deepEqual(readQuestions(snapshot).map((q) => q.answer.model), ["test-model-2"]);
});

test("模型名去除首尾空白后按 Unicode 码点计数", () => {
  const settings = { ...defaultSettings(), key: "test-key" };
  const model = "🔎".repeat(128);
  assert.equal(prepareSettings({ ...settings, model: " " + model + " " }).settings.model, model);
  assert.equal(prepareSettings({ ...settings, model: model + "字" }).ok, false);
});

test("旧的超长模型名仍能在家长配置里修改，发请求前会被拒绝", () => {
  const model = "旧".repeat(129);
  const list = defaultStore();
  list.configs[0].model = model;
  for (const raw of [{ ...defaultSettings(), model }, list]) {
    const storage = { getItem: () => JSON.stringify(raw) };
    assert.equal(readStore(storage).configs[0].model, model);
    assert.equal(readSettings(storage), null);
  }
});

test("隔离的删除和另一个孩子的删除都不能排除本机应补的文字", async () => {
  const file = await readBackup(readFileSync(join(fixtures, "v2-none.curio")), key);
  const { backup } = file;
  const ask = JSON.parse(backup.inbox[0]);
  const deletion = { ...ask, verb: "question.erased", actor: { type: "caregiver", id: "cg_" + "0".repeat(26) },
    payload: { question_id: ask.payload.question_id, reason: "requested" } };
  const foreign = { ...deletion, event_id: "evt_" + "8".padStart(26, "0"), device_seq: 8, learner_id: "lrn_" + "0".repeat(26) };
  const local = { identity: { learner_id: ask.learner_id, device_id: ask.device_id }, nextSeq: 5, inbox: [...backup.inbox],
    receipts: backup.receipt, imports: [], archive: [], releases: [], texts: [] };
  backup.inbox.push(JSON.stringify(deletion), JSON.stringify(foreign));
  const plan = planRestore(local, file, { now: ask.occurred_at, batchId: "imp_" + "0".repeat(26), inputKey: key });
  assert.equal(plan.record.quarantined_new, 1);
  assert.deepEqual(plan.items.filter((it) => it.text).map((it) => it.text), backup.texts);
});
