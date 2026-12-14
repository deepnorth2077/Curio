# 规格：问领航员 · 提问、回答存下来、信号站（#86，主线第 6b 步）

- 状态：提议，第 3 稿（2026-11-29 Claude 起草，方向和范围由 Luka 拍板；同日按 Codex 两轮审阅修订，见 `docs/reviews/pr-274.md`。第 3 稿：删除改成按问题删 `question.erased`）
- 依据：ADR-013（问答直接进备份）、ADR-012 与 `docs/specs/ai.md`（AI 接口和上下文）、`docs/specs/events.md`（第 3.2 节提问动词、第 4 节私人文字、第 5 节摄入）、`docs/specs/backup.md`（第 3.6 节门槛、第 4～7 节格式和恢复）、`docs/activity-contract.md`（`note_question`、`question_available`）
- 实现任务（按顺序，每段单独开 PR）：
  - **6b-1 存储和备份**：设备存储第 3 版（加 `texts` 仓库）、内核认得三个提问动词（`question.asked`、`question.answered`、`question.erased`）和 `text.erased`、问题投影、`backup-manifest/2`、`tools/backup_ref.py` 能解开新备份。**存储格式，要独立审，先写验收测试。**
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
- **写入只有一个入口**：现有的串行提交器（`app/commit.js`）扩成「**一条事件 + 若干段文字**」：`commit(raw, receipt, {putTexts: [...], deleteTexts: [...]})`。在同一个读写事务里写事件原文、它的收据、要加的文字、要删的文字，`device_seq` 照旧加一；**事务提交以后**才把事件交给内存里的日志。事务失败什么都不写，界面保留舰长打的字，可以再点一次。三种用法：
  - 提问：一条 `question.asked` + 问题文字。**存成功以后**才去问 AI。
  - 回答：一条 `question.answered` + 回答文字。提交前再查一次：这个问题已经被删了，就**不存这个回答**（直接丢掉）。
  - 删除：一条 `question.erased`（指向问题编号）+ 删掉这个问题的全部文字（第 7 节）。
  - 每次都只有**一条事件**，所以不存在「删了一半」。
- **文字长度**：问题 1～200 个字符（和 `ai.md` 第 2 节一致）；回答去掉首尾空白后最多 500 个字符（`private-text/1` 的上限），超过时按 Unicode 码点截成前 499 个加「…」（不会把一个字切成两半）。

### 2. 事件（改 `events.md` 第 3.2 节）

| 动词 | 范围 | 谁 | payload |
| --- | --- | --- | --- |
| `question.asked` | 来源或无 | learner | `{question_id, text_id, node_id?}`。在活动里提的：带 `content`（这次活动的来源），**不带** `attempt_id`（不进尝试，不影响掌握度和尝试的合法性判断），payload 不带 `node_id`。在星球页上提的：不带 `content`，payload 必须有 `node_id`。别的地方提的：两者都没有。`content` 和 `node_id` 同时出现，校验拒收。 |
| `question.answered` | 无 | system（`sys:navigator`）、caregiver | `{question_id, text_id, model?}`。领航员答的：actor 是 `{type: "system", id: "sys:navigator"}`，`model` 是**发出请求那一刻**正在用的模型名（1～128 个字符）。家长答的（这一步不做界面，格式先留着）：actor 是 caregiver，不带 `model`。 |
| `question.erased` | 无 | caregiver | **新动词**：`{question_id, reason: requested \| mistake \| other}`。删的是**整个问题**（逻辑上的 `question_id`），不是某一段文字：这个问题的所有问法、所有回答，不管来自哪台设备、什么时候到，一律算删了，永久有效。 |
| `text.erased` | 无 | learner、caregiver | 不变。这一步不用它删问答。 |

- `question_id` 是 `q_<ULID>`（`events.md` 第 1 节的 ID 表里已经有）。
- **`question.answered` 的 actor 和 `model` 必须配对**（2026-11-29 写验收测试时定）：actor 是 system 时，id 只能是 `sys:navigator`，而且必须带 `model`；actor 是 caregiver 时不能带 `model`；learner 不能回答。`model` 的长度按 Unicode 码点算。
- `question.asked` 不再支持 `attachment_id`（拍照提问不在这一步，以后要用再加回来）。
- **三处校验一起改，用同一组正反样例**：`schemas/event.schema.json`、`kernel/js/validate.js`、`tools/backup_ref.py` 里的事件检查。现在的 schema 还是旧形状（带 `attachment_id`、不认 payload `node_id`、`question.answered` 不认 system 和 `model`），6b-1 要一起改掉。
- 「这个问题是从星球页提的」只有星球页的代码知道；校验只能管形状。星球页、活动里各自造事件，各自有测试。
- `ai-settings.js` 的模型名也限制在 1～128 个字符，保证付了钱的回答一定存得下。

