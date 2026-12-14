// 问答的存取流程（questions.md 第 1、4、7 节），活动和星球页共用。所有正文只从一份快照里取。
import { replayInbox } from "../kernel/js/log.js";
import { erasedTextIds, projectQuestions } from "../kernel/js/questions.js";
import { assemble, localReceipt } from "./session.js";
import { questionText } from "./ai-client.js";
import { FrozenError } from "./commit.js";

function saveTextEvent(session, { ids, now }, verb, actor, payload, content, text) {
  const { identity, committer } = session;
  const event_id = ids.event(), text_id = ids.text(), at = now();
  const body = { schema: "private-text/1", text_id, learner_id: identity.learner_id, created_at: at, text };
  return committer.submit((device_seq) => assemble({
    identity, event_id, device_seq, occurred_at: at, verb, actor, content, payload: { ...payload, text_id },
  }), localReceipt(event_id, at), { putTexts: [body] });
}

/** 给读取问答的调用方：被删的问题不列出，缺失或直接删掉的正文以 null 表示。 */
export function readQuestions(snapshot) {
  const learner = snapshot.identity.learner_id;
  const events = replayInbox(snapshot.inbox).events();
  const erased = erasedTextIds(events, learner);
  const texts = new Map(snapshot.texts.filter((v) => v.learner_id === learner && !erased.has(v.text_id)).map((v) => [v.text_id, v.text]));
  return projectQuestions(events, learner).questions.filter((q) => !q.erased).map((q) => ({
    ...q, question_text: texts.get(q.question_text_id) ?? null, answer_text: texts.get(q.answer?.text_id) ?? null,
  }));
}

/** 写问题的事务成功后才发请求。写入失败会 reject，调用方可以保留原输入。 */
export async function askQuestion(session, deps, { question, content, node_id, context }) {
  const text = questionText(question);
  if (!text || (content && node_id != null)) return { ok: false, error: "bad_request" };
  const question_id = deps.ids.question();
  const payload = { question_id };
  if (node_id != null) payload.node_id = node_id;
  const actor = { type: "learner", id: session.identity.learner_id };
  await saveTextEvent(session, deps, "question.asked", actor, payload, content, text);
  return retryQuestion(session, deps, { question_id, context });
}

/** 再问只补回答。使用实际发出请求时的配置，即使期间换了模型也能正确署名。 */
export async function retryQuestion(session, deps, { question_id, context }) {
  const questions = readQuestions(await session.store.snapshot());
  const current = questions.find((q) => q.question_id === question_id);
  if (!current?.question_text || current.answer) return { ok: false, error: "bad_request", question_id };
  const history = current.node_id ? questions.filter((q) =>
    q.node_id === current.node_id && q.question_text && q.answer_text
  ).slice(0, 3).reverse().map((q) => ({ q: q.question_text, a: q.answer_text })) : [];
  if (session.committer.frozen) throw new FrozenError();
  const settings = deps.getSettings() ?? null;
  const model = typeof settings?.model === "string" ? settings.model.trim() : null;
  const reply = await deps.ai.ask("tutor.ask", { question: current.question_text, context, history, settings });
  if (!reply.ok) return { ...reply, question_id };
  const chars = [...reply.answer.trim()];
  const answer = chars.length > 500 ? chars.slice(0, 499).join("") + "…" : chars.join("");
  const saved = await saveTextEvent(session, deps, "question.answered", { type: "system", id: "sys:navigator" },
    { question_id, model }, undefined, answer);
  if (saved === "erased") return { ok: false, error: "erased", question_id };
  return { ok: true, question_id, answer, model };
}
