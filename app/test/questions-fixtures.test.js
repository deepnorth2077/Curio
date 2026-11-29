// 6b-1（#86，docs/specs/questions.md 第 8 节「固定样例文件」和验收表最后一行）：四份固定样例备份。
// 验收测试（测试代理按 questions.md 第 3 稿写），实现者不能改期望值。
// `/2` 的两份样例和 expected-v2-doc.jsonl 是实现者生成的，所以这里不信它们：
// 先用 node 自带的工具把明文逐行核对一遍，是否符合规格第 8 节（和第 4 节），再核对 JS 读出来的和明文一致。
// 测试密钥 123456（backup.md 2.1，公开）。跑法：node --test app/test/questions-fixtures.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { decodeBackup, readBackup } from "../backup.js";
import { planRestore, runRestore } from "../restore.js";
import { projectQuestions } from "../../kernel/js/questions.js";
import { createLog } from "../../kernel/js/log.js";
import { createFakeBackupStore } from "./fake-backup-store.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tests", "fixtures", "backup");
const bytes = (name) => new Uint8Array(readFileSync(join(dir, name)));
const KEY = "123456";
const ULID = "[0-7][0-9A-HJKMNP-TV-Z]{25}";
const RE = {
  lrn: new RegExp(`^lrn_${ULID}$`), dev: new RegExp(`^dev_${ULID}$`), txt: new RegExp(`^txt_${ULID}$`), evt: new RegExp(`^evt_${ULID}$`),
  q: new RegExp(`^q_${ULID}$`), ts: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, commit: /^[0-9a-f]{7,40}$/, hex64: /^[0-9a-f]{64}$/,
};
const cps = (s) => [...s].length;
const sameKeys = (o, keys) => assert.deepEqual(Object.keys(o), keys);

const FILES = [
  { name: "v1-none.curio", plain: "expected-doc.jsonl", schema: "backup-manifest/1", compression: "none" },
  { name: "v1-gzip.curio", plain: "expected-doc.jsonl", schema: "backup-manifest/1", compression: "gzip" },
  { name: "v2-none.curio", plain: "expected-v2-doc.jsonl", schema: "backup-manifest/2", compression: "none" },
  { name: "v2-gzip.curio", plain: "expected-v2-doc.jsonl", schema: "backup-manifest/2", compression: "gzip" },
];

// ---------------------------------------------------------------- 四份都读得出，解开的明文逐字节等于期望文件

for (const f of FILES) {
  test(`验收 22：${f.name}：JS 读得出，解开的明文逐字节等于 ${f.plain}`, async () => {
    const file = bytes(f.name);
    const d = await decodeBackup(file, KEY);
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.equal(d.header.compression, f.compression);
    assert.deepEqual(Array.from(d.doc), Array.from(bytes(f.plain)));
    const r = await readBackup(file, KEY);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.backup.manifest.schema, f.schema);
    // 文件头里的 created_at 和清单的一样
    assert.equal(r.header.created_at, r.backup.manifest.created_at);
  });
}

test("验收 22：同一个 /2 明文的两份文件：外层参数一致，只有压缩方式不同（README 写的 created_at、分块、迭代次数）", async () => {
  const a = (await decodeBackup(bytes("v2-none.curio"), KEY)).header;
  const b = (await decodeBackup(bytes("v2-gzip.curio"), KEY)).header;
  for (const k of ["format", "created_at", "kdf", "iterations", "chunk_size", "cipher"]) assert.equal(a[k], b[k], k);
  assert.equal(a.created_at, "2026-11-29T08:20:00.000Z", "README 写的 created_at");
  assert.equal(a.chunk_size, 4096, "README 写的分块");
  assert.equal(a.iterations, 600000, "README 写的迭代次数");
  assert.deepEqual([a.compression, b.compression], ["none", "gzip"]);
});

// ---------------------------------------------------------------- 独立核对 /2 明文符合规格