### 3. 问题投影（改 `events.md` 第 6.4 节的「问题」一条）

`projectQuestions(events, learnerId)` → `{algorithm_version: 1, questions: [...], conflicts: [...]}`：

- 只看这个 `learner_id` 的事件，排序一律用完整排序键 `(occurred_at, device_id, device_seq, event_id)`（`events.md` 第 2 节）。
- `questions` 按提问的排序键从新到旧，每项：

  ```json
  {"question_id": "q_…", "asked_at": "…", "node_id": "biology.genetics.chromosome-intro" | null,
   "question_text_id": "txt_…", "answer": {"text_id": "txt_…", "model": "deepseek-flash", "at": "…"} | null,
   "answer_text_ids": ["txt_…"], "erased": false}
  ```

  - `node_id`：`content.node_id` 或 payload 的 `node_id`，都没有就是 `null`。
  - `answer`：同一个 `question_id` 上排序键最小的那条 `question.answered`；没有就是 `null`。
  - `answer_text_ids`：这个问题下**所有** `question.answered` 的 `text_id`（包括没被选上的、以及还没有 `question.asked` 的「悬空」回答），删除和清理时用。
  - `erased`：这个 `question_id` 有任何一条 `question.erased` 就是 `true`（不看是哪一条 `question.asked` 生效）。**问题被删，整条问答都算删了。**被删的问题仍然出现在 `questions` 里（`erased: true`），界面和上下文自己跳过它。
  - `question_text_ids`：这个问题**所有** `question.asked` 的 `text_id`（包括没生效的）。
- `conflicts`：同一个 `question_id` 多条 `question.asked` 里没生效的；没有 `question.asked` 的回答。格式照 `events.md` 第 6.4 节其他投影。
- 只有 `question.erased`、还没有 `question.asked` 的问题，也出现在 `questions` 里：`erased: true`，`asked_at`、`node_id`、`question_text_id`、`answer` 为 `null`，`question_text_ids` 为 `[]`，`answer_text_ids` 照列。排在所有有提问的问题后面，按 `question_id` 排序。
- **既没有 `question.asked`、也没有 `question.erased` 的悬空回答**：不出现在 `questions` 里，只进 `conflicts`（`erasedTextIds` 仍然看得见它）。
- `conflicts` 每项 `{event_id, reason}`，`reason` 只有两种：`duplicate_ask`（同一个问题多条 `question.asked` 里没生效的）、`dangling_answer`（没有 `question.asked` 的回答）。按事件排序键排列。
- `question_text_ids`、`answer_text_ids` 按对应事件的排序键排列。
- 家长答的回答，`answer.model` 为 `null`。
- 内核导出 `projectQuestions(events, learnerId)` 和 `erasedTextIds(events, learnerId)`（返回 `Set`），都在 `kernel/js/questions.js`。
- **投影不读文字**（`events.md` 第 4.3 节）。

### 4. 提问和回答的流程

1. 舰长提交问题 → 外壳生成 `question_id`、`text_id`，按第 1 节写入问题。**写入失败**：保留舰长打的字，提示「没存上，再点一次」，不问 AI。
2. 写入成功 → 显示问题和「领航员正在想……」，记下**这一刻**正在用的配置（模型名一起记下），调 `ai.ask("tutor.ask", {question, context, history})`。
   - `history`：**同一颗星**（`node_id` 相同）里，问题和回答两段文字都在、都没被删的问答，取最近 3 条，从旧到新，不管隔了几天。文字取不到的那条跳过，**界面上的「这段文字不在这台设备上」永远不会进 `history`**。不在任何星里的问题，`history` 为空。
   - 上下文的 `where`：活动里是 `"activity"`，星球页上是 `"star"`。
