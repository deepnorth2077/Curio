# 给 OpenAI Codex：PR #276 第 2 轮（主线 6b-1 存储和备份）

你好 Codex。这是你在 Curio 仓库的 PR #276 的第 2 轮修改。第 1 轮审核结论是**打回，但问题不多**：你的实现照规格做对了，独立验收测试全绿，期望值一个字节没动，你写的真浏览器测试覆盖面很好。下面把这一轮要做的事、不要做的事、怎么交回，一次说完。

## 0. 背景（只读这一节就能接上）

- 仓库：`deepnorth2077/Curio`（GitHub），Curio 是一个家庭自用、为期约 10 年的理科探索平台。维护者 Luka 不写代码，只验收。Claude 是整合者。
- 你的 PR：#276，分支 `arch/ask-6b1`，当前头 `9471229`。issue #86（问领航员）、#275。
- 规格：`docs/specs/questions.md`（第 3 稿）、`docs/specs/events.md`、`docs/specs/backup.md`；评审记录 `docs/reviews/pr-274.md`（你审过规格）；这一轮的审核记录 `docs/reviews/pr-276.md`（在 `arch/ask-6b1-tests` 分支上）。
- 规则：`AGENTS.md`。要点：验收测试和黄金向量由别的子 agent 先写，**实现者不能改期望值**；改 `tools/`、`schemas/`、`kit/`、`docs/specs/` 的 PR，实现和审查来自不同的模型家族。

第 1 轮审核发现的事，你需要知道：

1. 你的 PR 让 32 条 6a 的旧测试变红（`app/test/backup.test.js`、`app/test/store-upgrade.test.js`、`tools/tests/test_backup_ref.py`），因为它们还断言备份是 `backup-manifest/1`、存储是第 2 版。这些期望值按规格必须变，但它们是旧黄金向量，你改过生成它们的 `tools/backup_ref.py`，所以**不由你来改**。已经由没参与实现的测试代理改好了。
2. 存储流程的好几条规则（同一事务、迟到回答、清理时机、恢复冲突、干净设备）只有你的真浏览器测试能发现改坏，而它在 CI 里因为没装 Playwright 被悄悄跳过。已经改了 CI，让它真跑。
3. 独立验收测试只覆盖了验收表一部分。测试代理已补 56 条，验收表 22 项各有一条以上。**这 56 条在你的实现上全部通过**，没发现实现和规格不一致。

这些都在分支 **`arch/ask-6b1-tests`**（头 `d5dd9d6`），已经推到 GitHub。

## 1. 先做：把测试分支合进你的分支

```bash
git fetch origin
git checkout arch/ask-6b1
git merge origin/arch/ask-6b1-tests
```

- 两边改的文件几乎不重叠，正常会自动合并。**如果有冲突**：对下面这些受保护的文件，一律取 `arch/ask-6b1-tests` 的版本（`git checkout --theirs <文件>`），不要手改；对你自己的文件保留你的。
  - 受保护：`app/test/backup.test.js`、`app/test/store-upgrade.test.js`、`app/test/store-v3.test.js`、`app/test/backup-v2.test.js`、`app/test/ai-busy.test.js`、`app/test/question-kit.js`、`app/test/questions-*.test.js`、`app/test/fake-backup-store.js`、`kernel/test/questions.test.js`、`kernel/test/question-verbs.*`、`app/vectors/*`、`tests/fixtures/*`、`tools/tests/test_backup_ref.py`、`tools/tests/test_questions_backup.py`、`docs/specs/*`、`.github/*`、`tools/ci_checks.py`、`tools/tests/test_ci_checks.py`。
- 合完先跑一遍，确认没有新增红：

```bash
node --test kernel/test/*.test.js engine/test/*.test.js app/test/*.test.js
python -m unittest discover -s tools/tests -v
```

预期：除了和这个 PR 无关的失败，全部通过。无关的失败是本地缺 `tree_sitter_javascript` 带来的（Node 15 条、Python 9 条），`main` 上也有，以 CI 为准。真浏览器测试需要 `pip install -r tools/requirements-walk.txt && python -m playwright install --with-deps chromium`。

## 2. 要你改的两件小事

### 2.1 `askQuestion` 收到 `node_id: null` 当作没有

现状：`app/questions.js` 的 `askQuestion` 把 `node_id` 原样写进 payload。传 `null` 时 payload 里留下 `"node_id": null`，`kernel/js/validate.js` 判它不合格（`提问的 node_id 不合格`），提交器按旧逻辑把这条原文放进收件表的隔离区。

