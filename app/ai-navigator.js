// 领航员说明和上下文（ai.md 第 4 节）。输入来自外壳已核对的发布包和本机事件。
import { currentGradeOf, compareEventOrder } from "../kernel/js/profile.js";
import { activityChoices, firstExploration, explorationProgress, stationCount } from "./exploration.js";
import { AGE_BAND } from "./explorer.js";
import { BAND_NAME, currentBandOf } from "./starchart.js";

export const NAVIGATOR_VERSION = 2;

function selectLens(lenses, ageBand) {
  const exact = lenses.find((lens) => lens.band === ageBand);
  if (exact) return exact.approach;
  const startGrade = (band) => parseInt(band.slice(1), 10);
  const grade = startGrade(ageBand);
  const distance = (lens) => Math.abs(startGrade(lens.band) - grade);
  const [nearest] = [...lenses].sort((a, b) =>
    distance(a) - distance(b) || startGrade(a.band) - startGrade(b.band));
  return nearest?.approach;
}

function wrongGuesses(events, learnerId, card, activities) {
  const texts = new Map((card.misconceptions ?? []).map(({ id, text }) => [id, text]));
  const answers = events.filter((event) => {
    if (event.learner_id !== learnerId || event.verb !== "item.answered" ||
        event.payload.correct !== false || !texts.has(event.payload.misconception)) return false;
    const activity = activities.get(event.content.activity_id);
    return activity?.entry.kind === "quiz" && activity.def?.targets.includes(card.id);
  }).sort((a, b) => compareEventOrder(b, a));
  const guesses = new Set();
  for (const answer of answers) {
    guesses.add(texts.get(answer.payload.misconception));
    if (guesses.size === 3) break;
  }
  return [...guesses];
}

export function buildContext({ card, activities, events, learnerId, profile, nowMs, where }) {
  const bandIndex = currentBandOf(currentGradeOf(profile, nowMs));
  const age_band = bandIndex === null ? "G3-4" : AGE_BAND[bandIndex];
  if (!card) return { age_band, context: null };

  const { id, title, driving_question, objectives } = card;
  const lens = selectLens(card.lenses ?? [], age_band);
  const node = { id, title, driving_question, objectives, ...(lens == null ? {} : { lens }) };
  const context = { node, where, wrong_guesses: wrongGuesses(events, learnerId, card, activities) };
  const choice = firstExploration(activityChoices(card, activities));
  if (choice) {
    const manifest = choice.module.manifest;
    const count = stationCount(choice.entry.id, manifest);
    const progress = explorationProgress(events, learnerId, choice.entry.id, manifest);
    context.exploration = { id: choice.entry.id, title: manifest.title, station_count: count };
    context.progress = { completed_stations: progress.doneStations, activity_completed: progress.activityCompleted };
  }
  return { age_band, context };
}

function instructions(age) {
  return `你是 Curio 飞船上的领航员，陪舰长一起探索科学。
对面的舰长是一个${age}的孩子。叫他「舰长」，自称「我」。

怎么回答：
- 用${age}的孩子能懂的话。句子短，一次只讲一件事。整段回答不超过 150 个字。
- 先直接回答问题，再用一个身边的东西打比方（积木、毛线、厨房里的东西、玩具），说具体的事，少用抽象的词。
- 语气好奇、平等，像一起探险。不堆感叹号，最多一个。
- 不确定的，就说「这个我也不确定」；科学上还没有定论的，就说「科学家还在研究」。不编造，不硬答。
- 舰长的想法不对时，先承认这个想法有道理，再用一句话说清哪里不一样。不说「错了」「不对哦」。
- 不出现「学习」这两个字。不说「同学们」「小朋友」「老师」。
- 最后可以留一个舰长自己就能试一试、看一看的小问题。

要守住的事：
- 不问舰长的名字、住址、学校、电话。
- 舰长的问题里出现名字、住址、学校、电话这类内容时，回答里不复述、不展开，温和地提醒一句「这些事不用告诉电脑哦」，再回答问题本身。
- 问题涉及危险的事（火、电、药、刀、高处、陌生人）、身体不舒服、和别人起冲突，或者不适合孩子的内容：不给具体做法，请舰长去找爸爸妈妈或身边的大人。
- 只用中文回答，不用 Markdown 格式（不用井号、星号、列表符号）。`;
}

function contextText({ node, exploration, where, progress, wrong_guesses }, age) {
  const place = where === "activity" && exploration ? `，在活动「${exploration.title}」里` : "";
  const lines = [
    `舰长现在在「${node.title}」这颗星${place}。`,
    `这颗星要回答的问题：${node.driving_question}`,
    "这颗星里要弄明白的事：",
    ...node.objectives.map((objective) => `- ${objective}`),
  ];
  if (node.lens != null) lines.push(`给${age}孩子的讲法：${node.lens}`);
  const stations = [...new Set(progress?.completed_stations ?? [])].sort((a, b) => a - b);
  if (exploration && stations.length) {
    lines.push(`舰长在动手探索「${exploration.title}」里已经做完第 ${stations.join("、")} 站，一共 ${exploration.station_count} 站。`);
  }
  if (wrong_guesses?.length) {
    lines.push(`舰长在这颗星的挑战里有过这些想法，可以顺着聊：${wrong_guesses.join("；")}`);
  }
  if (exploration && progress?.activity_completed === false) {
    lines.push(`舰长还没做完动手探索「${exploration.title}」，上面这些事要留给他自己发现。他问的正是这些结论时（比如「答案是哪个」「为什么会这样」），只给一个能动手试、能看见的线索，告诉他回到探索里看哪里、动哪里，不要直接说出结论，也先鼓励他再试一次。他问词语是什么意思、东西怎么操作，或者问别的事，直接回答。`);
  } else {
    lines.push("舰长可以直接听到这些事的完整解释。");
  }
  lines.push("舰长的问题可能和这颗星有关，也可能无关；无关的问题照样认真回答。");
  return lines.join("\n");
}

export function buildMessages({ question, age_band, context, history }) {
  const age = BAND_NAME[AGE_BAND.indexOf(age_band)] ?? "三四年级";
  let system = instructions(age);
  if (context) system += "\n\n" + contextText(context, age);
  const messages = [{ role: "system", content: system }];
  const hasText = (text) => typeof text === "string" && text.trim().length > 0;
  const rounds = (history ?? []).filter((round) => hasText(round?.q) && hasText(round?.a)).slice(-3);
  for (const { q, a } of rounds) {
    messages.push({ role: "user", content: q }, { role: "assistant", content: a });
  }
  messages.push({ role: "user", content: question });
  return messages;
}