3. **一次只问一个**：舰长的问题在等回答时，各处的提问按钮都置灰。`ai.ask` 有一个问题还没回来时又收到**另一个**问题，回 `{ok: false, error: "busy"}`，不能把前一个问题的回答交给后一个（6a 的 `createAi` 现在会这样，6b-1 一起改）。
4. 成功 → 按第 1 节写入回答（`model` 是第 2 步记下的那个）→ 显示回答。
5. 失败（`ai.md` 第 6 节的任何一种，包括 `busy`）→ 问题已经存着，不写回答。对孩子显示 `childErrorMessage` 的那句话，再加一句：「问题先存着，等会儿可以在信号站点『再问一次』。」
6. **再问一次**：信号站里还没回答的问题旁边有「再问一次」，**用存着的那条问题**（同一个 `question_id`、同一段问题文字）走第 2、4 步，成功就补上 `question.answered`。不新建问题。
7. 只读窗口（没拿到写入权）不能提问，提问按钮置灰并写「请在正在用的那个窗口里问」。

### 5. 在哪里提问

- **动手探索里**：外壳给 1.2 模块的 `init` 里 `question_available: true`（现在正式入口给 `false`）。模块里的「我有个问题」本来就会发 `note_question {text}`；外壳收到后按第 4 节处理，问题和回答显示在**活动 iframe 外面**的一个侧边面板里（不改模块，模块里的 kit/2 已冻结）。1.1 模块（生命座三个）照旧 `false`，这一步不接。
- **星球页**：笔记面板里加「问领航员」，展开一个输入框和这颗星最近 3 条问答，下面接着问。
- **不在任何星里**：这一步不做入口。

### 6. 信号站

- 左边栏加「信号站」入口（AGENTS.md：功能存在了才加入口，只有一套导航）。
- 页面按星球分组（`node_id`，用发布包里的知识点标题；`null` 的归到「别的问题」），组按最近一次提问从新到旧，组内也从新到旧。
- 每条：问题、回答（或「还没回答」加「再问一次」）、日期；回答下面小字写模型名。
- 点星球名跳到那颗星的星球页。

### 7. 家长页：问答记录，删除和清理

- 「AI 领航员」卡片下面加「问答记录」：同信号站的列表，每条多一个「删除」按钮。旁边写一句：「删掉的只从这台设备上消失；以前做的备份里还有。」（ADR-013）
- **删除**：确认以后，用家长身份按第 1 节提交**一条** `question.erased`（`question_id`），同一个事务里删掉 `question_text_ids` 和 `answer_text_ids` 里的全部文字。
- **哪些文字算「被删的」**：只看这台设备上**已经提交、已经接收**的这个孩子的事件。某个 `question_id` 有 `question.erased`，那么任何一条已接收的 `question.asked` 或 `question.answered` 里、指向这个 `question_id` 的 `text_id`，都算被删的文字。另外，被 `text.erased` 直接指到的文字也算。
- **清理**（`sweepErased`）：从 `texts` 里删掉所有「被删的」文字。它不写事件，只依据已接收的事件，重复做没有副作用。在这些时候各做一次：
  - 外壳打开、拿到写入权以后；
  - 每一批恢复提交以后，以及点了「不恢复了」以后；
  - 每次接收一条 `question.asked` 或 `question.answered` 之后（这样删除以后才到的问法和回答，一来就清掉）。
- **读的人自己再过滤一遍**：信号站、上下文、导出备份，都从**同一份快照**（同一次读出来的事件和文字）算出「被删的」文字并跳过它们，不依赖清理有没有做过、不依赖界面缓存。导出的计数、自检也按过滤后的结果算。所以只读窗口不拿写入权也能导出正确的备份。
- **保证到哪里**：已经提交的删除，一定生效（不显示、不进上下文、不进以后的备份）。恢复时如果删除记录在没提交的那一批里、而家长点了「不恢复了」，那个问题在这台设备上照旧是没删的样子（它本来就是），不会只删文字不留删除记录。
- 删掉的问答：信号站不显示，不进 `history`。

### 8. 备份：`backup-manifest/2`

在 `backup.md` 第 4 节的基础上：

- 外层 `curio-backup/1`（文件头、加密、压缩、`end` 行）**不变**。
- 清单 `schema` 为 `backup-manifest/2`，`counts` 多一个键，正好六个：`{"inbox","receipt","import","archive","release","text"}`。
- 记录部分在 `release` 之后加 `text` 部分，按 `text_id` 排序、不重复，每行 `{"t":"text","v":{…private-text/1…}}`，`v` 符合 `schemas/private-text.schema.json`，**`v.learner_id` 必须等于清单的 `learner_id`**，不满足整个文件按「坏了」处理。
- **写**：外壳只写 `backup-manifest/2`；写之前先清理（第 7 节），被删问题的文字不写。
- **读**：
  - 新外壳：`/1`（五个键，没有 `text` 部分）和 `/2`（六个键）都认；`/1` 当作没有文字。
  - 旧外壳读到 `/2`：现有代码会在恢复前回「请先更新」（`app/backup.js` 第 10 步），这是想要的结果，不用改旧代码。
