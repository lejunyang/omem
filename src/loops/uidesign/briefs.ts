/**
 * The design assistant's briefs (docs/v2/loops/ui-design.md §5): what someone asked about an interface, what
 * the assistant found out, and whether the spec already covers it. One `uidesign_brief` call keeps one
 * row and puts one card in front of the designer — the person the run works for (the member a rule
 * switched to with `runAsFor: member`, else the run's own person):
 *
 * - `yes`: the spec covers it; the assistant may answer in the group. The designer gets a notice with
 *   one button, “不对，我来看” (overturned).
 * - `choice`: the spec covers it but there are two to four ways; the designer picks one on the card.
 * - `no`: not covered (a new component, a new look): the designer gets the brief and replies.
 *
 * The card is an ordinary ask (asks.ts) with a host handler: it reaches the designer privately, the web
 * answers it too, and the answer goes back into the conversation the run works in (a 持续跟进's round),
 * where the assistant takes it to the group. The row keeps what the data page will count: `covered`,
 * the time from the question to the brief, and whether the designer overturned it.
 */
import { seqFlatMap } from "../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { accessibleSpaces, OWNER, userName } from "../../core/users.ts";
import { HttpError, newId, now, truncate } from "../../core/util.ts";
import { cancelAsk, conversationOfRun, createAsk, registerAskHandler, type Ask, type AskOption } from "../../kernel/asks/asks.ts";
import { localOnlyUrl, type ViewComponent } from "../../kernel/asks/ui-blocks.ts";

export type BriefCovered = "yes" | "choice" | "no";
/**
 * answered: covered, the assistant answers per the spec (the notice stays open for “不对，我来看”);
 * waiting: the designer has a choice or a brief to answer; decided: they picked or replied;
 * overturned: they said the covered answer is wrong; replaced: a newer brief of the same title took its place.
 */
export type BriefStatus = "answered" | "waiting" | "decided" | "overturned" | "replaced";
export type BriefOption = { label: string; note?: string; proto?: string; image?: string };
export type UiBrief = {
  id: string;
  spaceId: string;
  runId: string | null;
  conversationId: string | null;
  chatId: string | null;
  askedBy: string;
  itemId: string | null;
  /** Who decides: the member the run works for, or the run's own person. */
  designer: string;
  /** The run's own person (the owner for a rule's run): answers come back into their conversation. */
  requester: string;
  title: string;
  covered: BriefCovered;
  pattern: string | null;
  decide: string | null;
  answer: string | null;
  background: string;
  flow: string;
  states: string[];
  options: BriefOption[];
  status: BriefStatus;
  askId: string | null;
  overturned: boolean;
  decision: string | null;
  askedAt: string | null;
  leadMs: number | null;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
};

type Row = {
  id: string; space_id: string; run_id: string | null; conversation_id: string | null; chat_id: string | null; asked_by: string; item_id: string | null;
  designer: string; requester: string; title: string; covered: BriefCovered; pattern: string | null; decide: string | null; body: string; status: BriefStatus;
  ask_id: string | null; overturned: number; decision: string | null; asked_at: string | null; lead_ms: number | null; created_at: string; updated_at: string; decided_at: string | null;
};
type Body = { background: string; flow: string; states: string[]; options: BriefOption[]; answer?: string };

function toBrief(r: Row): UiBrief {
  const body = JSON.parse(r.body) as Body;
  return {
    id: r.id, spaceId: r.space_id, runId: r.run_id, conversationId: r.conversation_id, chatId: r.chat_id, askedBy: r.asked_by, itemId: r.item_id,
    designer: r.designer, requester: r.requester, title: r.title, covered: r.covered, pattern: r.pattern, decide: r.decide, answer: body.answer ?? null,
    background: body.background, flow: body.flow, states: body.states ?? [], options: body.options ?? [],
    status: r.status, askId: r.ask_id, overturned: !!r.overturned, decision: r.decision, askedAt: r.asked_at, leadMs: r.lead_ms,
    createdAt: r.created_at, updatedAt: r.updated_at, decidedAt: r.decided_at,
  };
}

