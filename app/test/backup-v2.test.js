// 6b-1（#86，docs/specs/questions.md 第 8 节）：backup-manifest/2 的读。
// 验收测试的作者写，实现者不改（受保护路径）。明文文档在这里手工拼，不用被测的写入代码；期望值手写。
// 接口约定：readBackup(file, keyInput) 成功时 result.backup.texts 是 private-text/1 对象的数组，按 text_id 排序；
//          读 backup-manifest/1 时 result.backup.texts 是 []。
// 跑法：node --test app/test/backup-v2.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { encodeBackup, readBackup, decodeBackup } from "../backup.js";

const LRN = "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XC";
const OTHER = "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XD";
const DEV = "dev_03J7Q2W5E8R7T4V6Y0XCA2BDFH";
const CREATED = "2026-11-29T10:00:00.000Z";
const pad = (n) => String(n).padStart(26, "0");
const txt = (n) => `txt_${pad(n)}`;
const T1 = { schema: "private-text/1", text_id: txt(1), learner_id: LRN, created_at: "2026-11-29T09:00:00.000Z", text: "为什么我们有 23 对染色体？" };
const T2 = { schema: "private-text/1", text_id: txt(2), learner_id: LRN, created_at: "2026-11-29T09:00:05.000Z", text: "染色体是一条一条的线，里面装着说明书。😀" };
const INBOX_RAW = '{"schema":"event/2","note":"占位的收件原文"}';
const RECEIPT = { event_id: `evt_${pad(1)}`, recorded_at: "2026-11-29T09:00:01.000Z", source: "local" };

const lineOf = (o) => JSON.stringify(o) + "\n";
/** 手工拼明文文档：清单行、各部分、end 行（sha256 是前面所有字节的）。 */
function doc({ schema, counts, texts = [], learner = LRN, inbox = [INBOX_RAW], receipts = [RECEIPT], rows }) {
  const manifest = { schema, created_at: CREATED, learner_id: learner, device_id: DEV, app_commit: "abc1234", counts };
  const body = [lineOf(manifest),
    ...inbox.map((raw) => lineOf({ t: "inbox", raw })),
    ...receipts.map((v) => lineOf({ t: "receipt", v })),
    ...(rows ?? texts.map((v) => lineOf({ t: "text", v })))].join("");
  const sha = createHash("sha256").update(body, "utf8").digest("hex");
  const lines = body.split("\n").length - 1;
  return new TextEncoder().encode(body + lineOf({ t: "end", lines, sha256: sha }));
}
const C1 = { inbox: 1, receipt: 1, import: 0, archive: 0, release: 0 };
const C2 = (text) => ({ ...C1, text });

async function file(docBytes, compression = "none") {
  return encodeBackup(docBytes, {
    digits: "123456", iterations: 100000, chunkSize: 4096, createdAt: CREATED,
    salt: new Uint8Array(16).fill(7), noncePrefix: new Uint8Array(7).fill(9), compression,
  });
}
const read = async (d, compression) => readBackup(await file(d, compression), "123456");

test("编码出来的文件，decodeBackup 能原样解回明文（测试自己的脚手架没问题）", async () => {
  const d = doc({ schema: "backup-manifest/1", counts: C1 });
  const r = await decodeBackup(await file(d), "123456");
  assert.equal(r.ok, true);
  assert.deepEqual(Array.from(r.doc), Array.from(d));
});

for (const compression of ["none", "gzip"]) {
  test(`backup-manifest/2（${compression}）：读得出，texts 是两段文字，按 text_id 排序、原样`, async () => {
    const r = await read(doc({ schema: "backup-manifest/2", counts: C2(2), texts: [T1, T2] }), compression);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.backup.texts, [T1, T2]);
    assert.equal(r.backup.manifest.schema, "backup-manifest/2");
    assert.deepEqual(r.backup.manifest.counts, C2(2));
    assert.deepEqual(r.backup.inbox, [INBOX_RAW]);
    assert.deepEqual(r.backup.receipt, [RECEIPT]);
  });
}

