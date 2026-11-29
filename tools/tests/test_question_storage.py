"""6b-1 实现者的真实 IndexedDB 测试。独立验收测试见 app/test/questions-*.test.js 等文件。

安装走查用的 Playwright 和 Chromium 后可单独运行本文件。
"""
import copy
import importlib.util
import json
import sys
import threading
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
import backup_ref as ref


class ReferenceRestore(unittest.TestCase):
    def test_fixed_files(self):
        for version in (1, 2):
            for compression in ("none", "gzip"):
                with self.subTest(version=version, compression=compression):
                    directory = ROOT / "tests/fixtures/backup"
                    file = (directory / f"v{version}-{compression}.curio").read_bytes()
                    lines = (directory / ("expected-doc.jsonl" if version == 1 else "expected-v2-doc.jsonl")).read_bytes().splitlines()
                    rows = [json.loads(row) for row in lines]
                    result = ref.read_backup(file, "123456")
                    self.assertEqual(result["backup"]["texts"], [r["v"] for r in rows if r.get("t") == "text"])
    def test_merge_conflict_and_missing_body(self):
        result = ref.read_backup((ROOT / "tests/fixtures/backup/v2-none.curio").read_bytes(), "123456")
        src = result["backup"]
        options = dict(batch_id="imp_" + "0" * 26, now=src["manifest"]["created_at"], input_key="123456")
        dest = dict(identity=dict(learner_id="lrn_" + "0" * 26, device_id="dev_" + "0" * 26),
                    inbox=[], receipts=[], archive=[], imports=[], releases=[], texts=[], nextSeq=1, restoring=None)
        plan = ref.plan_restore(dest, result, **options)
        after = ref.apply_plan(dest, plan)
        self.assertEqual(after["texts"], src["texts"])
        self.assertEqual(ref.plan_restore(after, result, **options)["items"], [])
        after["texts"] = after["texts"][1:]
        self.assertEqual(ref.plan_restore(after, result, **options)["items"], [{"text": src["texts"][0]}])
        conflict = copy.deepcopy(src["texts"][0])
        conflict["text"] += "不同"
        after["texts"].append(conflict)
        self.assertEqual(ref.plan_restore(after, result, **options), {"ok": False, "reason": "text_conflict"})


class Files(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


@unittest.skipUnless(importlib.util.find_spec("playwright"), "浏览器验收需要 Playwright")
class QuestionStorage(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from playwright.sync_api import sync_playwright

        server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Files, directory=ROOT))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(server.shutdown)
        cls.origin = f"http://127.0.0.1:{server.server_port}"
        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        cls.browser = pw.chromium.launch()
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.context = self.browser.new_context()
        self.addCleanup(self.context.close)
        self.writer = self.page()

    def page(self):
        p = self.context.new_page()
        p.goto(self.origin)
        return p

    def run_js(self, page, name, *args):
        page.evaluate("""async ([name, args]) => {
            const tests = await import('/app/test/question-storage.browser.js');
            return tests[name](...args);
        }""", [name, args])

    def test_populated_upgrade(self):
        for version in (0, 1, 2):
            with self.subTest(version=version):
                self.run_js(self.writer, "upgradePopulated", version)

    def test_atomic_question_writes_and_history(self):
        self.run_js(self.writer, "localQuestions")

    def test_restore_old_and_new_files(self):
        self.run_js(self.writer, "restoreFixtures")

    def test_committed_deletions_survive_an_interruption(self):
        reader = self.page()
        for first in (True, False):
            for resume in (True, False):
                with self.subTest(deletion_in_first_batch=first, resume=resume):
                    name = f"interrupt-{first}-{resume}"
                    self.run_js(self.writer, "interrupt", name, first)
                    self.run_js(reader, "checkReadonlyExport", name, first, True)
                    self.writer.reload()
                    self.run_js(self.writer, "finish", name, first, resume)
                    self.run_js(reader, "checkReadonlyExport", name, first or resume, False)


if __name__ == "__main__":
    unittest.main()