const link = z.string().trim().max(2000).regex(/^https?:\/\//i, "只能是 http(s) 地址").refine((u) => !localOnlyUrl(u), "这是只有这台机器能打开的地址，设计同学打不开");
export const briefArgs = z.object({
  title: z.string().trim().min(1).max(120).describe("这件事的标题，一句话（“退款详情页加一个撤回入口”）"),
  askedBy: z.string().trim().min(1).max(80).describe("在群里提问的人（名字）"),
  chat: z.string().trim().max(100).optional().describe("提问所在的群（chat_id）；持续跟进里不填，用这一次绑定的群"),
  item_id: z.string().trim().max(80).optional().describe("关联的事项；持续跟进里不填，用这一次的事项"),
  background: z.string().trim().min(1).max(3000).describe("用在哪个页面的哪一步、为什么要、数据从哪来、什么时候要"),
  flow: z.string().trim().min(1).max(3000).describe("前后链路：从哪进来、什么操作触发、之后去哪"),
  states: z.array(z.string().trim().min(1).max(200)).max(20).default([]).describe("涉及的状态（空、加载、出错、超长、无权限、不同身份…）和要用的文案"),
  covered: z.enum(["yes", "choice", "no"]).describe("yes：规范覆盖、没有要选的；choice：规范覆盖但有两三种合理做法；no：规范没覆盖，或涉及新组件、新视觉"),
  pattern: z.string().trim().max(120).optional().describe("规范里对应的页面模式（有就写）"),
  answer: z.string().trim().max(3000).optional().describe("covered=yes 时必填：照规范给出的做法（用哪个模式、哪些组件），也就是你会在群里答的内容"),
  decide: z.string().trim().max(300).optional().describe("covered=choice / no 时必填：要设计同学定的那一点，一句话"),
  options: z.array(z.object({
    label: z.string().trim().min(1).max(40).describe("做法的名字，按钮上的字"),
    note: z.string().trim().max(500).optional().describe("这种做法是什么、好处和代价，一两句"),
    proto: link.optional().describe("原型或示意的链接"),
    image: link.optional().describe("示意图的地址"),
  })).max(4).optional().describe("covered=choice 时给两到四种做法，你推荐的放第一个"),
  prototype_in: z.string().trim().min(1).max(100).optional().describe("covered=choice 时可填：业务仓库的空间 id。填了就在这个仓库里把几种做法并排做成一个原型，做好后设计同学的卡片换成带预览链接和截图的，他选定后原型收敛成那一种。几种做法要看了页面才好比较时填；只是文案怎么写、或规范里已有现成示意时不填"),
});
export type BriefArgs = z.infer<typeof briefArgs>;

/** What the tool call knows of its run: whose run, whom it works for, where. */
export type BriefCall = { app: App; runId: string; requester: string; designer: string; spaceId: string; /** `prototype_in` as a space the run may work in (checked by the tool). */ protoRepo?: string };

/** Keep one brief and put its card in front of the designer. */
export async function submitBrief(call: BriefCall, a: BriefArgs) {
  const { app, runId, requester, designer, spaceId } = call;
  if (a.covered === "yes" && !a.answer) throw new HttpError(400, "covered=yes 时写 answer：照规范给出的做法");
  if (a.covered !== "yes" && !a.decide) throw new HttpError(400, "covered=choice / no 时写 decide：要设计同学定的那一点");
  if (a.covered === "choice" && (a.options?.length ?? 0) < 2) throw new HttpError(400, "covered=choice 时给两到四种做法（options）");
  if (a.covered !== "choice" && a.options?.length) throw new HttpError(400, "只有 covered=choice 时给 options");
  if (a.covered !== "choice" && a.prototype_in) throw new HttpError(400, "只有 covered=choice 时填 prototype_in：有几种做法才并排做原型");
  if (a.options && new Set(a.options.map((o) => o.label)).size !== a.options.length) throw new HttpError(400, "options 里做法的名字不能重复");
  const { situationOfRun } = await import("../situations/chat.ts");
  const situation = await situationOfRun(app, runId, requester);
  const conversationId = await conversationOfRun(app, runId);
  const runAt = (await one<{ created_at: string }>(app.db, "select created_at from runs where id = ?", runId))?.created_at ?? null;
  const askedAt = situation?.startedAt ?? runAt;
  const at = now();
  const leadMs = askedAt ? Math.max(0, Date.parse(at) - Date.parse(askedAt)) : null;
  const id = newId("udb");
  const body: Body = { background: a.background, flow: a.flow, states: a.states, options: a.options ?? [], ...(a.answer ? { answer: a.answer } : {}) };
  const status: BriefStatus = a.covered === "yes" ? "answered" : "waiting";
  await run(app.db, `insert into uidesign_briefs(id,space_id,run_id,conversation_id,chat_id,asked_by,item_id,designer,requester,title,covered,pattern,decide,body,status,ask_id,overturned,decision,asked_at,lead_ms,created_at,updated_at,decided_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,null,0,null,?,?,?,?,null)`,
    id, spaceId, runId, conversationId, a.chat ?? situation?.chatId ?? null, a.askedBy, a.item_id ?? situation?.itemId ?? null, designer, requester,
    a.title, a.covered, a.pattern ?? null, a.decide ?? null, JSON.stringify(body), status, askedAt, leadMs, at, at);
  // A brief handed in again for the same thing (corrected, more found out) takes the old one's place.
  if (conversationId) {
    for (const old of await all<{ id: string; ask_id: string | null }>(app.db, "select id, ask_id from uidesign_briefs where conversation_id = ? and title = ? and id != ? and status in ('answered','waiting') limit 20", conversationId, a.title, id)) {
      await run(app.db, "update uidesign_briefs set status = 'replaced', updated_at = ? where id = ?", at, old.id);
      if (old.ask_id) await cancelAsk(app, old.ask_id, "助手交了新的简报");
    }
  }
  const brief = await getBrief(app, id);
  const ask = await createAsk(app, {
    runId, conversationId, userId: designer, ...card(brief), allowText: true,
    context: { handler: HANDLER, briefId: id, ...(designer !== requester ? { askedBy: requester, toName: await userName(app, designer) } : {}) },
  });
  await run(app.db, "update uidesign_briefs set ask_id = ? where id = ?", ask.id, id);
  const who = designer === OWNER ? "本人" : await userName(app, designer);
  // The ways made side by side in the repository (protos.ts): the card is replaced once they can be opened.
  let proto = "";
  if (call.protoRepo) {
    try {
      const { startProto } = await import("./protos/index.ts");
      const started = await startProto(app, { userId: requester, repoSpace: call.protoRepo, title: a.title, brief: id, conversationId: null });
      proto = `\n几种做法的原型已经发起（${started.proto.id}，运行 ${started.runId}）：做好后${who}的卡片会换成带预览链接和截图的，这个会话会收到一条 [原型] 开头的消息；${who}选定后原型自动收敛成那一种。`;
    } catch (e) {
      proto = `\n几种做法的原型没发起：${(e as Error).message}\n简报照常交了，${who}按文字选。`;
    }
  }
  if (proto) return `简报 ${id} 已交给${who}（带选项的卡片）。先别替设计同学在群里答结论，可以告诉${a.askedBy}已经交给设计同学；${who}选了或回复后，结果会回到这个会话，你再到群里答复。${proto}`;
  return a.covered === "yes"
    ? `简报 ${id} 已记下，并知会了${who}（卡片上有“不对，我来看”）。规范已经覆盖：可以按 answer 在群里答复${a.askedBy}；${who}点了“不对，我来看”时会回到这个会话，那时先停下，在群里说设计同学会亲自看。`
    : `简报 ${id} 已交给${who}（${a.covered === "choice" ? "带选项的卡片" : "要他定的简报"}）。先别替设计同学在群里答结论，可以告诉${a.askedBy}已经交给设计同学；${who}选了或回复后，结果会回到这个会话，你再到群里答复。`;
}

const HANDLER = "uidesign-brief";

/** The card the designer gets, by what the assistant judged. */
function card(b: UiBrief): { question: string; options: AskOption[]; ui: { view: ViewComponent[] } } {
  const context: ViewComponent[] = [
    { type: "fields", items: [{ label: "提问的人", value: truncate(b.askedBy, 200) }, ...(b.pattern ? [{ label: "规范里的模式", value: truncate(b.pattern, 200) }] : [])] },
    { type: "markdown", text: `**背景**\n${b.background}` },
    { type: "markdown", text: `**链路**\n${b.flow}` },
    ...(b.states.length ? [{ type: "list" as const, title: "涉及的状态", items: b.states.map((s) => ({ title: truncate(s, 200) })) }] : []),
  ];
  if (b.covered === "yes") return {
    question: `「${b.title}」规范已经覆盖，助手会这样答复${b.askedBy}。不对的话点“不对，我来看”，助手会先停下等你。`,
    options: [{ label: "不对，我来看", style: "default" }],
    ui: { view: [{ type: "callout", tone: "info", title: "助手准备的答复", text: b.answer ?? "" }, ...context] },
  };
  if (b.covered === "choice") return {
    question: `「${b.title}」有 ${b.options.length} 种合理做法，请选一种：${b.decide}${b.options.some((o) => o.proto) ? "\n几种做法已经做成原型，点开每一项看实际页面。" : ""}`,
    options: b.options.map((o) => ({ label: o.label })),
    ui: { view: [
      { type: "list", title: "可选的做法", items: b.options.map((o) => ({ title: o.label, ...(o.note ? { text: o.note } : {}), ...(o.proto ? { url: o.proto } : {}) })) },
      ...b.options.filter((o) => o.image).slice(0, 4).map((o) => ({ type: "image" as const, url: o.image!, caption: o.label })),
      ...context,
    ] },
  };
  return {
    question: `「${b.title}」要你定：${b.decide}\n规范里没有现成的做法，助手只整理了背景，没有给做法。直接回复你的决定。`,
    options: [],
    ui: { view: context },
  };
}

export async function getBrief(app: App, id: string): Promise<UiBrief> {
  const r = await one<Row>(app.db, "select * from uidesign_briefs where id = ?", id);
  if (!r) throw new HttpError(404, `没有这份简报：${id}`);
  return toBrief(r);
}

/** For the web (and later the data page): a person's readable spaces only. */
export async function listBriefs(app: App, userId: string, opts: { spaceId?: string; status?: BriefStatus; limit?: number } = {}): Promise<UiBrief[]> {
  const spaces = await accessibleSpaces(app, userId);
  if (opts.spaceId && spaces && !spaces.includes(opts.spaceId)) throw new HttpError(403, "不能看这个空间");
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const status = opts.status ?? null;
  const inSpace = (spaceId: string) => all<Row>(app.db,
    "select * from uidesign_briefs where space_id = ? and (? is null or status = ?) order by created_at desc limit ?", spaceId, status, status, limit);
  // The owner reads every space; a member's spaces one at a time (each by its index), newest first overall.
  const rows = opts.spaceId ? await inSpace(opts.spaceId)
    : spaces ? (await seqFlatMap(spaces, inSpace)).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit)
    : await all<Row>(app.db, "select * from uidesign_briefs where (? is null or status = ?) order by created_at desc limit ?", status, status, limit);
  return rows.map(toBrief);
}

