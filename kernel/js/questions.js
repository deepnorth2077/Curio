// questions.md 第 3、7 节。输入是日志已经接收的事件，投影只保留文字编号。
import { compareEventOrder } from "./profile.js";

export function projectQuestions(events, learnerId) {
  const groups = new Map();
  for (const e of events) {
    if (e.learner_id !== learnerId || !["question.asked", "question.answered", "question.erased"].includes(e.verb)) continue;
    const id = e.payload.question_id;
    if (!groups.has(id)) groups.set(id, { id, asks: [], answers: [], erased: false });
    const group = groups.get(id);
    if (e.verb === "question.asked") group.asks.push(e);
    else if (e.verb === "question.answered") group.answers.push(e);
    else group.erased = true;
  }

  const visible = [], conflicts = [];
  for (const g of groups.values()) {
    g.asks.sort(compareEventOrder);
    g.answers.sort(compareEventOrder);
    for (const event of g.asks.slice(1)) conflicts.push({ event, reason: "duplicate_ask" });
    if (!g.asks.length) {
      for (const event of g.answers) conflicts.push({ event, reason: "dangling_answer" });
    }
    if (g.asks.length || g.erased) visible.push(g);
  }
  visible.sort((a, b) => {
    if (a.asks.length && b.asks.length) return compareEventOrder(b.asks[0], a.asks[0]);
    if (a.asks.length || b.asks.length) return a.asks.length ? -1 : 1;
    return a.id < b.id ? -1 : Number(a.id > b.id);
  });
  const textId = (e) => e.payload.text_id;
  const questions = visible.map(({ id, asks, answers, erased }) => {
    const ask = asks[0], answer = ask && answers[0];
    return {
      question_id: id, asked_at: ask?.occurred_at ?? null,
      node_id: ask?.content?.node_id ?? ask?.payload.node_id ?? null,
      question_text_id: ask?.payload.text_id ?? null, question_text_ids: asks.map(textId),
      answer: answer ? { text_id: textId(answer), model: answer.payload.model ?? null, at: answer.occurred_at } : null,
      answer_text_ids: answers.map(textId), erased,
    };
  });
  conflicts.sort((a, b) => compareEventOrder(a.event, b.event));
  return { algorithm_version: 1, questions, conflicts: conflicts.map(({ event, reason }) => ({ event_id: event.event_id, reason })) };
}

/** 先找逻辑问题的删除记录，再找它的全部文字，包括悬空回答以及没生效的问法。 */
export function erasedTextIds(events, learnerId) {
  const questions = new Set(), texts = new Set();
  for (const e of events) {
    if (e.learner_id !== learnerId) continue;
    if (e.verb === "question.erased") questions.add(e.payload.question_id);
    if (e.verb === "text.erased") texts.add(e.payload.text_id);
  }
  if (questions.size) {
    for (const e of events) {
      if (e.learner_id === learnerId && (e.verb === "question.asked" || e.verb === "question.answered")
          && questions.has(e.payload.question_id)) texts.add(e.payload.text_id);
    }
  }
  return texts;
}
