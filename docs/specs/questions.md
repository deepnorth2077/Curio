# 规格：问领航员 · 提问、回答存下来、信号站（#86，主线第 6b 步）

- 状态：提议（2026-11-29 Claude 起草；方向和范围由 Luka 2026-11-29 拍板；等跨模型审阅）
- 依据：ADR-013（问答直接进备份）、ADR-012 与 `docs/specs/ai.md`（AI 接口和上下文）、`docs/specs/events.md`（第 3.2 节提问动词、第 4 节私人文字、第 5 节摄入）、`docs/specs/backup.md`（第 3.6 节门槛、第 4～7 节格式和恢复）、`docs/activity-contract.md`（`note_question`、`question_available`）
- 实现任务（按顺序，每段单独开 PR）：
  - **6b-1 存储和备份**：设备存储第 3 版（加 `texts` 仓库）、内核认得两个提问动词和 `text.erased`、问题投影、`backup-manifest/2`、`tools/backup_ref.py` 能解开新备份。**存储格式，要独立审，先写验收测试。**
  - **6b-2 界面**：活动里和星球页上提问、领航员的回答、信号站、家长页删除。
  - **6b-3 恢复演练**：Luka 照 `docs/retros/restore-drill-template.md` 做一次，备份里要有问答。演练通过才算 6b 完成。

## 问题

孩子问题多。6a 让家长能在试问台里问领航员，可是孩子自己还不能问；问过的也留不下来，过几天想再看一遍找不到，换台设备更是没了。

## 方案

舰长在动手探索里点「我有个问题」，或者在星球页上点「问领航员」，打一句话，几秒后领航员就在旁边回答。问答都存在设备上，跟着备份走。左边栏多一个「信号站」，按星球列出问过的问题，点开能再读一遍；没答上的（没网、余额不够）可以点「再问一次」。在同一颗星里接着问，领航员记得这颗星最近 3 轮问答。家长在家长页里能删掉某一条问答。

## 用户故事

1. 作为舰长，我想要在做探索时随手问一句，这样不用停下来等大人。
2. 作为舰长，我想要在星球页上也能问，这样没进活动时也能问。
3. 作为舰长，我想要过几天还能在信号站找到以前问过的问题和回答，这样能再读一遍。
4. 作为舰长，我想要接着上次的问题问「那为什么……」，领航员知道我在说什么，这样不用每次从头讲。
5. 作为舰长，我想要没网时问题也不丢，这样等有网再问。
6. 作为家长，我想要换设备、恢复备份以后问答都还在，这样孩子的问题不会丢。
7. 作为家长，我想要删掉某一条问答，删掉以后领航员也不再提它，这样记录是我想留的样子。
8. 作为家长，我想要看到每条回答是哪个模型答的，这样能比较哪个答得好。
9. 作为维护者，我想要旧设备升级后原有记录一条不少、旧备份照样能恢复，这样改格式不出事。

## 实现上的决定

### 1. 设备存储第 3 版

- `app/store.js` 的 `DB_VERSION` 从 2 升到 3，**只加一个仓库**：`texts`，`keyPath: "text_id"`，存 `private-text/1` 对象（`schemas/private-text.schema.json`，不改）。`upgrade(db, oldVersion)` 照现有写法：`oldVersion < 3` 时建 `texts`。旧仓库不动。
- `snapshot()` 多读一个 `texts`（数组，按 `text_id` 排序）。
- 新的写入接口（都在一个读写事务里完成）：
  - `addQuestion({text, event})`：先写文字，再写引用它的事件（`events.md` 第 4.1 节「先文字，后事件」）。两者同一个事务，要么都写进，要么都不写。
  - `addAnswer({text, event})`：同上。
  - `eraseTexts({text_ids, event})`：写 `text.erased` 事件，并在同一个事务里从 `texts` 删掉这些 `text_id`。
- **文字长度**：问题 1～200 个字符（和 `ai.md` 第 2 节一致）；回答去掉首尾空白后最多 500 个字符（`private-text/1` 的上限），超过时截成前 499 个字符加「…」。

### 2. 事件（改 `events.md` 第 3.2 节）

| 动词 | 范围 | 谁 | payload |
| --- | --- | --- | --- |
| `question.asked` | 来源或无 | learner | `{question_id, text_id, node_id?}`。在活动里提的：带 `content`（就是这次活动的来源），**不带** `attempt_id`（不进尝试，免得影响尝试的合法性判断），payload 不带 `node_id`（知识点就是 `content.node_id`）。在星球页上提的：不带 `content`，payload 必须有 `node_id`。别的地方提的：两者都没有。 |
| `question.answered` | 无 | system（`sys:navigator`）、caregiver | `{question_id, text_id, model?}`。领航员答的：actor 是 `{type: "system", id: "sys:navigator"}`，`model` 是发请求时用的模型名（1～64 个字符）。家长答的（这一步不做界面，格式先留着）：actor 是 caregiver，不带 `model`。 |
| `text.erased` | 无 | learner、caregiver | 不变：`{text_id, reason}`。这一步只有家长删除，`reason: requested`。 |