export async function readBrief(app: App, userId: string, id: string): Promise<UiBrief> {
  const b = await getBrief(app, id);
  const spaces = await accessibleSpaces(app, userId);
  if (spaces && !spaces.includes(b.spaceId)) throw new HttpError(404, `没有这份简报：${id}`);
  return b;
}

/** The ways a brief still waits on a choice between, by label (what a prototype's scenes name); null otherwise. */
export async function waitingOptions(app: App, id: string): Promise<string[] | null> {
  const r = await one<Row>(app.db, "select * from uidesign_briefs where id = ?", id);
  if (!r || r.covered !== "choice" || r.status !== "waiting") return null;
  return toBrief(r).options.map((o) => o.label);
}

/** Into the conversation the brief came from: a 持续跟进's round (not screened out), else that conversation, else a notice. */
async function tellRound(app: App, b: UiBrief, text: string, title: string) {
  if (!b.conversationId) {
    const { notify } = await import("../../kernel/asks/notify.ts");
    await notify(app, { userId: b.requester, title, body: text, link: b.runId ? `#/runs/${b.runId}` : null });
    return;
  }
  const { instanceOfThread, deliverSituation } = await import("../situations/instances.ts");
  const i = await instanceOfThread(app, b.conversationId);
  if (i && i.status === "active") {
    const { getContext } = await import("../intake/listen.ts");
    const c = await getContext(app, i.contextId);
    if (c && await deliverSituation(app, i, c, text, { attended: true, ...(i.chatId ? { chatId: i.chatId } : {}) })) return;
  }
  const { receive } = await import("../../kernel/agent/session/inbox.ts");
  await receive(app, { conversationId: b.conversationId, text, userId: b.requester, fromAsk: true });
}