- **恢复**（`backup.md` 第 6.3 节，现有的分批、标记、「接着恢复」「不恢复了」都不变，只多处理文字）：
  1. **计划时先查冲突**：备份里某个 `text_id` 本机已经有、而内容不同 → 停下，不写任何东西，告诉家长「这个备份和这台设备上的问答对不上，没有恢复」。（`text_id` 是设备生成的 ULID，正常情况下不会撞；撞了说明文件或设备出了问题，停下最安全。）
  2. 本机没有的文字放进计划；按本机已有的和备份里带来的全部事件算出的被删文字，不放进计划（只是不写进去，不删本机的东西；本机的删除只按已提交的事件做，见第 7 节）。
  3. 文字跟着事件分批写进去（和现有的「每批最多 500 项」同一套，文字也算一项）。
  4. 每批提交以后、以及「不恢复了」以后，做一次清理（第 7 节）。中途被打断时，已经提交的删除照样生效；`question.erased` 自己带着 `question_id`，就算对应的问法还在没提交的那一批里，本机已有的悬空回答也会被清掉。
  5. 「接着恢复」同一个文件时，事件已经在、文字还没写的，照样补上。
  6. 「干净的设备」（`backup.md` 第 5 节）的判断加上 `texts` 也是空的；有文字就不算干净。
- 可读导出（「导出成文字」）这一步不带问答。
- **`tools/backup_ref.py`**：`decode` 新备份要**退出码 0**，并把文字解析成记录（不能只把明文打出来、退出码 3）。
- **固定样例文件**：保留现有的 `/1` 备份样例（gzip 和不压缩各一份），再加 `/2` 的两份；JS 和 Python 都要读这四份。

### 9. 旧设备升级

- 存储第 2 版的设备打开新外壳：自动升到第 3 版，`texts` 是空的，原有仓库一条不少。
- 第 1 版、空设备：照现有分支建全部仓库。
- 升级测试用假的 IndexedDB（照 `app/test/store-upgrade.test.js`），**而且要放进数据再升**：第 1、2 版各放入收件原文、收据、导入记录、带过来的、发布包、身份、恢复密钥、序号、「上次恢复没做完」的标记，升到第 3 版后逐项逐字节比较。0→3、1→3、2→3 三种都做。真浏览器里的升级由 6b-3 的恢复演练顺带核对。

## 测试接缝

| 接缝 | 能发现 | 发现不了 |
| --- | --- | --- |
| `upgrade(db, oldVersion)` + 假的 IndexedDB | 0、1、2 → 3 只加 `texts`，旧仓库和数据不变 | 真浏览器的 IndexedDB 怪癖 |
| 内核 `validate` 和摄入 | `question.asked`、`question.answered`、`question.erased` 的范围、actor、payload；不带 `attempt_id`；`node_id` 和 `content` 互斥；`model` 长度 | 界面 |
| `projectQuestions` + 手写事件 | 回答取最早的一条、删除标记、`node_id` 两种来源、排序、没有提问的回答不生效 | — |
| 存储的三个写入接口 + 假的存储 | 文字和事件同一事务；中途失败两者都不写；`eraseTexts` 删掉文字 | — |
| 备份：写、读、恢复（照 `app/test/backup.test.js`） | 第 2 版清单的格式和检查；第 1 版照旧能读；文字恢复的三种情况；删除先应用；Python 参考实现能解开 | — |
| 流程函数（提问 → 问 AI → 存回答）+ 假的 `ai.ask` | 成功写回答带 `model`；失败只留问题；再问一次补回答、不新建问题；`history` 只取同一颗星最近 3 条没删的 | 模型实际怎么答 |
| Luka 在 iPad 上 | 活动里和星球页上问得出、看得到；信号站找得回；删除以后不再出现；备份、恢复以后问答还在 | — |

**验收用例**（由没参与实现的子 agent 照本规格先写成测试，先红）至少包括：