/** 把明文按行拆开；先查整体的写法（第 4 节第一段）。 */
function lines(plain) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain);
  assert.notEqual(text.charCodeAt(0), 0xfeff, "不能以 BOM 开头");
  assert.ok(text.endsWith("\n"), "每行以 \\n 结尾，包括最后一行");
  const rows = text.slice(0, -1).split("\n");
  assert.ok(rows.every((r) => r.length > 0), "没有空行");
  return { text, rows, objs: rows.map((r) => JSON.parse(r)) };
}

test("验收 22（独立核对）：expected-v2-doc.jsonl 符合第 8 节：/2、六个计数键、text 在最后、按 text_id 排好、learner_id 等于清单、文字符合 private-text/1", () => {
  const plain = bytes("expected-v2-doc.jsonl");
  const { rows, objs } = lines(plain);
  const [m] = objs;
  // 清单
  sameKeys(m, ["schema", "created_at", "learner_id", "device_id", "app_commit", "counts"]);
  assert.equal(m.schema, "backup-manifest/2");
  assert.match(m.created_at, RE.ts);
  assert.match(m.learner_id, RE.lrn);
  assert.match(m.device_id, RE.dev);
  assert.match(m.app_commit, RE.commit);
  sameKeys(m.counts, ["inbox", "receipt", "import", "archive", "release", "text"]);
  for (const [k, v] of Object.entries(m.counts)) assert.ok(Number.isInteger(v) && v >= 0, `counts.${k}`);
  // 各部分的顺序：inbox、receipt、import、archive、release、text，最后是 end
  const order = ["inbox", "receipt", "import", "archive", "release", "text"];
  const body = objs.slice(1, -1);
  let last = -1;
  for (const o of body) {
    const at = order.indexOf(o.t);
    assert.ok(at >= 0, `行的种类 ${o.t} 不认识`);
    assert.ok(at >= last, "各部分的顺序不能乱，text 在最后");
    last = at;
  }
  for (const k of order) assert.equal(body.filter((o) => o.t === k).length, m.counts[k], `${k} 的行数等于 counts`);
  assert.equal(body.at(-1).t, "text", "文字部分排在 end 前面");
  // 文字行
  const texts = body.filter((o) => o.t === "text");
  assert.ok(texts.length >= 1);
  for (const row of texts) {
    sameKeys(row, ["t", "v"]);
    sameKeys(row.v, ["schema", "text_id", "learner_id", "created_at", "text"]);
    assert.equal(row.v.schema, "private-text/1");
    assert.match(row.v.text_id, RE.txt);
    assert.equal(row.v.learner_id, m.learner_id, "文字的 learner_id 等于清单的");
    assert.match(row.v.created_at, RE.ts);
    assert.ok(cps(row.v.text) >= 1 && cps(row.v.text) <= 500, "1～500 个字符");
  }
  const ids = texts.map((r) => r.v.text_id);
  assert.deepEqual(ids, [...ids].sort(), "按 text_id 排序");
  assert.equal(new Set(ids).size, ids.length, "不重复");
  // end 行
  const end = objs.at(-1);
  sameKeys(end, ["t", "lines", "sha256"]);
  assert.equal(end.t, "end");
  assert.equal(end.lines, 1 + Object.values(m.counts).reduce((a, b) => a + b, 0));
  assert.equal(end.lines, rows.length - 1);
  const endAt = plain.length - Buffer.byteLength(rows.at(-1) + "\n", "utf8");
  assert.equal(end.sha256, createHash("sha256").update(plain.subarray(0, endAt)).digest("hex"), "sha256 是 end 之前所有字节的");
  assert.match(end.sha256, RE.hex64);
});