/**
 * A prototype made of a waiting brief handed in a version with its ways side by side (protos.ts): each
 * option gets the link of its first scene that opens and a screenshot, the designer's card is replaced
 * by one that carries them, and the round is told (the assistant may say so in the group; it does not pick).
 */
export async function protoOptionsReady(app: App, p: { id: string; title: string; briefId: string | null }, v: { seq: number; scenes: { option?: string; title?: string; name: string; url: string | null; opened: boolean | null; shot?: { url: string } | null }[] }) {
  const r = p.briefId ? await one<Row>(app.db, "select * from uidesign_briefs where id = ?", p.briefId) : null;
  if (!r || r.covered !== "choice" || r.status !== "waiting") return;
  const before = toBrief(r);
  const options = before.options.map((o) => {
    const mine = v.scenes.filter((s) => s.option === o.label);
    const open = mine.find((s) => s.url && s.opened !== false);
    const shot = mine.find((s) => s.shot)?.shot;
    return { ...o, ...(open?.url ? { proto: open.url } : {}), ...(shot ? { image: shot.url } : {}) };
  });
  const made = options.filter((o, i) => o.proto !== before.options[i].proto || o.image !== before.options[i].image);
  if (!made.length) return;
  const at = now();
  await run(app.db, "update uidesign_briefs set body = ?, updated_at = ? where id = ?", JSON.stringify({ ...(JSON.parse(r.body) as Body), options }), at, r.id);
  const b = await getBrief(app, r.id);
  if (r.ask_id) await cancelAsk(app, r.ask_id, "几种做法的原型做好了，换成带预览的卡片");
  const ask = await createAsk(app, {
    runId: b.runId, conversationId: b.conversationId, userId: b.designer, ...card(b), allowText: true,
    context: { handler: HANDLER, briefId: b.id, ...(b.designer !== b.requester ? { askedBy: b.requester, toName: await userName(app, b.designer) } : {}) },
  });
  await run(app.db, "update uidesign_briefs set ask_id = ? where id = ?", ask.id, b.id);
  const who = b.designer === OWNER ? "本人" : await userName(app, b.designer);
  const lines = options.map((o) => `- ${o.label}${o.proto ? `：${o.proto}` : "：这一种没做出能打开的场景"}`);
  await tellRound(app, b, [
    `[原型] 简报「${b.title}」的 ${options.length} 种做法已经并排做成原型（${p.id} 第 ${v.seq} 版）：`,
    lines.join("\n"),
    `${who}的卡片已经换成带预览链接和截图的，等他选。可以在群里告诉${b.askedBy}原型做好了、在等设计同学选（链接要登录 omem、能看这个仓库空间才打得开）；不要替设计同学选，也不要说哪一种更好。`,
  ].join("\n"), `「${truncate(b.title, 40)}」的几种做法做成原型了`);
}

