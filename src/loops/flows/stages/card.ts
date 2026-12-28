import type { App } from "../../../core/app.ts";
import { HttpError, webLink } from "../../../core/util.ts";
import type { Ask } from "../../../kernel/asks/asks.ts";
import type { Item } from "../../../context/items/store.ts";
import type { AskUi, Tone, ViewComponent } from "../../../kernel/asks/ui-blocks.ts";
import type { StageChoice, StageLink } from "../store.ts";

export type StageCard = {
  title: string;
  itemTitle: string;
  flowUrl: string;
  discussUrl: string;
  /** A label of "" is text that brings its own headings, shown as it is. */
  sections: { label: string; text: string }[];
  textAction: string;
  /** The underlying question owns the buttons. The flow only projects them to its recipient. */
  linked?: boolean;
  links?: { label: string; url: string }[];
  /** The carrier's options on a blocked stage, in button order: what each button of the card means. */
  choices?: StageChoice[];
};

export const stageCardLabels = { resume: "让助手接着做", verify: "重新核对结果", handled: "我已处理，继续", hold: "先不处理", text: "按这句话处理", discuss: "在对话里讨论" };

export function stageCard(app: App, item: Item, stage: { id: string; name: string }, kind: string,
  parts: { current?: string; before?: string; result?: string; problem?: string; plan?: string; next?: string; evidence?: string; textAction?: string; choices?: StageChoice[]; links?: StageLink[] }): StageCard {
  const status = kind === "owner-turn" || kind === "owner" || kind === "person" ? "到你了" : kind === "blocked" ? "卡住了" : kind === "gate" || kind === "when" ? "等你确认开始" : kind === "done" ? "等你确认做完" : "需要你";
  const title = `「${stage.name}」${status}`;
  const sections = ([["现在", parts.current], ["前面", parts.before], ["结果", parts.result],
    [kind === "owner-turn" || kind === "person" ? "这一段要做什么" : kind === "blocked" ? "卡点" : kind === "gate" ? "为什么问你" : "要你定的事", parts.problem],
    [kind === "blocked" ? "建议的做法" : "这一段做什么", parts.plan], ["接下来", parts.next], ["依据", parts.evidence]] as [string, string | undefined][])
    .flatMap(([label, text]) => text?.trim() ? [{ label, text }] : []);
  return { title, itemTitle: item.title, flowUrl: webLink(app, `#/items/${item.id}/flow?stage=${encodeURIComponent(stage.id)}`),
    discussUrl: webLink(app, `#/ask?${new URLSearchParams({ space: item.spaceId, draft: `关于事项「${item.title}」（${item.id}）流程里的${title}\n\n` })}`),
    sections: distinctLabels(sections), textAction: parts.textAction ?? stageCardLabels.text, ...parts.choices?.length ? { choices: parts.choices } : {}, ...(parts.links?.length && { links: parts.links }) };
}