test("backup-manifest/2：text 部分可以是空的（counts.text 为 0）", async () => {
  const r = await read(doc({ schema: "backup-manifest/2", counts: C2(0) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.backup.texts, []);
});

test("backup-manifest/1：照旧读得出，没有文字", async () => {
  const r = await read(doc({ schema: "backup-manifest/1", counts: C1 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.backup.texts, []);
  assert.deepEqual(r.backup.inbox, [INBOX_RAW]);
  assert.deepEqual(r.backup.receipt, [RECEIPT]);
  assert.equal(r.backup.manifest.schema, "backup-manifest/1");
});

test("/2 里文字的 learner_id 和清单不同：整个文件按「坏了」", async () => {
  const bad = { ...T2, learner_id: OTHER };
  const r = await read(doc({ schema: "backup-manifest/2", counts: C2(2), texts: [T1, bad] }));
  assert.deepEqual(r, { ok: false, error: "corrupt" });
});

test("/2 里 text_id 重复：整个文件按「坏了」", async () => {
  const r = await read(doc({ schema: "backup-manifest/2", counts: C2(2), texts: [T1, { ...T1 }] }));
  assert.deepEqual(r, { ok: false, error: "corrupt" });
});

test("/2 里文字没按 text_id 排好：坏了", async () => {
  const r = await read(doc({ schema: "backup-manifest/2", counts: C2(2), texts: [T2, T1] }));
  assert.deepEqual(r, { ok: false, error: "corrupt" });
});

test("/2 的 counts 键不对：少 text、多一个别的键、/1 却带 text，都是「坏了」", async () => {
  const a = await read(doc({ schema: "backup-manifest/2", counts: C1, texts: [] }));
  assert.deepEqual(a, { ok: false, error: "corrupt" });
  const b = await read(doc({ schema: "backup-manifest/2", counts: { ...C2(0), extra: 0 } }));
  assert.deepEqual(b, { ok: false, error: "corrupt" });
  const c = await read(doc({ schema: "backup-manifest/1", counts: C2(0) }));
  assert.deepEqual(c, { ok: false, error: "corrupt" });
});

test("/2 的 counts.text 和实际的行数对不上：坏了", async () => {
  const r = await read(doc({ schema: "backup-manifest/2", counts: C2(1), texts: [T1, T2] }));
  assert.deepEqual(r, { ok: false, error: "corrupt" });
});

test("/2 里的文字不符合 private-text/1（多一个字段、text 为空、超过 500 个字符、schema 不对）：坏了", async () => {
  for (const bad of [
    { ...T1, extra: 1 },
    { ...T1, text: "" },
    { ...T1, text: "字".repeat(501) },
    { ...T1, schema: "private-text/2" },
    { ...T1, text_id: "txt_123" },
  ]) {
    const r = await read(doc({ schema: "backup-manifest/2", counts: C2(1), texts: [bad] }));
    assert.deepEqual(r, { ok: false, error: "corrupt" }, JSON.stringify(bad).slice(0, 60));
  }
  // 反例：恰好 500 个字符是合格的
  const ok = await read(doc({ schema: "backup-manifest/2", counts: C2(1), texts: [{ ...T1, text: "字".repeat(500) }] }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test("/2 里 text 行排在 receipt 之前（部分的顺序不对）：坏了", async () => {
  // 部分的顺序是 inbox、receipt、import、archive、release、text；这里把 text 提到 receipt 前面
  const manifest = { schema: "backup-manifest/2", created_at: CREATED, learner_id: LRN, device_id: DEV, app_commit: "abc1234", counts: C2(1) };
  const body = lineOf(manifest) + lineOf({ t: "inbox", raw: INBOX_RAW }) + lineOf({ t: "text", v: T1 }) + lineOf({ t: "receipt", v: RECEIPT });
  const sha = createHash("sha256").update(body, "utf8").digest("hex");
  const bytes = new TextEncoder().encode(body + lineOf({ t: "end", lines: 5, sha256: sha }));
  assert.deepEqual(await read(bytes), { ok: false, error: "corrupt" });
});

test("/1 里出现 text 行：坏了", async () => {
  const r = await read(doc({ schema: "backup-manifest/1", counts: C1, texts: [T1] }));
  assert.deepEqual(r, { ok: false, error: "corrupt" });
});