/**
 * The designer picked: a prototype of this brief that still shows its ways side by side is narrowed to
 * the one picked by its prototyper (a new version, which is then confirmed). A word on what happened.
 */
async function narrowProto(app: App, b: UiBrief, decision: string | null): Promise<string> {
  if (b.covered !== "choice" || !decision) return "";
  const { getProto, protoVersions, versionOptions, continueProto } = await import("./protos/index.ts");
  const row = await one<{ id: string }>(app.db, "select id from uidesign_protos where brief_id = ? and status in ('drafting','review') order by created_at desc limit 1", b.id);
  if (!row) return "";
  const p = await getProto(app, row.id);
  const latest = (await protoVersions(app, p.id)).find((v) => v.seq === p.version);
  if (latest && !versionOptions(latest).length) return "";
  const who = b.designer === OWNER ? "本人" : await userName(app, b.designer);
  try {
    await continueProto(app, b.designer, p.id, `设计同学${who}定了：${decision}\n把原型收敛成这一种：去掉其余做法的代码和切做法的地址参数，场景只留这一种的（不用再写 option），把它该有的状态补全，再交一版给设计同学确认。`);
    return `\n原型 ${p.id} 会按这个选择收敛成一种，做好后${who}会收到“确认这一版”的卡片。`;
  } catch (e) {
    return `\n原型 ${p.id} 还没能按这个选择收敛（${(e as Error).message}）：等处理者交了这一版，请本人或设计同学在原型页让它只留选定的那一种。`;
  }
}

