"""tools/unittest_guard.py 的正反测试。样例测试写到临时目录里，用真的 unittest 跑。"""
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
GUARD = ROOT / "tools/unittest_guard.py"

ARGS = ["--must-run", "test_store", "--must-pass", "test_store.Browser"]

BROWSER_OK = '''
import unittest
class Browser(unittest.TestCase):
    def test_a(self):
        """带说明：-v 输出会把用例名和结果分成两行"""
    def test_b(self): pass
'''
BROWSER_SKIPPED_WITH_DOC = '''
import unittest
@unittest.skipUnless(False, "没装")
class Browser(unittest.TestCase):
    def test_a(self):
        """带说明的跳过"""
class Other(unittest.TestCase):
    def test_c(self): pass
'''
MODULE_SKIPPED = '''
import unittest
raise unittest.SkipTest("整个模块跳过")
'''
OTHER_MODULE_SKIP = '''
import unittest
class Elsewhere(unittest.TestCase):
    @unittest.skip("和必须跑的模块无关")
    def test_x(self): pass
'''
SUBTEST_SKIPPED = '''
import unittest
class Browser(unittest.TestCase):
    def test_a(self): pass
    def test_b(self):
        with self.subTest(step=1):
            self.skipTest("子测试跳过")
'''
FAILING = '''
import unittest
class Browser(unittest.TestCase):
    def test_a(self): self.fail("坏了")
'''


def run(files, args=ARGS):
    with tempfile.TemporaryDirectory() as d:
        for name, src in files.items():
            Path(d, name).write_text(textwrap.dedent(src), encoding="utf-8")
        p = subprocess.run([sys.executable, "-I", str(GUARD), "--start", d, *args], capture_output=True, text=True)
        return p.returncode, p.stderr


class Guard(unittest.TestCase):
    def test_all_ran_with_docstrings_passes(self):
        self.assertEqual(run({"test_store.py": BROWSER_OK})[0], 0)

    def test_unrelated_skip_is_fine(self):
        self.assertEqual(run({"test_store.py": BROWSER_OK, "test_other.py": OTHER_MODULE_SKIP})[0], 0)

    def test_skip_with_docstring_is_caught(self):
        code, err = run({"test_store.py": BROWSER_SKIPPED_WITH_DOC})
        self.assertEqual(code, 2)
        self.assertIn("test_store.Browser.test_a 被跳过了", err)
        self.assertIn("没看到 test_store.Browser 有通过的用例", err)

    def test_module_level_skip_is_caught(self):
        code, err = run({"test_store.py": MODULE_SKIPPED})
        self.assertEqual(code, 2)
        self.assertIn("被跳过了（整个模块跳过）", err)

    def test_missing_file_does_not_require_pass(self):
        self.assertEqual(run({"test_other.py": OTHER_MODULE_SKIP})[0], 0)

    def test_skipped_subtest_is_caught(self):
        code, err = run({"test_store.py": SUBTEST_SKIPPED})
        self.assertEqual(code, 2)
        self.assertIn("被跳过了（子测试跳过）", err)

    def test_test_failure_wins(self):
        self.assertEqual(run({"test_store.py": FAILING})[0], 1)


if __name__ == "__main__":
    unittest.main()
