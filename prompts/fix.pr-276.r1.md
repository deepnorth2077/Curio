# PR #276 修改（第 2 轮）· 主线 6b-1 存储和备份

给：OpenAI Codex（PR #276 的实现者）
审核结论：打回，问题不多。实现照规格做对了，验收测试全绿，期望值没动。你的真浏览器测试覆盖面很好，这一轮 CI 会真跑它。审核全文见 `docs/reviews/pr-276.md`。

## 先做：把更新过的测试分支合进来

`arch/ask-6b1-tests` 已经由测试那一边更新：

- 32 条变红的旧测试和 `app/vectors/backup-*.json` 改到了 `/2`、存储第 3 版；
- 新加 56 条独立验收测试，在 `app/test/questions-*.test.js` 和 `question-kit.js` 里；`fake-backup-store.js` 加了文字支持；
- CI 的「检查」装上了 Playwright，`test_question_storage` 有一条被跳过就失败；
- 地盘检查把 6b-1 的验收测试列为受保护文件。

把它合进 `arch/ask-6b1`（`git merge origin/arch/ask-6b1-tests`）。在我这边合过、跑过：除了 `main` 上本来就有的无关失败，全部通过。

## 要你改的

1. **`askQuestion` 收到 `node_id: null` 时当作没有**，payload 里不写这个键。现在它会留下 `"node_id": null`，日志判不合格，提交器会把这条原文放进收件表的隔离区。投影里「不在任何星」就是用 `null` 表示的，6b-2 很可能这样传。加一条测试：传 `null` 提问，事件合格、进日志、收件表里没有隔离的原文。
2. `tools/tests/test_question_storage.py` 开头的说明改成「实现者测试」，不要叫「验收」。

## 不要做

- 不改受保护的文件：验收测试、`question-kit.js`、`fake-backup-store.js`、`app/vectors/`、`tests/fixtures/`、规格、`.github/workflows/`、旧的 `backup.test.js`、`store-upgrade.test.js`、`test_backup_ref.py`。觉得哪里不对，写在 PR 的「疑问」里。
- 不加界面（6b-2 的事）。

## 交回来

推到同一个分支 `arch/ask-6b1`，提交末尾 `Implemented-By: OpenAI Codex`、`Refs: #86`。PR 里写：
- 每条修改对应上面第几条；
- 本地 `node --test kernel/test/*.test.js engine/test/*.test.js app/test/*.test.js`、`python -m unittest discover -s tools/tests -v`（装好 Playwright）的结果；
- CI「检查」的结果，特别是「真浏览器的存储测试不能被跳过」那一步；
- 有疑问写在「疑问」一节。
