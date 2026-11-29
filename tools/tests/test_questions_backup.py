"""6b-1（#86，docs/specs/questions.md 第 2、8 节）：提问动词的三处校验之一（schema 和 backup_ref），以及 backup-manifest/2 的读。

验收测试的作者写，实现者不改（受保护路径）。样例在 kernel/test/question-verbs.fixtures.json，手写，
JS 那边（kernel/test/question-verbs.test.js）读同一份。明文文档在这里手工拼，不用被测的写入代码；期望值手写。

接口约定：
  - backup_ref.read_manifest_doc(doc, header) 成功时结果里有 "texts"：private-text/1 字典的列表，按 text_id 排序；
    读 backup-manifest/1 时 "texts" 是空列表。
  - backup_ref.Log().check(raw) 对合格事件给 ("accepted", None)，对不合格的给 ("quarantined", "invalid")。
  - python tools/backup_ref.py decode <文件> <密钥> 对 /2 备份退出码 0。

运行：python -m unittest tools/tests/test_questions_backup.py
"""
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from jsonschema import Draft202012Validator

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tools"))
import backup_ref as B  # noqa: E402

CASES = json.loads((REPO / "kernel/test/question-verbs.fixtures.json").read_text(encoding="utf-8"))["cases"]
SCHEMA = json.loads((REPO / "schemas/event.schema.json").read_text(encoding="utf-8"))
VALIDATOR = Draft202012Validator(SCHEMA)

LRN = "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XC"
OTHER = "lrn_01H8ZK6P3M9Q2W5E8R7T4VY0XD"
DEV = "dev_03J7Q2W5E8R7T4V6Y0XCA2BDFH"
CREATED = "2026-11-29T10:00:00.000Z"
KEY = "123456"


def pad(n):
    return str(n).rjust(26, "0")


def txt(n):
    return f"txt_{pad(n)}"


T1 = {"schema": "private-text/1", "text_id": txt(1), "learner_id": LRN, "created_at": "2026-11-29T09:00:00.000Z",
      "text": "为什么我们有 23 对染色体？"}
T2 = {"schema": "private-text/1", "text_id": txt(2), "learner_id": LRN, "created_at": "2026-11-29T09:00:05.000Z",
      "text": "染色体是一条一条的线，里面装着说明书。😀"}
INBOX_RAW = '{"schema":"event/2","note":"占位的收件原文"}'
RECEIPT = {"event_id": f"evt_{pad(1)}", "recorded_at": "2026-11-29T09:00:01.000Z", "source": "local"}
C1 = {"inbox": 1, "receipt": 1, "import": 0, "archive": 0, "release": 0}


def c2(n):
    return {**C1, "text": n}


def line(o):
    return json.dumps(o, ensure_ascii=False, separators=(",", ":")) + "\n"


def make_doc(schema, counts, texts=(), learner=LRN, rows=None):
    manifest = {"schema": schema, "created_at": CREATED, "learner_id": learner, "device_id": DEV,
                "app_commit": "abc1234", "counts": counts}
    body = line(manifest) + line({"t": "inbox", "raw": INBOX_RAW}) + line({"t": "receipt", "v": RECEIPT})
    body += "".join(rows) if rows is not None else "".join(line({"t": "text", "v": v}) for v in texts)
    sha = hashlib.sha256(body.encode("utf-8")).hexdigest()
    n = body.count("\n")
    return (body + line({"t": "end", "lines": n, "sha256": sha})).encode("utf-8")


HEADER = {"created_at": CREATED}


def read(doc):
    return B.read_manifest_doc(doc, HEADER)


class VerbFixtures(unittest.TestCase):
    def test_fixture_file_covers_all_four_verbs(self):
        for verb in ("question.asked", "question.answered", "question.erased", "text.erased"):
            self.assertTrue(any(c["event"]["verb"] == verb and c["ok"] for c in CASES), verb)
            self.assertTrue(any(c["event"]["verb"] == verb and not c["ok"] for c in CASES), verb)

    def test_json_schema(self):
        for c in CASES:
            with self.subTest(c["name"]):
                self.assertEqual(VALIDATOR.is_valid(c["event"]), c["ok"],
                                 [e.message for e in VALIDATOR.iter_errors(c["event"])][:3])

    def test_backup_ref_event_check(self):
        for c in CASES:
            with self.subTest(c["name"]):
                got = B.Log().check(json.dumps(c["event"], ensure_ascii=False))
                self.assertEqual(got, ("accepted", None) if c["ok"] else ("quarantined", "invalid"))