/** The bold or `#` headings a text opens its lines with ("**现在**", "**依据**：", "## 做法"). */
export function ownHeadings(text: string) {
  return new Set([...text.matchAll(/^[ \t]*(?:#{1,6}[ \t]+)?\*\*([^*\n]{1,12}?)[：:]?\*\*|^[ \t]*#{1,6}[ \t]+([^\n#]{1,12}?)[ \t]*[：:]?[ \t]*$/gm)]
    .map(m => (m[1] ?? m[2]).trim()).filter(Boolean));
}
/** The host's label for a section, when the text the carrier wrote already uses that word as a heading. */
const OTHER_LABEL: Record<string, string> = { 依据: "原文与运行", 卡点: "等你定的", 结果: "交的结果", 建议的做法: "原来的安排", 前面: "前面几段", 接下来: "之后", 这一段做什么: "这一段的安排" };
/**
 * Each label once. What a stage's carrier wrote keeps its own bold headings ("现在", "问题", "依据"):
 * such a text is not wrapped in the host's "现在" again, and a host label the text already uses as a
 * heading says where it comes from instead ("依据" → "原文与运行").
 */
export function distinctLabels(sections: { label: string; text: string }[]) {
  const used = new Set(sections.flatMap(({ text }) => [...ownHeadings(text)]));
  return sections.map(({ label, text }) =>
    label === "现在" && ownHeadings(text).size ? { label: "", text }
    : used.has(label) && OTHER_LABEL[label] && !used.has(OTHER_LABEL[label]) ? { label: OTHER_LABEL[label], text }
    : { label, text });
}

export function stageChoices(input: StageChoice[]) {
  const choices = input.map(c => ({ label: c.label.trim(), ...c.detail?.trim() ? { detail: c.detail.trim() } : {}, ...c.recommended ? { recommended: true } : {} }));
  if (!choices.length || choices.length > 4) throw new HttpError(400, "choices 给 1 到 4 个做法");
  if (choices.filter(c => c.recommended).length > 1) throw new HttpError(400, "choices 里最多一个 recommended");
  const fixed = new Set<string>([...Object.values(stageCardLabels), "把草稿发到群里"]);
  if (new Set(choices.map(c => c.label)).size < choices.length || choices.some(c => !c.label || fixed.has(c.label) || c.label.endsWith("（推荐）"))) throw new HttpError(400, "choices 的 label 各不相同，不用卡片自带的按钮名，推荐的用 recommended 标，不写在 label 里");
  return [...choices.filter(c => c.recommended), ...choices.filter(c => !c.recommended)];
}

/** A choice as its button reads: the recommended one says so. */
export const choiceLabel = (choice: StageChoice) => choice.recommended ? `${choice.label}（推荐）` : choice.label;
/** The owner's pick, as the instruction the stage resumes with and the line its log keeps. */
export function choiceDecision(choice: StageChoice, extra = "") {
  return [`本人选了「${choice.label}」${choice.detail ? `：${choice.detail.replace(/[。.；;]+$/, "")}` : ""}。按这个做法接着做，不用再问本人选哪个。`, extra && `本人补充：${extra}`].filter(Boolean).join("\n\n");
}
/** The "卡点" of a card whose options are its buttons: what is asked, and each option's detail once. */
export function choicesProblem(choices: StageChoice[]) {
  if (choices.length === 1) return choices[0].detail || `可以交给助手：${choices[0].label}`;
  const details = choices.filter(c => c.detail);
  return details.length ? ["选一个做法：", ...choices.map(c => `- **${choiceLabel(c)}**${c.detail ? `：${c.detail}` : ""}`)].join("\n") : "选一个做法（下面的按钮）";
}

/** The section that says what is asked of the person, by the stage's state: set off as a callout. */
const ASKED = new Set(["这一段要做什么", "卡点", "等你定的", "为什么问你", "要你定的事"]);
/** The host's evidence links, under either of their labels. */
const EVIDENCE = new Set(["依据", "原文与运行"]);
const STATUS_TONE: Record<string, Tone> = { 卡住了: "danger", 到你了: "warning", 等你确认开始: "info", 等你确认做完: "success" };
/** Supporting evidence is folded once the card is long or the evidence itself is. */
const LONG = 1200;

/**
 * A stage card as the host's card layout (shared by Feishu and the web): the stage as the title, the
 * item under it, the state as a tag; what is asked set off, the evidence folded, the item's flow as a
 * button. Read off the stored card, so cards asked before this layout look the same.
 */
export function stageCardUi(card: StageCard): AskUi {
  const m = /^「(.+)」(.+)$/.exec(card.title);
  const status = m?.[2] ?? "需要你";
  const tone = STATUS_TONE[status] ?? "warning";
  // Cards stored before labels were kept distinct read the same way.
  const sections = distinctLabels(card.sections);
  const total = sections.reduce((n, s) => n + s.text.length, 0);
  const view: ViewComponent[] = sections.map(({ label, text }): ViewComponent =>
    ASKED.has(label) ? { type: "callout", tone: label === "为什么问你" || label === "这一段要做什么" ? "info" : "warning", title: label, text: text.slice(0, 2000) }
    : EVIDENCE.has(label) && (total > LONG || text.length > 400) ? { type: "fold", title: label, text: text.slice(0, 6000) }
    // A hard line break: the label right above its text in Feishu and on the web alike.
    : { type: "markdown", text: (label ? `**${label}**  \n${text}` : text).slice(0, 6000) });
  return {
    head: { title: m ? `「${m[1]}」` : card.title, subtitle: card.itemTitle, tag: { text: status, tone } },
    body: "",
    ...(view.length ? { view } : {}),
    links: [...(card.links ?? []).slice(0, 4).map(({ label, url }) => ({ text: label, url })), { text: "事项流程页", url: card.flowUrl }, { text: stageCardLabels.discuss, url: card.discussUrl }].filter((l) => /^https?:/.test(l.url)),
  };
}

export function stageCardText(card: StageCard) {
  return [`**${card.title}**`, `事项：${card.itemTitle}　[事项流程页](${card.flowUrl})`,
    ...distinctLabels(card.sections).map(({ label, text }) => label ? `**${label}**\n${text}` : text)].join("\n\n");
}

export function flowEvidenceLinks(app: App, itemId: string, evidence: string[]) {
  return [...new Set(evidence.map(ref => /^(src|msg):/.test(ref) ? `[看原文](${ref})` : ref.startsWith("object:") ? `[看事项上的对象](${webLink(app, `#/work/${itemId}`)})` : ref.startsWith("design:") ? `[看方案](${webLink(app, `#/design/${ref.slice(7)}`)})` : `[看运行](${webLink(app, `#/runs/${ref.replace(/^(run:|code-work:)/, "")}`)})`))].join("　");
}

export function stageCardActions(ask: Ask) {
  return { options: ask.options.map(({ label }, choice) => ({ label, choice })), textAction: ask.allowText ? ask.stageCard?.textAction : undefined };
}

export function appendCardEvidence(card: StageCard, text: string): StageCard {
  const evidence = card.sections.find(section => EVIDENCE.has(section.label));
  return { ...card, sections: [...card.sections.filter(section => section !== evidence), { label: evidence?.label ?? "依据", text: [evidence?.text, text].filter(Boolean).join("\n\n") }] };
}