| 情况 | 期望 |
| --- | --- |
| 第 2 版存储里放了收件、收据、导入记录、发布包、标记，升到第 3 版 | 全部逐字节不变，`texts` 存在且为空 |
| 在活动里提问 | `question.asked` 带 `content`、不带 `attempt_id`、payload 没有 `node_id`；掌握度不变 |
| 在星球页上提问 | 不带 `content`，payload 有 `node_id` |
| 事件同时带 `content` 和 payload `node_id` | JS、JSON Schema、Python 三处都拒收 |
| `question.answered` 由 `sys:navigator` 发、带 128 个字符的 `model` | 三处都接收；129 个字符三处都拒收 |
| 提问时存储写入失败 | 不调 `ai.ask`，界面保留打的字 |
| AI 回答 | `question.answered` 的 `model` 是发请求那一刻的模型名（中途换了配置也不变）；回答文字存进 `texts` |
| AI 回答 600 个字，第 499、500 个字是 emoji 之类的非 BMP 字符 | 存进去的是前 499 个码点加「…」，没有半个字 |
| 一个问题在等回答时又问另一个 | 第二个回 `busy`；第一个的回答只给第一个 |
| 问 AI 失败 | 只有 `question.asked` 和问题文字，没有回答；信号站显示「再问一次」 |
| 再问一次成功 | 同一个 `question_id` 有了 `question.answered`，问题没有多出一条 |
| 问题等回答时被家长删了，回答才回来 | 回答不存 |
| 同一颗星已有 5 条问答（1 条被删、1 条的回答文字不在这台设备上） | `history` 是两段文字都在、没删的最近 3 条，从旧到新 |
| 家长删除一条（这个问题有两条回答，来自两台设备） | 一条 `question.erased`；问题和两段回答文字都不在 `texts` 里；信号站不显示；`history` 不含它 |
| 本机删了问题 Q（问法文字 A）；旧备份带来 Q 的另一条问法 B（排序键更早）和一条回答 | 恢复成功以后 Q 仍然不显示，B 和回答都不在 `texts` 里，也不进以后的备份 |
| 本机有悬空回答 `answered(Q, R)`；备份第 1 批是 `question.erased(Q)`、第 2 批是 `asked(Q, T)`；做完第 1 批就点「不恢复了」 | R 被清掉，以后的备份里没有 R |
| 删除记录在备份的第 2 批，做完第 1 批就点「不恢复了」 | 本机那个问题照旧在、文字照旧在（没有删除记录就不删文字） |
| 删除已提交、清理还没做，这时另一个只读窗口导出备份；再分别在「接着恢复」「不恢复了」之后各导出一次 | 解开三个文件：被删的文字都不在，一条无关的、没删的问答照旧在 |
| 只有删除事件、文字还在（模拟清理没做） | 打开外壳后清理掉；在清理之前导出，备份里也没有这几段文字 |
| 备份（有 2 条问答）→ 干净设备恢复 | 2 条问答都在，信号站能看到，问题、回答、模型名逐字对得上 |
| 备份做好以后删了一条 → 用这份旧备份恢复到原设备 | 被删的那条不回来 |
| 恢复做到一半被打断，然后「接着恢复」或「不恢复了」 | 两种都：已有记录完好；被删的问答不显示；再导出一次，备份里没有被删的文字；之后还能正常提问 |
| 备份里某个 `text_id` 和本机同号不同内容 | 恢复前停下，什么都不写 |
| 备份里文字的 `learner_id` 和清单不同，或 `text_id` 重复 | 整个文件按「坏了」 |
| 只有文字、没有别的记录的设备 | 不算干净，不能直接换成备份里那个孩子 |
| 用第 1 版备份恢复到有问答的设备 | 照旧成功，原有问答还在 |
| 四份固定样例（`/1`、`/2` 各 gzip 和不压缩） | JS 都读得出；`python tools/backup_ref.py decode` 都退出码 0，`/2` 的文字解析成记录 |

## 不做什么

- 标记「这个回答好像不对」、拍照提问、家长亲自回答的界面（`question.answered` 的家长格式先留着）。
- 不在任何星里的提问入口。
- 1.1 模块（生命座三个）里的提问。
- 问答进「导出成文字」。
- 每段文字单独加密、更长的恢复密钥（ADR-013）。
- 同步（CURIO-008）。

## 其他

- 已冻结的 kit/2 模块里，舰长点「我有个问题」后，模块自己会说一句「好问题，我记下来了。等会儿一起找答案。」回答出现在活动外面的侧边面板里，两边说法略有出入；以后出 kit/3 时把这句改成「我去问问，答案在旁边」。这一步不改。