class ReadManifestV2(unittest.TestCase):
    def test_scaffold_v1_doc_is_ok_today(self):
        # 测试自己的脚手架：手拼的 /1 文档能被现有的读法读通
        r = read(make_doc("backup-manifest/1", C1))
        self.assertTrue(r["ok"], r)

    def test_v2_with_texts_ok(self):
        r = read(make_doc("backup-manifest/2", c2(2), [T1, T2]))
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["texts"], [T1, T2])
        self.assertEqual(r["manifest"]["schema"], "backup-manifest/2")
        self.assertEqual(r["manifest"]["counts"], c2(2))
        self.assertEqual(r["inbox"], [INBOX_RAW])
        self.assertEqual(r["receipt"], [RECEIPT])

    def test_v2_with_no_texts_ok(self):
        r = read(make_doc("backup-manifest/2", c2(0)))
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["texts"], [])

    def test_v1_still_ok_with_zero_texts(self):
        r = read(make_doc("backup-manifest/1", C1))
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["texts"], [])
        self.assertEqual(r["inbox"], [INBOX_RAW])

    def test_text_learner_differs_from_manifest(self):
        r = read(make_doc("backup-manifest/2", c2(2), [T1, {**T2, "learner_id": OTHER}]))
        self.assertEqual(r, {"ok": False, "error": "corrupt"})

    def test_duplicate_text_id(self):
        r = read(make_doc("backup-manifest/2", c2(2), [T1, dict(T1)]))
        self.assertEqual(r, {"ok": False, "error": "corrupt"})

    def test_texts_not_sorted(self):
        r = read(make_doc("backup-manifest/2", c2(2), [T2, T1]))
        self.assertEqual(r, {"ok": False, "error": "corrupt"})

    def test_counts_wrong_key_set(self):
        for name, schema, counts in (
            ("v2 缺 text", "backup-manifest/2", C1),
            ("v2 多一个键", "backup-manifest/2", {**c2(0), "extra": 0}),
            ("v1 却带 text", "backup-manifest/1", c2(0)),
        ):
            with self.subTest(name):
                self.assertEqual(read(make_doc(schema, counts)), {"ok": False, "error": "corrupt"})

    def test_counts_text_mismatch(self):
        r = read(make_doc("backup-manifest/2", c2(1), [T1, T2]))
        self.assertEqual(r, {"ok": False, "error": "corrupt"})

    def test_text_not_private_text_1(self):
        for bad in ({**T1, "extra": 1}, {**T1, "text": ""}, {**T1, "text": "字" * 501},
                    {**T1, "schema": "private-text/2"}, {**T1, "text_id": "txt_123"}):
            with self.subTest(json.dumps(bad, ensure_ascii=False)[:50]):
                self.assertEqual(read(make_doc("backup-manifest/2", c2(1), [bad])), {"ok": False, "error": "corrupt"})
        ok = read(make_doc("backup-manifest/2", c2(1), [{**T1, "text": "字" * 500}]))
        self.assertTrue(ok["ok"], ok)

    def test_text_row_out_of_order(self):
        rows = [line({"t": "text", "v": T1})]
        manifest = {"schema": "backup-manifest/2", "created_at": CREATED, "learner_id": LRN, "device_id": DEV,
                    "app_commit": "abc1234", "counts": c2(1)}
        # text 行排到 receipt 前面
        body = line(manifest) + line({"t": "inbox", "raw": INBOX_RAW}) + rows[0] + line({"t": "receipt", "v": RECEIPT})
        doc = (body + line({"t": "end", "lines": 4, "sha256": hashlib.sha256(body.encode()).hexdigest()})).encode()
        self.assertEqual(read(doc), {"ok": False, "error": "corrupt"})

    def test_v1_with_text_row(self):
        r = read(make_doc("backup-manifest/1", C1, [T1]))
        self.assertEqual(r, {"ok": False, "error": "corrupt"})


class DecodeCli(unittest.TestCase):
    def encode(self, doc, compression):
        return B.encode_backup(doc, digits=KEY, created_at=CREATED, salt=bytes([7]) * 16, nonce_prefix=bytes([9]) * 7,
                               iterations=100000, chunk_size=4096, compression=compression)

    def run_decode(self, file_bytes):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "x.curio"
            p.write_bytes(file_bytes)
            return subprocess.run([sys.executable, "-I", str(REPO / "tools/backup_ref.py"), "decode", str(p), KEY],
                                  capture_output=True)

    def test_decode_v2_exit_code_zero(self):
        for compression in ("none", "gzip"):
            with self.subTest(compression):
                doc = make_doc("backup-manifest/2", c2(2), [T1, T2])
                r = self.run_decode(self.encode(doc, compression))
                self.assertEqual(r.returncode, 0, r.stderr.decode("utf-8", "replace"))
                self.assertEqual(r.stdout, doc)

    def test_decode_v1_still_exit_code_zero(self):
        doc = make_doc("backup-manifest/1", C1)
        r = self.run_decode(self.encode(doc, "none"))
        self.assertEqual(r.returncode, 0, r.stderr.decode("utf-8", "replace"))

    def test_decode_v2_with_foreign_learner_text_is_not_ok(self):
        doc = make_doc("backup-manifest/2", c2(1), [{**T1, "learner_id": OTHER}])
        r = self.run_decode(self.encode(doc, "none"))
        self.assertNotEqual(r.returncode, 0)


if __name__ == "__main__":
    unittest.main()
