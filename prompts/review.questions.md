---
task: review.questions
issue: 86
version: v1
---

# 审阅任务：问领航员的存储和备份（ADR-013、`docs/specs/questions.md`）

## 背景

Curio 是家庭自用的理科探索网站，记录存在设备的 IndexedDB 里（只追加的事件流），可以导出加密备份（`docs/specs/backup.md`，恢复密钥 6 位数字），2026-11-14 起设备上的记录算数，不能丢。6a 已经做好了外壳的 AI 接口（`docs/specs/ai.md`）。6b 让孩子在动手探索里和星球页上提问，问答存成私人文字、跟着备份走，在「信号站」找回，家长能删。

Luka（家长）2026-11-29 拍板：问答是学习记录、不涉及隐私，**不担心备份文件被别人拿到**，备份越容易操作越好。所以 ADR-013 选了最简单的做法：问答明文放进备份清单，只受 6 位密钥保护；删掉的只从设备上删，旧备份里还在。**这个取舍是家长的决定，请不要把「应该加密」「应该换长密钥」当作意见提出来**；如果你认为这个决定会造成数据**丢失**或**恢复失败**，那要提。

请先读：`docs/adr/0013-text-in-backup.md`、`docs/specs/questions.md`；对照：`docs/specs/events.md`（第 1～6 节）、`docs/specs/backup.md`（第 3～7 节）、`app/store.js`、`app/backup.js`、`app/restore.js`、`kernel/js/validate.js`、`tools/backup_ref.py`、`app/test/store-upgrade.test.js`、`schemas/private-text.schema.json`。

## 请重点看

1. **会不会丢记录**：存储从第 2 版升到第 3 版（只加 `texts` 仓库）、`backup-manifest/2`、恢复的两步（写文字、删除先应用），有没有哪条路径会让已有的事件、收据、导入记录、发布包丢失，或让恢复中途失败后设备处在坏状态？和 `backup.md` 第 6.3 节现有的恢复事务、「上次恢复没做完」是否兼容？
2. **旧备份、旧设备**：`backup-manifest/1` 照旧能读吗？旧外壳读到 `/2` 的备份会怎样（会不会误把它当作坏文件之外的东西）？
3. **事件格式**：`question.asked` 不进尝试（不带 `attempt_id`）、用 `content` 或 payload `node_id` 标知识点，这样和现有的尝试规则、投影有没有冲突？`question.answered` 用 `sys:navigator` 做 actor 有没有问题？
4. **投影和上下文**：「同一个 `question_id` 取最早的回答」「被删的问题不进 `history`」写清楚了吗？再问一次会不会产生重复？
5. **文字和事件同一事务**：三个写入接口的说法够不够让实现者做对？`eraseTexts` 和 `events.md` 第 4.2 节（删除要删掉所有副本、以后再收到直接丢弃）是否一致？
6. **范围**：6b-1 / 6b-2 / 6b-3 的切法合理吗？验收用例有没有漏掉会丢数据的情况？
7. 有没有更简单、部件更少的做法。

## 交付格式

一份 Markdown，存为 `docs/reviews/pr-<PR 号>.md`：一句话结论；编号的意见（在哪、问题、为什么重要、建议怎么改，标「必改」或「建议」）；需要实测才能确定的单独列出。不要改 ADR 和规格本身。