/** What the designer said, as the assistant reads it in its conversation. */
async function answerText(app: App, b: UiBrief, ask: Ask) {
  const who = b.designer === OWNER ? "本人" : await userName(app, b.designer);
  const said = ask.answer?.trim() || "（没有写字）";
  if (b.covered === "yes") return `[设计同学] ${who}对简报「${b.title}」点了“不对，我来看”：${said}\n规范的答复先不要发；在群里告诉${b.askedBy}设计同学会亲自看，等${who}的结论再答。`;
  if (b.covered === "choice") return `[设计同学] ${who}对简报「${b.title}」选了：${said}\n按这个结论在群里答复${b.askedBy}，把结论记到事项。`;
  return `[设计同学] ${who}对简报「${b.title}」的决定：${said}\n按这个决定在群里答复${b.askedBy}，把结论记到事项；同类决定第二次出现时，提议写进页面模式。`;
}

registerAskHandler(HANDLER, async (app, ask, context) => {
  const r = await one<Row>(app.db, "select * from uidesign_briefs where id = ?", String(context.briefId));
  if (!r || r.ask_id !== ask.id || ask.status !== "answered") return;
  const b = toBrief(r);
  const at = now();
  const decision = ask.answer?.trim() || null;
  if (b.covered === "yes") await run(app.db, "update uidesign_briefs set status = 'overturned', overturned = 1, decision = ?, decided_at = ?, updated_at = ? where id = ?", decision, at, at, b.id);
  else await run(app.db, "update uidesign_briefs set status = 'decided', decision = ?, decided_at = ?, updated_at = ? where id = ?", decision, at, at, b.id);
  const text = await answerText(app, b, ask) + await narrowProto(app, b, decision);
  // A 持续跟进's round: into that round, not screened out (situations/instances.ts deliverSituation).
  await tellRound(app, b, text, `设计同学回复了「${truncate(b.title, 40)}」`);
}, (_app, ask, _context, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有收到简报的设计同学能回答");
});