test("验收 22（独立核对）：README 说「两条提问、两条署有模型名的回答、四段正文」，属实；每段正文都有一条事件指到它", () => {
  const { objs } = lines(bytes("expected-v2-doc.jsonl"));
  const m = objs[0];
  const events = objs.filter((o) => o.t === "inbox").map((o) => JSON.parse(o.raw));
  const asked = events.filter((e) => e.verb === "question.asked");
  const answered = events.filter((e) => e.verb === "question.answered");
  assert.equal(asked.length, 2, "两条提问");
  assert.equal(answered.length, 2, "两条回答");
  assert.equal(events.length, 4, "没有别的事件");
  for (const a of answered) {
    assert.equal(typeof a.payload.model, "string");
    assert.ok(cps(a.payload.model) >= 1 && cps(a.payload.model) <= 128, "署有模型名");
    assert.deepEqual(a.actor, { type: "system", id: "sys:navigator" });
  }
  for (const e of events) {
    assert.equal(e.schema, "event/2");
    assert.equal(e.learner_id, m.learner_id);
    assert.equal(e.device_id, m.device_id);
    assert.equal("attempt_id" in e, false, "提问不带 attempt_id");
  }
  for (const e of asked) assert.equal(("content" in e) && ("node_id" in e.payload), false, "content 和 payload.node_id 不同时出现");
  // 四段正文：恰好被这四条事件各指到一次
  const referenced = [...asked, ...answered].map((e) => e.payload.text_id).sort();
  const texts = objs.filter((o) => o.t === "text").map((o) => o.v.text_id);
  assert.equal(texts.length, 4, "四段正文");
  assert.deepEqual(referenced, texts, "每段正文恰好被一条事件指到，没有孤儿文字");
  // 每条回答都指向某条提问
  const askedIds = new Set(asked.map((e) => e.payload.question_id));
  assert.equal(askedIds.size, 2);
  for (const a of answered) assert.ok(askedIds.has(a.payload.question_id));
  assert.equal(new Set(answered.map((a) => a.payload.question_id)).size, 2, "两条回答答的是两个不同的问题");
  // 收据：每条事件一条
  const receipts = objs.filter((o) => o.t === "receipt").map((o) => o.v.event_id).sort();
  assert.deepEqual(receipts, events.map((e) => e.event_id).sort());
});

// ---------------------------------------------------------------- JS 读出来的和明文一致

for (const name of ["v2-none.curio", "v2-gzip.curio"]) {
  test(`验收 22：${name}：JS 读出的 texts 和 expected-v2-doc.jsonl 里的 text 行逐条一致`, async () => {
    const expected = lines(bytes("expected-v2-doc.jsonl")).objs.filter((o) => o.t === "text").map((o) => o.v);
    const r = await readBackup(bytes(name), KEY);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.backup.texts, expected);
    assert.equal(r.backup.texts.length, 4);
    assert.equal(r.backup.manifest.counts.text, 4);
    assert.deepEqual(Object.keys(r.backup.manifest.counts), ["inbox", "receipt", "import", "archive", "release", "text"]);
  });
}

for (const name of ["v1-none.curio", "v1-gzip.curio"]) {
  test(`验收 22：${name}（/1）：读出来没有文字，五个计数键`, async () => {
    const r = await readBackup(bytes(name), KEY);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.backup.texts, []);
    assert.deepEqual(Object.keys(r.backup.manifest.counts), ["inbox", "receipt", "import", "archive", "release"]);
  });
}

test("验收 22（读出的问答能用）：/2 样例恢复到干净设备以后，两个问题各有回答，文字对得上", async () => {
  const r = await readBackup(bytes("v2-none.curio"), KEY);
  const clean = createFakeBackupStore({ identity: { learner_id: "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XC", device_id: "dev_03J7Q2W5E8R7T4V6Y0XCA2BDFJ" }, nextSeq: 1 });
  const plan = planRestore(await clean.snapshot(), { header: r.header, backup: r.backup }, { batchId: "imp_00000000000000000000000007", now: "2026-11-29T09:00:00.000Z", inputKey: KEY });
  assert.equal(plan.ok, true);
  assert.deepEqual(await runRestore(clean, plan, { lockLost: () => false }), { ok: true });
  const snap = await clean.snapshot();
  const log = createLog();
  for (const raw of snap.inbox) log.ingest(raw);
  const qs = projectQuestions(log.events(), r.backup.manifest.learner_id).questions;
  assert.equal(qs.length, 2);
  const byId = new Map(snap.texts.map((t) => [t.text_id, t.text]));
  for (const q of qs) {
    assert.ok(byId.has(q.question_text_id));
    assert.ok(q.answer && byId.has(q.answer.text_id), "有回答，回答的文字在");
    assert.ok(q.answer.model);
  }
  assert.equal(snap.texts.length, 4);
});
