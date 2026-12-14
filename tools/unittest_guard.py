"""跑 tools/tests 的全部测试，并核对几组测试在 CI 里真的跑了（#86，PR #276 审核）。

用法（CI 的「检查脚本自测」）：

    python tools/unittest_guard.py --must-run test_question_storage --must-run test_walks \
        --must-pass test_question_storage.QuestionStorage

- --must-run 模块：这个模块里有任何一条被跳过（包括整个模块 SkipTest），就失败。
- --must-pass 模块.类：这个文件存在时，这个类至少要有一条通过。

直接读 unittest 的结果对象，不解析输出文字：用例带 docstring 时 -v 的输出会分成两行，按行 grep 会漏。
退出码：测试本身失败或出错 1；有「必须跑」的被跳过、或「必须通过」的没有通过 2；全部正常 0。
"""
import argparse
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class RecordingResult(unittest.TextTestResult):
    """TextTestResult 不记通过的用例，这里补上。"""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.passed = []

    def addSuccess(self, test):
        super().addSuccess(test)
        self.passed.append(test)


def where(test):
    """(模块, 类)。子测试（subTest）按它的父用例算（#278 审查第 9 条）；
    整个模块被 SkipTest 时，unittest 造一个 unittest.loader.ModuleSkipped，方法名就是模块名。"""
    test = getattr(test, "test_case", test)
    cls = type(test)
    if cls.__module__ == "unittest.loader" and cls.__name__ == "ModuleSkipped":
        return test._testMethodName, None
    return cls.__module__, cls.__name__


def problems(result, must_run, must_pass, exists=lambda module: True):
    out = []
    for test, reason in result.skipped:
        module, _ = where(test)
        if module in must_run:
            out.append(f"{test.id()} 被跳过了（{reason}）：CI 里必须真跑")
    passed = {where(t) for t in result.passed}
    for target in must_pass:
        module, cls = target.split(".", 1)
        if exists(module) and (module, cls) not in passed:
            out.append(f"没看到 {target} 有通过的用例")
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", default=str(ROOT / "tools/tests"))
    ap.add_argument("--must-run", action="append", default=[])
    ap.add_argument("--must-pass", action="append", default=[])
    a = ap.parse_args(argv)
    sys.path.insert(0, a.start)
    suite = unittest.defaultTestLoader.discover(a.start)
    result = unittest.TextTestRunner(verbosity=2, resultclass=RecordingResult).run(suite)
    bad = problems(result, set(a.must_run), a.must_pass, exists=lambda m: (Path(a.start) / f"{m}.py").exists())
    for line in bad:
        print("unittest_guard:", line, file=sys.stderr)
    if not result.wasSuccessful():
        return 1
    return 2 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