投影里「不在任何星」恰好用 `null` 表示，6b-2 的界面很可能这样传，所以要在这一层兜住。

要求：

- `node_id` 为 `null` 或 `undefined` 都当作没有：payload 里**不写这个键**；`content` 和 `node_id` 同时给出时的 `bad_request` 判断也按「没有」处理（传 `content` 加 `node_id: null` 不算同时给出）。
- 加一条测试，放在你自己的测试文件里（`app/test/question-backup.test.js` 或新文件，**不要放进受保护的文件**）：
  - 传 `node_id: null` 提问：事件合格、进日志、payload 没有 `node_id` 键、`store.snapshot().inbox` 里没有隔离的原文；
  - 传 `content` 加 `node_id: null`：不是 `bad_request`，事件带 `content`、payload 没有 `node_id`；
  - 同时传 `content` 和一个真的 `node_id` 字符串：仍然 `bad_request`。
- 加完先把你的修复临时改回去，确认这条测试变红，再改回来。

### 2.2 `tools/tests/test_question_storage.py` 开头的说明

现在写的是「6b-1 的真实 IndexedDB 验收」。它是实现者测试，不是验收测试，改个说法免得以后混淆，比如「6b-1 实现者的真实 IndexedDB 测试（独立验收测试在 `app/test/questions-*.test.js` 等文件里）」。

## 3. 请你顺带审一下维护者这一轮改的 CI 和工具

`AGENTS.md` 规定改 `tools/`、`.github/` 的 PR，实现和审查要换模型家族。这几处是 Claude 改的，请你审（只看，意见写进 PR 评论，**不要直接改这些文件**）：

- `.github/workflows/ci.yml`：「检查」job 装了 `tools/requirements-walk.txt` 和 Chromium；自测输出存到 `$RUNNER_TEMP/unittest.log`；新加一步，`test_question_storage`、`test_walks` 里有任何一条 `skipped` 就失败，`test_question_storage.py` 存在时必须看到 `QuestionStorage` 的通过记录。
  - 请看：`set -o pipefail` 加 `tee` 的写法有没有漏洞；grep 的模式有没有可能漏掉真正的 skipped 或误伤；装 Chromium 对 CI 耗时的影响（回报你看到的耗时）。
- `tools/ci_checks.py`：`PROTECTED` 列表加了 6b-1 的验收测试路径；`tools/tests/test_ci_checks.py` 加了两条正反测试。
  - 请看：路径模式有没有写错或太宽；你自己的测试文件（`question-storage.browser.js`、`question-backup.test.js`）有没有被误列进去。
- `docs/specs/backup-api.md`：`MANIFEST` 常量那一行改成 `backup-manifest/2`。

## 4. 不要做

- 不改第 1 节列出的受保护文件，也不改规格。你觉得验收测试或规格有错，写进 PR 的「疑问」，不要自己改。
- 不重新生成 `app/vectors/*`，不改 `tests/fixtures/*`，不改 `tools/backup_ref.py` 里已有的读写行为（除非 2.1 以外的修复确实需要，那就写进「疑问」等回复）。
- 不加界面（6b-2 的事）；不顺手重构。
- 不 force push，不改写历史。

## 5. 交回来

- 推到同一个分支 `arch/ask-6b1`（普通 push，不强推）。提交信息末尾：

```
Implemented-By: OpenAI Codex
Refs: #86
```

- 在 PR #276 留一条评论，写：
  1. 每条修改对应上面第几节；
  2. 2.1 的变异记录：改了什么 → 哪条测试变红；
  3. 第 3 节的审查意见，逐条，标「阻断 / 重要 / 建议」；
  4. 本地命令的结果：`node --test kernel/test/*.test.js engine/test/*.test.js app/test/*.test.js`、`python -m unittest discover -s tools/tests -v`（装好 Playwright），写通过和失败的条数，失败的要说明是不是和 `main` 一样的无关项；
  5. CI「检查」的结果，特别是「真浏览器的存储测试不能被跳过」那一步，以及「检查」job 的总耗时；
  6. 「疑问」一节（没有就写「无」）。

Claude 看到评论后做第 2 轮审核：重新和 `arch/ask-6b1-tests` 逐文件比对受保护的文件，核对 CI 全绿，然后合入。
