import { seqMap } from "../../core/seq.ts";
import { requireIntake } from "./enabled.ts";
import { deleteSituation, saveSituation, situationRuleId } from "../situations/settings.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run, dbRead } from "../../core/db.ts";
import { accessibleSpaces, OWNER, userName } from "../../core/users.ts";
import { lastSkip, mayListen, memberKnobs, observableChats, requireListen, requireObservable } from "./listen-member.ts";
import { HttpError, json, now, truncate } from "../../core/util.ts";
import { descendantIds } from "../../context/items/tree.ts";
import { getItem } from "../../context/items/store.ts";
import { findThread } from "../../kernel/agent/session/threads.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { playbookOf, readablePlaybookRow, playbookPath } from "./listen-cases.ts";
import { contextsOfChat, defaultContext, getContext, listContexts, removeContext, requireContext, saveContext, type ListenContext, type ListenKnobs } from "./listen.ts";
import { escalationsSchema } from "../situations/escalation-schema.ts";
import { guestFollowSchema } from "../../kernel/agent/prompt/guest-follow.ts";
import { conditionSchema } from "../rules/types.ts";
import { HARD_ACTIVE, HARD_PER_DAY, MAX_WINDOW_MINUTES } from "../situations/limits.ts";
import { VERDICTS } from "./watch-trial.ts";
import { markRemind, quietMessages } from "./quiet-marks.ts";
import { watchChannel } from "./channel-points.ts";
import { privateFilter } from "../../kernel/identity/visibility/private.ts";

/**
 * The web side of 「关注」(连接 → 飞书会话): the list with the default “someone looks for you”, one 关注 in
 * full (settings, what its groups are talking about, lessons, cases, memories from its groups, recent
 * handling), a group's own view, and the owner's correction of a case. The owner's own; a member with
 * 观察自己的群 has his own (listen-member.ts), and the owner reads each member's without changing them.
 */
const knobsSchema = z
  .object({
    maxActive: z.number().int().min(1).max(HARD_ACTIVE).nullable(),
    maxPerDay: z.number().int().min(1).max(HARD_PER_DAY).nullable(),
    windowMinutes: z.number().int().min(1).max(MAX_WINDOW_MINUTES).nullable(),
    instanceKey: z.enum(["chat"]).nullable(),
    endWhen: conditionSchema.nullable(),
    quietDays: z.number().int().min(1).max(365).nullable(),
    claimChat: z.boolean().nullable(),
    escalations: escalationsSchema.nullable(),
    listen: z.enum(["addressed", "relevant", "all"]).nullable(),
    pattern: z.string().max(200).nullable(),
    depth: z.enum(["answer", "investigate"]).nullable(),
    reply: z.enum(["none", "draft", "auto", "shadow"]).nullable(),
    promoteAfter: z.number().int().min(1).max(50).nullable(),
    ownerAsks: z.enum(["notify", "draft", "answer"]).nullable(),
    othersAsks: z.enum(["leave", "handle"]).nullable(),
    backlog: z.enum(["off", "24h", "72h"]).nullable(),
    strictness: z.number().min(0.5).max(0.95).nullable(),
    perDay: z.number().int().min(1).max(500).nullable(),
    meetings: z.enum(["off", "ask", "listen"]).nullable(),
    seeOthers: z.boolean().nullable(),
    batchMinutes: z.number().min(0).max(24 * 60).nullable(),
    meetingSkip: z.array(z.string().trim().min(1).max(200)).max(50).nullable(),
    assist: z.enum(["off", "suggest", "act"]).nullable(),
    prefilter: z.boolean().nullable(),
    firstLook: z.boolean().nullable(),
    teamFirstLook: z.boolean().nullable(),
    probes: z.array(z.string().trim().min(1).max(40)).max(8).nullable(),
    firstTo: z.enum(["chat", "dm", "ephemeral"]).nullable(),
    forMember: z.string().trim().min(1).max(80).nullable(),
    guest: guestFollowSchema.nullable(),
    template: z.string().trim().min(1).max(48).nullable(),
    docTemplate: z.string().trim().min(1).max(48).nullable(),
  })
  .partial();