- `question_id` 是 `q_<ULID>`（`events.md` 第 1 节的 ID 表里已经有）。
- `question.asked` 不再支持 `attachment_id`（拍照提问不在这一步，以后要用再加回来）。
- 内核 `kernel/js/validate.js` 把这三个动词加进可摄入的表，按上表检查范围、actor 和 payload。

### 3. 问题投影（改 `events.md` 第 6.4 节的「问题」一条）

`projectQuestions(events, learnerId)` → 按提问时间从新到旧的数组，每项：

```json
{"question_id": "q_…", "asked_at": "…", "node_id": "biology.genetics.chromosome-intro" | null,
 "question_text_id": "txt_…", "answer": {"text_id": "txt_…", "model": "deepseek-flash", "at": "…"} | null,
 "erased": false}
```

- `node_id`：`content.node_id` 或 payload 的 `node_id`，都没有就是 `null`。
- `answer`：同一个 `question_id` 上排序键最小的那条 `question.answered`；没有就是 `null`。
- `erased`：问题的 `text_id` 有 `text.erased` 就是 `true`。被删的问题不出现在信号站，也不进上下文；投影里留着它，只是标记。
- 同一个 `question_id` 有多条 `question.asked`：排序键最小的生效（不变）。没有 `question.asked` 的回答不生效（不变）。
- **投影不读文字**（`events.md` 第 4.3 节）：界面要显示时，按 `text_id` 去 `texts` 里取。取不到的显示「这段文字不在这台设备上」。

### 4. 提问和回答的流程

1. 舰长提交问题 → 外壳生成 `question_id`、`text_id`，`addQuestion` 写入 → 界面上立刻显示问题和「领航员正在想……」。
2. 外壳按 `ai.md` 拼上下文，调 `ai.ask("tutor.ask", {question, context, history})`。
   - `history`：**同一颗星**（`node_id` 相同）最近 3 条**已回答、没被删**的问答，按时间从旧到新，不管隔了几天。不在任何星里的问题，`history` 为空。
   - 上下文的 `where`：活动里是 `"activity"`，星球页上是 `"star"`。
3. 成功 → `addAnswer` 写入回答文字和 `question.answered`（`model` 取正在用的那份配置的模型名）→ 显示回答。
4. 失败（`ai.md` 第 6 节的任何一种，包括没设置、没网、余额不足、今天问完了）→ 问题已经存着，不写回答。对孩子显示 `childErrorMessage` 的那句话，再加一句：「问题先存着，等会儿可以在信号站点『再问一次』。」
5. **再问一次**：信号站里还没回答的问题旁边有「再问一次」按钮，按同样的流程第 2、3 步再问；成功就补上 `question.answered`。不新建问题。
6. 只读窗口（没拿到写入权）不能提问，提问按钮置灰并写「请在正在用的那个窗口里问」。

### 5. 在哪里提问

- **动手探索里**：外壳给 1.2 模块的 `init` 里 `question_available: true`（现在正式入口给 `false`）。模块里的「我有个问题」本来就会发 `note_question {text}`；外壳收到后按第 4 节处理，问题和回答显示在**活动 iframe 外面**的一个侧边面板里（不改模块，模块里的 kit/2 已冻结）。1.1 模块（生命座三个）照旧 `false`，这一步不接。
- **星球页**：笔记面板里加「问领航员」，展开一个输入框和这颗星最近 3 条问答，下面接着问。
- **不在任何星里**：这一步不做入口。

### 6. 信号站

- 左边栏加「信号站」入口（AGENTS.md：功能存在了才加入口，只有一套导航）。
- 页面按星球分组（`node_id`，用发布包里的知识点标题；`null` 的归到「别的问题」），组按最近一次提问从新到旧，组内也从新到旧。
- 每条：问题、回答（或「还没回答」加「再问一次」）、日期；回答下面小字写模型名。
- 点星球名跳到那颗星的星球页。

### 7. 家长页：问答记录

- 「AI 领航员」卡片下面加「问答记录」：同信号站的列表，每条多一个「删除」按钮。
- 删除：确认以后用 `submitCaregiver`（家长身份）写一条事件 `eraseTexts`，删掉这条的**问题文字和回答文字**（两个 `text_id`，各一条 `text.erased`，同一个事务）。旁边写一句：「删掉的只从这台设备上消失；以前做的备份里还有。」（ADR-013）
- 删掉的问答：信号站不再显示，也不再进上下文的 `history`。

### 8. 备份：`backup-manifest/2`

在 `backup.md` 第 4 节的基础上：

- 清单 `schema` 为 `backup-manifest/2`，`counts` 多一个键，正好六个：`{"inbox","receipt","import","archive","release","text"}`。
- 记录部分在 `release` 之后加 `text` 部分，按 `text_id` 排序，每行 `{"t":"text","v":{…private-text/1…}}`，`v` 符合 `schemas/private-text.schema.json`。
- 文件头、加密、压缩、`end` 行都不变（`curio-backup/1` 不变）。
- **写**：外壳只写 `backup-manifest/2`。
- **读**：`backup-manifest/1` 和 `/2` 都认；`/1` 当作没有文字。
- **恢复**（`backup.md` 第 6.3 节加两步）：
  1. 文字：备份里每个 `text_id`，本机 `texts` 里没有的写进去；有、内容相同的跳过；有、内容不同的保留本机的，算一条冲突，记进这次导入记录的 `quarantined_new`（不新建隔离格式）。
  2. **删除先应用**：恢复的事件写完以后，所有被 `text.erased` 指到的 `text_id`，从 `texts` 里删掉（不管是本机原有的还是刚恢复的）。和文字、事件在同一个恢复事务里。
