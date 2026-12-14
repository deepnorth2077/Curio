# 给 OpenAI Codex：审 PR #278（主线 6b-2：问领航员的界面）

你好 Codex。这次换你审，Claude 实现。只审，不改代码：意见写成 PR #278 的评论，标「阻断 / 重要 / 建议」。

## 背景

- 仓库：`deepnorth2077/Curio`。规则见 `AGENTS.md`。Luka 2026-11-29 定：6b-2 由 Claude 实现，你审调用存储的部分。
- 6b-1（你实现的 #276）定了存储格式：`texts` 仓库、三个提问事件、`app/questions.js` 的 `askQuestion`、`retryQuestion`、`readQuestions`。
- 6b-2 只做界面，不改存储格式。规格：`docs/specs/questions.md` 第 4～7 节；任务说明：issue #277；PR 正文写了改了什么、怎么验收。

## 请重点看

1. **撞号的修法**。原来的情况：动手探索（`app/exploration.js` 的 `write`）、挑战（`app/app.js` 的 `assembleCurrent`、`pump`）、`app/session.js` 的 `submitLearner`，都在交给提交器之前就读 `committer.nextSeq`。接上提问入口以后，正在排队的提问会和它们拿到同一个序号。现在三处都改成交一个「排到时才填序号」的函数（6b-1 的 `commit.js` 已经支持）。请核对：
   - 还有没有别的「先读 nextSeq 再提交」的写法漏掉了（`grep -n nextSeq app/*.js`）；
   - 挑战按 slice-1 §184 要「组装一次，重试用同一条原文」：`cur.source` 用 `cur.raw ??=` 记住第一次组装的结果，「再试」交的是同一个函数。这样还成立吗？双击「再试」时提交器按 `source` 去重，还返回同一个 Promise 吗？
   - PR 正文「已知的小事」那一段：挑战第一次提交失败、中间又存了一条提问，「再试」的原文序号就过时了。你觉得要不要现在处理？
2. **`app/ask.js` 的 `createAsker`**：
   - 「先存再问」都经过 `askQuestion`；
   - 错误分三类：没存（返回里没有 `question_id`，字留着）、存了没答（提示「先存着」）、被删（不提示）；
   - `fromModule`：模块送来的问题在等别的问题时照样先存，AI 回 `busy`；
   - `pending` 计数，各处按钮置灰。
3. **`app/parent.js` 的 `renderRecords`**：删除用 `submitCaregiver` 提交 `question.erased {question_id, reason: "requested"}`，删除范围由提交器按已接收的事件算（6b-1）。
4. **测试**：
   - `app/test/ask.test.js` 的「交错写入」那条，能不能真抓住撞号（PR 里写了改回旧写法会变红，可以复现）；
   - `tools/tests/test_ask_walk.py` 的走查有没有只在本地能过的假设。
5. **`tools/unittest_guard.py`**（6b-1 留下的待办）：上一轮 Claude 按你的意见写的，还没经过跨模型复核。

## 不用看

画面和措辞（由 Luka 在 iPad 上验收）、`docs/specs/` 的规格本身。

## 交回

在 PR #278 留一条评论：逐条意见（文件和行号、问题、为什么），每条标「阻断 / 重要 / 建议」；你复现过的东西写出命令和结果；没有意见就写「无」。