/** A body that does not parse is the client's mistake (400), not the server's. */
function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new HttpError(400, `参数错误：${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return r.data;
}
const briefSchema = z.object({ handle: z.array(z.string().trim().min(1).max(200)).max(12), skip: z.array(z.string().trim().min(1).max(200)).max(12), valid: z.string().trim().max(600) });

async function groupNames(app: App, chats: string[]) {
  const channel = watchChannel("lark");
  return seqMap(chats, async (id) => ({
    id,
    name: await channel?.groupName(app, id) ?? id,
  }));
}

async function caseStats(app: App, c: ListenContext) {
  return (await one<{ cases: number; corrections: number; ownReplies: number; last: string | null }>(
    app.db,
    `select count(*) cases, sum(decision in ('dropped','edited','disliked') or verdict is not null) corrections, sum(owner_reply is not null) ownReplies, max(created_at) last
     from reply_samples where context_id = ?`,
    c.id,
  ))!;
}

async function view(app: App, c: ListenContext, viewer: string) {
  const t = c.conversationId ? await findThread(app, c.conversationId) : null;
  const s = await caseStats(app, c);
  return {
    ...c,
    // Whose it is; the owner reads a member's 关注 but does not change it (docs/v2/context/team-work.md 第 3 节).
    person: await userName(app, c.userId),
    readonly: c.userId !== viewer,
    ...(c.kind === "situation" ? { ruleId: situationRuleId(c.id) } : {}),
    groups: await groupNames(app, c.chats),
    // A matter's line, and whether it launched and is being watched (items/lifecycle.ts): the page says so.
    item: c.itemId ? await one<{ id: string; title: string; status: string; phase: "watching" | null; watchUntil: string | null }>(app.db, "select id, title, status, phase, watch_until watchUntil from items where id = ?", c.itemId) ?? null : null,
    summaryAt: t?.summaryAt ?? null,
    stats: { cases: s.cases ?? 0, corrections: s.corrections ?? 0, ownReplies: s.ownReplies ?? 0, lastCase: s.last },
  };
}

/** Cases of a 关注 (or of one group), newest first. */
async function casesOf(app: App, where: { contextId?: string; chatId?: string }, limit = 80) {
  const rows = await all<Record<string, unknown>>(
    app.db,
    `select id, context_id, source, chat_id, chat_name, chat_kind, asker_name, ask, draft, decision, final, reason, owner_reply, verdict, note, scene, checked, handle_run, created_at, decided_at, settled_at
     from reply_samples where ${where.contextId ? "context_id = ?" : "chat_id = ?"} order by created_at desc limit ?`,
    where.contextId ?? where.chatId!, limit,
  );
  return rows;
}

/**
 * Memories drawn from these groups' messages (their sources cited in source_refs). The owner's are stored
 * without a user (only preferences carry one). For a member's 关注: his own and the shared ones in spaces he reads.
 */
async function memoriesFrom(app: App, chats: string[], userId: string, limit = 30) {
  if (!chats.length) return [];
  const spaces = await accessibleSpaces(app, userId);
  if (spaces && !spaces.length) return [];
  const sources = (await all<{ id: string }>(app.db, `select id from sources where deleted_at is null and (${chats.map(() => "uri = ? or uri like ?").join(" or ")})`, ...chats.flatMap((c) => [`lark:${c}`, `lark:${c}@%`]))).map((r) => r.id);
  if (!sources.length) return [];
  const own = await privateFilter(app, userId, "memories");
  return all<{ id: string; kind: string; subject: string | null; content: string; created_at: string; status: string }>(
    app.db,
    `select id, kind, subject, content, created_at, status from memories where status = 'active' and (user_id is null or user_id = ?)
       ${spaces ? `and space_id in (${spaces.map(() => "?").join(",")})` : ""} and ${own.sql}
       and exists (select 1 from json_each(memories.source_refs) r where ${sources.map(() => "r.value like ?").join(" or ")}) order by created_at desc limit ?`,
    userId, ...(spaces ?? []), ...own.params, ...sources.map((id) => `src:${id}%`), limit,
  );
}

/**
 * The handling of a 关注's batches lately: runs in its conversation, with why the quiet ones said nothing.
 * An item's 关注 is mostly worked by the item's own follow (loops/flows/follow/index.ts: role item-follow reads the
 * places of the item and everything under it, private chats included) and by the takeovers that act on
 * what it found; those are its handling too, or the page of a followed item stays empty while work goes on.
 */
async function handlingOf(app: App, c: ListenContext, limit = 30) {
  const items = c.kind === "item" && c.itemId ? [c.itemId, ...await descendantIds(app, c.itemId)] : [];
  const lanes = [...(c.conversationId ? [c.conversationId] : []), ...items.map((id) => `item-follow:${id}`)];
  if (!lanes.length) return [];
  const rows = await all<{ id: string; kind: string; status: string; title: string; created_at: string; output: string | null }>(
    app.db, `select id, kind, status, title, created_at, output from runs where lane in (${lanes.map(() => "?").join(",")}) and kind in ('ask','item-follow','item-takeover') order by created_at desc limit ?`, ...lanes, limit,
  );
  return seqMap(rows, async (r) => {
    const o = json<{ prefiltered?: string; stayQuiet?: string; quiet?: boolean; answer?: string; followChanges?: string[]; followFolds?: string[] }>(r.output, {});
    if (r.kind === "item-follow") {
      const ids = (o.followChanges ?? []).slice(0, 20);
      const noted = ids.length ? await all<{ summary: string }>(app.db, `select summary from item_changes where id in (${ids.map(() => "?").join(",")}) order by at`, ...ids) : [];
      const folded = (o.followFolds ?? []).length;
      const reason = noted.length ? `记了 ${noted.length} 条变化${folded ? `，${folded} 条并进流程` : ""}：${truncate(noted.map((n) => n.summary).join("；"), 300)}` : "新消息里没有这件事的变化";
      return { id: r.id, status: r.status, title: r.title, at: r.created_at, outcome: noted.length ? "handled" : "quiet", reason };
    }
    // A takeover's last words say what it did; a batch in the 关注's conversation says why it kept quiet.
    const did = r.kind === "item-takeover" && o.stayQuiet;
    return { id: r.id, status: r.status, title: r.title, at: r.created_at, outcome: o.prefiltered ? "screened" : did ? "handled" : o.stayQuiet || o.quiet ? "quiet" : "handled", reason: o.prefiltered ?? o.stayQuiet ?? null };
  });
}

const lineNowText = async (app: App, itemId: string) => { try { return (await getItem(app, itemId)).now?.text ?? ""; } catch { return ""; } };

export function registerListenRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const owner = (req: FastifyRequest) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人可以看和改关注");
  };
  /**
   * Whose 关注 the caller may see and change (docs/v2/context/team-work.md 第 3 节): the owner his own, and every
   * member's read-only; a member with 观察自己的群 his own only (someone else's is not there for him).
   */
  const caller = async (req: FastifyRequest) => {
    const userId = who(req);
    if (userId !== OWNER) await requireListen(app, userId);
    return userId;
  };
  const readable = async (req: FastifyRequest, id: string) => {
    const userId = await caller(req);
    const c = await requireContext(app, id);
    if (userId !== OWNER && c.userId !== userId) throw new HttpError(404, `没有这个关注：${id}`);
    return { userId, c };
  };
  const writable = async (req: FastifyRequest, id: string) => {
    const r = await readable(req, id);
    if (r.c.userId !== r.userId) throw new HttpError(403, `这是${await userName(app, r.c.userId)}的关注：本人只能看，不能改`);
    return r;
  };
  /** A member's own settings: groups he may watch, a space he reads, the assistant's handling, drafts only. */
  const memberInput = async (userId: string, b: { chats?: string[]; spaceId?: string | null; spec?: string; knobs?: Partial<ListenKnobs> }, before: string[] = []) => {
    if (userId === OWNER) return;
    if (b.chats) await requireObservable(app, userId, b.chats.filter((id) => !before.includes(id)));
    if (b.spaceId && !(await accessibleSpaces(app, userId) ?? []).includes(b.spaceId)) throw new HttpError(403, `你读不了空间 ${b.spaceId}`);
    if (b.spec && b.spec !== "assistant") throw new HttpError(400, "成员的关注交给助手处理：Agent 档案是本人的");
    if (b.knobs) b.knobs = memberKnobs(b.knobs);
  };

  /**
   * A 持续跟进 rule's start, set on the rules page next to its settings: trigger, conditions and judging
   * (checked against the rule schema when saved), whether they are what “生成条件” gave unchanged, and
   * whether to compile the sentence again over conditions set by hand.
   */
  const startRule = (body: unknown) => {
    const b = parse(z.object({ trigger: z.record(z.string(), z.unknown()).optional(), conditions: z.unknown().optional(), judge: z.enum(["code", "ai", "code+ai"]).optional(), judgeWith: z.enum(["decision", "general"]).optional(), fromSentence: z.boolean().optional(), regenerate: z.boolean().optional() }), body);
    const set = b.trigger !== undefined || b.conditions !== undefined || b.judge !== undefined || b.judgeWith !== undefined;
    return { ...(set ? { rule: { trigger: b.trigger, conditions: b.conditions ?? null, judge: b.judge, judgeWith: b.judgeWith } as never } : {}), ...(b.fromSentence ? { fromSentence: true } : {}), ...(b.regenerate ? { regenerate: true } : {}) };
  };
  // Each person's own: the owner's page lists his, a member's lists his (a member's are in 设置 → 成员 for the owner).
  server.get("/api/listen", async (req) => dbRead(async () => {
    const userId = await caller(req);
    if (userId === OWNER) await defaultContext(app);
    const { kind } = parse(z.object({ kind: z.enum(["default", "place", "item", "situation"]).optional() }), req.query);
    return seqMap(await listContexts(app, { kind, userId }), (c) => view(app, c, userId));
  }));

  server.get("/api/listen/meeting-check/:source", async req => {
    const { meetingForMember } = await import("./meetings/member.ts");
    return { available: !!await meetingForMember(app, who(req), (req.params as { source: string }).source) };
  });
  server.post("/api/listen/meeting-check/:source", async req => {
    const { queueMemberMeeting } = await import("./meetings/member.ts");
    return queueMemberMeeting(app, who(req), (req.params as { source: string }).source);
  });

  // The groups a new 关注 of the caller's may read (a member's: his captured groups and the bot's groups he is in).
  server.get("/api/listen/chats", async (req) => {
    const userId = await caller(req);
    if (userId !== OWNER) return { chats: await observableChats(app, userId), skipped: await lastSkip(app, userId) };
    const chats = await watchChannel("lark")?.capturedGroups?.(app) ?? [];
    return { chats: chats.map((c) => ({ id: c.id, name: c.name || c.id, via: "capture" as const })), skipped: null };
  });

  // Before making a 关注 of these groups: the shared lines already reading them that the caller may follow
  // instead (items/shared-lines.ts sharedLinesForChats; docs/v2/context/team-work.md 5.2).
  server.get("/api/listen/shared-lines", async (req) => {
    const userId = await caller(req);
    const { chats } = parse(z.object({ chats: z.string().max(8000).optional() }), req.query);
    // None to follow while lines are off (kernel/modules/context-state.ts).
    if (!contextActive("lines")) return { lines: [] };
    const { sharedLinesForChats } = await import("../../context/items/members/shared-lines.ts");
    return { lines: await sharedLinesForChats(app, userId, (chats ?? "").split(",").map((c) => c.trim()).filter(Boolean)) };
  });

  // A member's 关注, for the owner to read in 设置 → 成员 (never to change).
  server.get("/api/members/:id/listen", async (req) => {
    owner(req);
    const id = (req.params as { id: string }).id;
    if (id === OWNER) throw new HttpError(400, "本人的关注在关注页里看");
    return { allowed: await mayListen(app, id), skipped: await lastSkip(app, id), contexts: await seqMap(await listContexts(app, { userId: id }), (c) => view(app, c, who(req))) };
  });

  // 数据页“四个入口各出了什么结论”：判成“不用管”的是哪几条，和“这条该提醒我”。
  server.get("/api/listen/quiet", async (req) => {
    owner(req);
    return quietMessages(app, who(req), parse(z.object({ entry: z.enum(["rule", "watch", "situation", "mention"]) }), req.query).entry);
  });
  server.put("/api/listen/quiet/:id", async (req) => {
    owner(req);
    return markRemind(app, who(req), (req.params as { id: string }).id, parse(z.object({ remind: z.boolean() }), req.body).remind);
  });

  server.get("/api/listen/:id", async (req) => {
    const { userId, c } = await readable(req, (req.params as { id: string }).id);
    const t = c.conversationId ? await findThread(app, c.conversationId) : null;
    const path = playbookPath(c);
    const readableSpaces = await accessibleSpaces(app, userId);
    const playbookSource = await readablePlaybookRow(app, c, userId, readableSpaces);
    return {
      context: await view(app, c, userId),
      // An item's 关注 has no summary of its own until its handler has spoken in its groups; the line's
      // current state (what the routine and the follow keep up to date) is what it is about.
      summary: t?.summary || (c.kind === "item" && c.itemId ? await lineNowText(app, c.itemId) : ""),
      playbook: { text: await playbookOf(app, c, 20000, { readable: readableSpaces, userId }), path, sourceId: playbookSource?.id ?? null, updatedAt: playbookSource?.updated_at ?? null },
      cases: await casesOf(app, { contextId: c.id }),
      memories: await memoriesFrom(app, c.chats, c.userId),
      handling: await handlingOf(app, c),
      coaching: await one<{ id: string; status: string }>(app.db, "select id, status from runs where lane = ? order by created_at desc limit 1", `listen-coach:${c.id}`) ?? null,
    };
  });

  server.post("/api/listen", async (req) => {
    const userId = await caller(req);
    const b = parse(z.object({ kind: z.enum(["place", "situation"]).optional(), recognize: z.string().max(1000).optional(), status: z.enum(["active", "paused"]).optional(), name: z.string().trim().min(1).max(80).optional(), chats: z.array(z.string()).max(200).optional(), note: z.string().max(2000).optional(), spec: z.string().optional(), spaceId: z.string().optional(), brief: briefSchema.optional(), knobs: knobsSchema.optional(), expiresAt: z.string().nullable().optional() }), req.body);
    const knobs = cleanKnobs(b.knobs);
    if (b.kind === "situation") {
      const input = { ...b, ...startRule(req.body), knobs };
      await memberInput(userId, input);
      const r = await saveSituation(app, userId, input);
      return { ...await view(app, r.context, userId), ...(r.confirmation && { pendingApproval: true }) };
    }
    if ((knobs.reply ?? "draft") !== "none" && !b.brief?.handle.length) throw new HttpError(400, "要在群里回复的关注先写要处理哪些消息（或回复方式选“只看不回”）");
    const input = { chats: b.chats, spaceId: b.spaceId, spec: b.spec, knobs };
    await memberInput(userId, input);
    const channel = watchChannel("lark");
    const c = await saveContext(app, { kind: "place", userId, name: b.name, status: b.status, chats: input.chats, note: b.note, spec: input.spec, spaceId: input.spaceId, brief: b.brief ? { ...b.brief, at: now(), confirmedAt: now() } : undefined, knobs: input.knobs, expiresAt: b.expiresAt ?? null }, async (id) => await channel?.groupName(app, id) ?? id);
    if (c.status === "active") await channel?.seedContext(app, c).catch(() => 0);
    return view(app, (await getContext(app, c.id))!, userId);
  });

  server.put("/api/listen/:id", async (req) => {
    const { userId, c } = await writable(req, (req.params as { id: string }).id);
    const b = parse(z.object({ recognize: z.string().max(1000).optional(), name: z.string().trim().min(1).max(80).optional(), chats: z.array(z.string()).max(200).optional(), note: z.string().max(2000).optional(), spec: z.string().optional(), spaceId: z.string().nullable().optional(), brief: briefSchema.optional(), knobs: knobsSchema.optional(), status: z.enum(["active", "paused"]).optional(), expiresAt: z.string().nullable().optional() }), req.body);
    if (c.kind === "situation") {
      const input = { ...b, ...startRule(req.body), id: c.id, knobs: cleanKnobs(b.knobs) };
      await memberInput(userId, input, c.chats);
      const r = await saveSituation(app, userId, input);
      return { ...await view(app, r.context, userId), ...(r.confirmation && { pendingApproval: true }),
        ...(r.conditionsKept && { conditionsKept: true }) };
    }
    const input = { chats: b.chats, spaceId: b.spaceId, spec: b.spec, knobs: cleanKnobs(b.knobs) };
    await memberInput(userId, input, c.chats);
    // The person writing the brief here is confirming it.
    const brief = b.brief ? { ...b.brief, at: c.brief?.at ?? now(), confirmedAt: now() } : undefined;
    // A matter's groups follow its items: the owner's choice is kept as added / taken out (listen-items.ts).
    const groups = input.chats && c.kind === "item" && c.itemId ? await (await import("./listen-items.ts")).itemChatsPatch(app, c.itemId, input.chats) : { chats: input.chats };
    const next = await saveContext(app, { id: c.id, kind: c.kind, name: b.name, ...groups, note: b.note, spec: input.spec, spaceId: input.spaceId, brief, knobs: input.knobs, status: b.status, expiresAt: b.expiresAt });
    return view(app, next, userId);
  });

  server.delete("/api/listen/:id", async (req) => {
    const { userId, c } = await writable(req, (req.params as { id: string }).id);
    if (c.kind === "situation") await deleteSituation(app, userId, c.id);
    else if (c.kind === "item" && c.userId !== OWNER) throw new HttpError(400, "事项的关注跟着这条线：在事项页里关");
    else await removeContext(app, c.id);
    return { ok: true };
  });

  server.post("/api/listen/:id/coach", async (req) => {
    await writable(req, (req.params as { id: string }).id);
    const { queueCoach } = await import("./listen-coach.ts");
    const r = await queueCoach(app, (req.params as { id: string }).id);
    return r ? { runId: r.id } : { queued: false, message: "已经有一次整理在排队" };
  });

  // Learn from history: the owner's past answers in these chats become this 关注's cases (read-only).
  server.post("/api/listen/:id/learn", async (req) => {
    owner(req);
    if ((await requireContext(app, (req.params as { id: string }).id)).userId !== OWNER) throw new HttpError(403, "只能从本人自己的回答里学到本人自己的关注");
    const b = parse(z.object({ chats: z.array(z.string().regex(/^oc_[\w-]+$/)).min(1).max(300), days: z.number().int().min(1).max(60).default(30) }), req.body);
    const { learnFromHistory } = await import("./listen-coach.ts");
    return learnFromHistory(app, (req.params as { id: string }).id, b);
  });

  server.get("/api/lark/chats/:id/detail", async (req) => {
    owner(req);
    const chatId = (req.params as { id: string }).id;
    const contexts = await seqMap(await contextsOfChat(app, chatId), (c) => view(app, c, who(req)));
    const paused = await seqMap((await listContexts(app)).filter((c) => c.status !== "active" && c.chats.includes(chatId)), (c) => view(app, c, who(req)));
    const [group] = await groupNames(app, [chatId]);
    return { chat: group, contexts, paused, cases: await casesOf(app, { chatId }, 50), memories: await memoriesFrom(app, [chatId], who(req)) };
  });

  // A matter's 关注 on the item page (channels/listen-items.ts).
  server.post("/api/items/:id/listen", async (req) => {
    owner(req);
    const b = parse(z.object({ on: z.boolean(), knobs: knobsSchema.optional() }), req.body);
    const { setItemListening } = await import("./listen-items.ts");
    const c = await setItemListening(app, (req.params as { id: string }).id, b.on, cleanKnobs(b.knobs));
    return c ? await view(app, c, who(req)) : { ok: true };
  });

  // A rule that watches groups with an Agent becomes a 关注 (rules/to-listen.ts).
  server.post("/api/rules/:id/to-listen", async (req) => {
    requireIntake();
    owner(req);
    const { ruleToContext } = await import("../rules/listen/to-listen.ts");
    return ruleToContext(app, (req.params as { id: string }).id);
  });

  // A case of the caller's own 关注 (a member marks his own; the owner reads a member's without marking).
  server.put("/api/cases/:id", async (req) => {
    const userId = await caller(req);
    const id = (req.params as { id: string }).id;
    const ctx = await one<{ id: string | null }>(app.db, "select context_id id from reply_samples where id = ?", id);
    if (!ctx) throw new HttpError(404, "没有这个案例");
    const of = ctx.id ? await getContext(app, ctx.id) : null;
    if ((of?.userId ?? OWNER) !== userId) throw new HttpError(userId === OWNER ? 403 : 404, userId === OWNER ? "这是成员的关注的案例：本人只能看" : "没有这个案例");
    const b = parse(z.object({ verdict: z.enum(Object.keys(VERDICTS) as [keyof typeof VERDICTS, ...(keyof typeof VERDICTS)[]]).nullable(), note: z.string().max(1000).optional() }), req.body);
    const r = await run(app.db, "update reply_samples set verdict = ?, note = ?, decided_at = coalesce(decided_at, ?) where id = ?", b.verdict, b.note?.trim() || null, now(), id);
    if (!r.changes) throw new HttpError(404, "没有这个案例");
    return one(app.db, "select id, verdict, note from reply_samples where id = ?", id);
  });
}

/**
 * The web form's knobs: null clears a setting back to its default. Choosing how replies go ends a
 * trial of direct replies (`wantsAuto`), as setting it through the assistant's tool does; otherwise a
 * 关注 set back to drafts on the web kept asking to go direct.
 */
function cleanKnobs(k: z.infer<typeof knobsSchema> | undefined): Partial<ListenKnobs> {
  if (!k) return {};
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(k)) out[key] = v === null ? undefined : v;
  if ("reply" in k) out.wantsAuto = undefined;
  return out as Partial<ListenKnobs>;
}