- 可读导出（「导出成文字」）这一步不带问答。
- **`tools/backup_ref.py`** 照样能 `decode` 新备份，并能列出文字（`backup.md` 里「不靠 Curio 也能解开备份」的承诺）。
- 检查规则（`backup.md` 第 4 节末尾）照旧全部适用：键要正好六个、部分顺序不能乱、行数和 `counts` 一致。

### 9. 旧设备升级

- 存储第 2 版的设备打开新外壳：自动升到第 3 版，`texts` 是空的，原有仓库一条不少。
- 第 1 版、空设备：照现有分支建全部仓库。
- 升级测试用假的 IndexedDB（照 `app/test/store-upgrade.test.js` 的写法）：0→3、1→3、2→3，三种都核对原有数据不变、`texts` 存在。

## 测试接缝

| 接缝 | 能发现 | 发现不了 |
| --- | --- | --- |
| `upgrade(db, oldVersion)` + 假的 IndexedDB | 0、1、2 → 3 只加 `texts`，旧仓库和数据不变 | 真浏览器的 IndexedDB 怪癖 |
| 内核 `validate` 和摄入 | 三个动词的范围、actor、payload；不带 `attempt_id`；`node_id` 和 `content` 互斥；`model` 长度 | 界面 |
| `projectQuestions` + 手写事件 | 回答取最早的一条、删除标记、`node_id` 两种来源、排序、没有提问的回答不生效 | — |
| 存储的三个写入接口 + 假的存储 | 文字和事件同一事务；中途失败两者都不写；`eraseTexts` 删掉文字 | — |
| 备份：写、读、恢复（照 `app/test/backup.test.js`） | 第 2 版清单的格式和检查；第 1 版照旧能读；文字恢复的三种情况；删除先应用；Python 参考实现能解开 | — |
| 流程函数（提问 → 问 AI → 存回答）+ 假的 `ai.ask` | 成功写回答带 `model`；失败只留问题；再问一次补回答、不新建问题；`history` 只取同一颗星最近 3 条没删的 | 模型实际怎么答 |
| Luka 在 iPad 上 | 活动里和星球页上问得出、看得到；信号站找得回；删除以后不再出现；备份、恢复以后问答还在 | — |

**验收用例**（由没参与实现的子 agent 照本规格先写成测试，先红）至少包括：

| 情况 | 期望 |
| --- | --- |
| 第 2 版存储里有 5 条收件、1 个发布包，升到第 3 版 | 5 条、1 个都在，`texts` 存在且为空 |
| 在活动里提问 | `question.asked` 带 `content`、不带 `attempt_id`、payload 没有 `node_id` |
| 在星球页上提问 | 不带 `content`，payload 有 `node_id` |
| 星球页提问又带了 `content` | 内核拒收 |
| AI 回答 | `question.answered` 的 actor 是 `sys:navigator`，`model` 是正在用的模型名；回答文字存进 `texts` |
| AI 回答 600 个字 | 存进去的是前 499 个字加「…」 |
| 问 AI 失败 | 只有 `question.asked` 和问题文字，没有回答；信号站显示「再问一次」 |
| 再问一次成功 | 同一个 `question_id` 有了 `question.answered`，问题没有多出一条 |
| 同一颗星已有 5 条问答（其中 1 条被删） | `history` 是没删的最近 3 条，从旧到新 |
| 家长删除一条 | 两条 `text.erased`；`texts` 里两段文字都没了；信号站不显示；`history` 不含它 |
| 备份（有 2 条问答）→ 干净设备恢复 | 2 条问答都在，信号站能看到 |
| 备份做好以后删了一条 → 用这份旧备份恢复到原设备 | 被删的那条不回来（本机有删除记录，删除先应用） |
| 用第 1 版备份恢复 | 照旧成功，`texts` 为空 |
| `python tools/backup_ref.py decode` 新备份 | 解得开，能看到文字 |

## 不做什么

- 标记「这个回答好像不对」、拍照提问、家长亲自回答的界面（`question.answered` 的家长格式先留着）。
- 不在任何星里的提问入口。
- 1.1 模块（生命座三个）里的提问。
- 问答进「导出成文字」。
- 每段文字单独加密、更长的恢复密钥（ADR-013）。
- 同步（CURIO-008）。

## 其他

- 已冻结的 kit/2 模块里，舰长点「我有个问题」后，模块自己会说一句「好问题，我记下来了。等会儿一起找答案。」回答出现在活动外面的侧边面板里，两边说法略有出入；以后出 kit/3 时把这句改成「我去问问，答案在旁边」。这一步不改。
