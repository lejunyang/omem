import type { App } from "../../../../core/app.ts";
import { all, one, run } from "../../../../core/db.ts";
import { readableSourceIds } from "../../../identity/visibility.ts";
import { hiddenPrivate } from "../../../identity/visibility/private.ts";
import { spacesWithCapability } from "../../../identity/capabilities.ts";
import { OWNER } from "../../../../core/users.ts";
import { HttpError, json, newId, now, truncate, webLink } from "../../../../core/util.ts";
import type { HostTool } from "../../../../agents/tools.ts";
import type { ToolContext } from "../../../tools/context.ts";
import { extensions } from "../../extension-points.ts";
import { pluginStore } from "../store.ts";
import { emitPluginSignal } from "./signals.ts";
import type { BlockStatus, PluginBlock, PluginBlockState, PluginContext, PluginSettings } from "../types.ts";

/**
 * Content blocks (docs/v2/plugins.md): what a plugin's agent puts in front of the owner on the
 * plugin's page — a batch of questions, a form. The agent hands one in with a tool whose schema
 * the plugin declares; the stored block keeps everything (answers too), the page gets the
 * public view. The owner submits the whole block at once; the plugin grades what it can and the
 * result becomes the next message in the same session.
 */
type Row = { id: string; plugin: string; kind: string; conversation_id: string; run_id: string | null; user_id: string; data: string; status: BlockStatus; answers: string | null; result: string | null; created_at: string; submitted_at: string | null };

/** What the host knows about one plugin that block handling needs (src/kernel/modules/plugins/registry.ts). */
export type PluginEnv = {
  id: string;
  /** The plugin's own block of this kind. */
  def(kind: string): PluginBlock | undefined;
  settings(app: App, userId: string): PluginSettings | Promise<PluginSettings>;
  /** Save some of a user's values (validated against the manifest's fields); absent where a plugin has no settings to save. */
  saveSettings?(app: App, userId: string, patch: Record<string, unknown>): PluginSettings | Promise<PluginSettings>;
  /** Where a block handed in outside a plugin session goes: a new session with this agent. */
  sessionFor(spec: string | undefined): { agent: string; spaceId: string } | null;
  title: string;
  spaceId?: string;
  sourceSetting?: string;
};

/** An explicit material selection includes the plugin's own space. Empty settings keep the profile's normal read scope. */
export function materialSpaceScope(env: PluginEnv, values: PluginSettings): string[] | undefined {
  const selected = env.sourceSetting && values[env.sourceSetting];
  if (Array.isArray(selected) && selected.length) return env.spaceId ? [...new Set([...selected, env.spaceId])] : selected;
}

const toState = (r: Row): PluginBlockState => ({
  id: r.id,
  kind: r.kind,
  data: json(r.data, {}),
  status: r.status,
  answers: r.answers ? json(r.answers, {}) : null,
  result: r.result ? json(r.result, null) : null,
  conversationId: r.conversation_id,
  createdAt: r.created_at,
});

/** The conversation a run is a turn of (plugin sessions are ordinary conversations). */
async function runConversation(app: App, runId: string | null) {
  if (!runId) return null;
  const r = await one<{ input: string }>(app.db, "select input from runs where id = ?", runId);
  return (r ? json<{ conversationId?: string }>(r.input, {}).conversationId : null) ?? null;
}

export const pluginChannel = (plugin: string) => `plugin:${plugin}`;

/** Where the owner opens a session: an absolute link when the web address is configured (it then works from Feishu). */
export function sessionLink(app: App, plugin: string, conversationId: string) {
  return webLink(app, `#/plugin/${plugin}?session=${conversationId}`);
}

async function sessionThread(app: App, plugin: string, conversationId: string, userId: string) {
  const t = await one<{ id: string; space_id: string; channel: string; user_id: string; title: string; settings: string; created_at: string; updated_at: string }>(app.db, "select * from conversations where id = ?", conversationId);
  if (!t || t.channel !== pluginChannel(plugin) || t.user_id !== userId) throw new HttpError(404, "没有这个会话");
  return t;
}

/** Store a block in one of the user's sessions of this plugin and tell the page. */
async function presentBlock(app: App, env: PluginEnv, input: { kind: string; data: unknown; conversationId: string; runId: string | null; userId: string; sourceSpaces?: string[] | null; actor: "agent" | "user" }) {
  const thread = await sessionThread(app, env.id, input.conversationId, input.userId);
  const def = env.def(input.kind);
  if (!def) throw new HttpError(400, `插件 ${env.id} 没有 ${input.kind} 类型的内容块`);
  const parsed = def.schema.safeParse(input.data);
  if (!parsed.success) throw new HttpError(400, `内容块参数错误：${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const warnings: string[] = [];
  const data = def.prepare ? await def.prepare(parsed.data, await pluginContext(app, env, { ...input, spaceId: thread.space_id }), warnings) : parsed.data;
  const id = newId("pb");
  const at = now();
  await run(
    app.db,
    "insert into plugin_blocks(id,plugin,kind,conversation_id,run_id,user_id,data,status,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?)",
    id,
    env.id,
    def.kind,
    input.conversationId,
    input.runId,
    input.userId,
    JSON.stringify(data),
    def.display ? "shown" : "open",
    at,
    at,
  );
  await app.emit({ type: "plugin", plugin: env.id, conversationId: input.conversationId, blockId: id });
  return { id, data, def, warnings };
}

export async function pluginContext(app: App, env: PluginEnv, c: { userId: string; spaceId: string; runId: string | null; actor: "agent" | "user"; conversationId?: string | null; sourceSpaces?: string[] | null }): Promise<PluginContext> {
  const mine = (id: string) => one<Row>(app.db, "select * from plugin_blocks where id = ? and plugin = ? and user_id = ?", id, env.id, c.userId);
  // Keeping a page probe is a module's (the design module's probe-store.ts); none on, no saveProbe.
  const probeKeeper = extensions("pluginProbe")[0];
  const readSettings = async () => {
    const values = await env.settings(app, c.userId);
    const key = env.sourceSetting;
    const selected = materialSpaceScope(env, values);
    if (key && selected) values[key] = c.sourceSpaces ? selected.filter(id => c.sourceSpaces!.includes(id)) : selected;
    return values;
  };
  // Plugins read them without waiting: as they are when the call starts, and after a save of its own.
  let settings = await readSettings();
  return {
    app,
    plugin: env.id,
    userId: c.userId,
    spaceId: c.spaceId,
    runId: c.runId,
    actor: c.actor,
    emit: async (signal) => emitPluginSignal(app, env.id, signal),
    conversationId: c.conversationId ?? await runConversation(app, c.runId),
    store: pluginStore(app, env.id, c.userId, c.spaceId),
    settings: () => ({ ...settings }),
    saveSettings: async (patch) => {
      if (!env.saveSettings) throw new HttpError(400, `插件 ${env.id} 没有可保存的设置`);
      const values = await env.saveSettings(app, c.userId, patch);
      settings = await readSettings();
      await app.emit({ type: "plugin", plugin: env.id, conversationId: "", settings: true });
      return values;
    },
    runAs: async () => (c.runId ? await (await import("../../../../loops/rules/run-as.ts")).runAsForRun(app, c.runId) : null),
    materialSources: async ids => {
      const selected = env.sourceSetting && settings[env.sourceSetting];
      if (!ids.length || !Array.isArray(selected) || !selected.length) return new Map();
      const allowed = await spacesWithCapability(app, c.userId, "sources.view");
      const spaces = selected.filter(id => !allowed || allowed.includes(id));
      const hidden = await hiddenPrivate(app, c.userId, "source", ids);
      const visible = c.userId === OWNER ? ids.filter(id => !hidden.has(id)) : [...await readableSourceIds(app, c.userId, ids)];
      const rows = await all<{ id: string; title: string; lines: number }>(app.db, `select id, title,
        case when text='' then 0 else length(text)-length(replace(text,char(10),''))+1 end as lines
        from sources where id in (select value from json_each(?)) and space_id in (select value from json_each(?)) and deleted_at is null`,
        JSON.stringify(visible), JSON.stringify(spaces));
      return new Map(rows.map(r => [r.id, r]));
    },
    block: async (id) => {
      const r = await mine(id);
      return r ? toState(r) : null;
    },
    setBlockResult: async (id, result) => {
      const r = await mine(id);
      if (!r) throw new HttpError(404, `没有内容块 ${id}`);
      await run(app.db, "update plugin_blocks set result = ?, updated_at = ? where id = ?", JSON.stringify(result ?? null), now(), id);
      await app.emit({ type: "plugin", plugin: env.id, conversationId: r.conversation_id, blockId: id });
    },
    present: async (kind, data, conversationId) => (await presentBlock(app, env, { ...c, kind, data, conversationId })).id,
    // Their own connection, or one someone shared with them (auth/connection-sharing.ts).
    connection: async (provider) => (await import("../../../identity/connections/connection-sharing.ts")).pluginConnectionFor(app, c.userId, provider),
    saveArtifact: async (input) => (await import("../artifacts.ts")).savePluginArtifact(app, { userId: c.userId, runId: c.runId, plugin: env.id }, input),
    ...(probeKeeper ? { saveProbe: (probe) => probeKeeper(app, { runId: c.runId, spaceId: c.spaceId }, probe) } : {}),
  };
}

/**
 * The tool an agent hands a block in with: `<plugin>_<kind>`, or `plugin_<kind>` for the host's
 * blocks, which work for whichever plugin the run belongs to. Outside a session of that plugin (a
 * Feishu chat with its agent, say) the block opens a new session and the agent gets a link to send.
 */
export function blockTool(name: string, def: PluginBlock, envFor: (ctx: ToolContext) => PluginEnv | null): HostTool {
  return {
    name,
    description: def.description,
    schema: def.schema,
    write: true,
    handler: async (ctx, args) => {
      const env = envFor(ctx);
      if (!env) throw new HttpError(400, `${name} 只在插件的 Agent 运行里可用`);
      const userId = ctx.userId;
      let conversationId = await runConversation(ctx.app, ctx.runId);
      const conv = conversationId ? await one<{ channel: string; user_id: string }>(ctx.app.db, "select channel, user_id from conversations where id = ?", conversationId) : undefined;
      let moved = false;
      if (!conv || conv.channel !== pluginChannel(env.id) || conv.user_id !== userId) {
        const target = env.sessionFor(ctx.spec);
        if (!target) throw new HttpError(400, `${name} 只能在插件 ${env.id} 的会话里用：这次运行不在那里，本人看不到它。`);
        const title = typeof (args as { title?: unknown }).title === "string" ? (args as { title: string }).title : env.title;
        conversationId = (await createSession(ctx.app, { plugin: env.id, agent: target.agent, spaceId: target.spaceId, userId, title })).id;
        moved = true;
      }
      const { id, data, warnings } = await presentBlock(ctx.app, env, { kind: def.kind, data: args, conversationId: conversationId!, runId: moved ? null : ctx.runId, userId, actor: ctx.actor, sourceSpaces: ctx.sourceSpaces ?? ctx.spaces });
      const note = warnings.length ? "\n" + warnings.join("\n") : "";
      if (moved)
        return `这里不是练习页，已在“${env.title}”里新开一个会话放上这一组（${id}）：${sessionLink(ctx.app, env.id, conversationId!)}\n把这个链接发给本人，请本人在那里做；提交以后的点评在那个会话里进行。` + note;
      return (def.presented?.(data, id) ?? `已在页面上展示（${id}）。本人提交后，结果会作为下一条消息交给你；这一轮可以只说一句开场白，不要把内容再写一遍。`) + note;
    },
  };
}

// ---------------------------------------------------------------- sessions

export async function listSessions(app: App, plugin: string, userId: string) {
  return (await all<{ id: string; title: string; settings: string; created_at: string; updated_at: string }>(
    app.db,
    "select id, title, settings, created_at, updated_at from conversations where channel = ? and user_id = ? and status = 'active' order by updated_at desc limit 50",
    pluginChannel(plugin),
    userId,
  )).map((c) => ({ id: c.id, title: c.title, agent: json<{ spec?: string }>(c.settings, {}).spec ?? null, createdAt: c.created_at, updatedAt: c.updated_at }));
}

export async function createSession(app: App, input: { plugin: string; agent: string; spaceId: string; userId: string; title?: string }) {
  const { createThread } = await import("../../../agent/session/threads.ts");
  const t = await createThread(app, { spaceId: input.spaceId, channel: pluginChannel(input.plugin), title: input.title ?? "", settings: { spec: input.agent }, userId: input.userId });
  return { id: t.id };
}

/** Everything the page shows: messages and blocks in order, and whether a turn is under way. */
export async function sessionView(app: App, env: PluginEnv, conversationId: string, userId: string) {
  const t = await sessionThread(app, env.id, conversationId, userId);
  const messages = (await all<{ id: string; role: string; text: string; meta: string; created_at: string; run_id: string | null }>(
    app.db,
    "select * from (select id, role, text, meta, created_at, run_id from messages where conversation_id = ? order by created_at desc limit 300) order by created_at",
    conversationId,
  )).map((m) => {
    const meta = json<Record<string, unknown>>(m.meta, {});
    return { id: m.id, role: m.role, text: m.text, runId: m.run_id, createdAt: m.created_at, submission: (meta.submission as string | undefined) ?? null };
  });
  const blocks = (await all<Row>(app.db, "select * from plugin_blocks where conversation_id = ? and plugin = ? order by created_at", conversationId, env.id)).map((r) => {
    const s = toState(r);
    const d = env.def(r.kind);
    // Answers stay on the server until the block is handed in.
    const data = s.status === "open" && d?.publicView ? d.publicView(s.data) : s.data;
    return { id: s.id, kind: s.kind, status: s.status, data, answers: s.answers, result: s.result, runId: r.run_id, createdAt: s.createdAt };
  });
  // The agent's questions (ask_user) and views (show) in this session are drawn as blocks too
  // (docs/v2/kernel/interactive-ui.md): kind "ask" and "view", rendered by packages/plugin-sdk/blocks.ts.
  const asks = (await all<{ id: string; run_id: string | null; question: string; options: string; allow_text: number; ui: string | null; status: string; answer: string | null; value: string | null; created_at: string }>(
    app.db,
    "select id, run_id, question, options, allow_text, ui, status, answer, value, created_at from asks where conversation_id = ? and kind = 'question' order by created_at",
    conversationId,
  )).map((a) => ({
    id: a.id,
    kind: "ask",
    status: a.status === "pending" ? ("open" as const) : ("submitted" as const),
    data: { question: a.question, options: json(a.options, []), allowText: !!a.allow_text, ...json<Record<string, unknown>>(a.ui ?? "{}", {}) },
    answers: a.value ? json(a.value, {}) : null,
    result: a.status === "pending" ? null : { answer: a.answer, cancelled: a.status === "cancelled" },
    runId: a.run_id,
    createdAt: a.created_at,
  }));
  const views = (await all<{ id: string; run_id: string | null; title: string; components: string; created_at: string }>(app.db, "select id, run_id, title, components, created_at from ui_views where conversation_id = ? order by created_at", conversationId)).map((v) => ({
    id: v.id,
    kind: "view",
    status: "shown" as const,
    data: { title: v.title, components: json(v.components, []) },
    answers: null,
    result: null,
    runId: v.run_id,
    createdAt: v.created_at,
  }));
  const all_ = [...blocks, ...asks, ...views].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  const busy = await one<{ status: string }>(app.db, "select status from runs where lane = ? and status in ('queued', 'running') order by created_at desc limit 1", conversationId);
  return { id: t.id, title: t.title, agent: json<{ spec?: string }>(t.settings, {}).spec ?? null, spaceId: t.space_id, messages, blocks: all_, busy: busy?.status ?? null };
}

export async function sendMessage(app: App, input: { plugin: string; conversationId: string; userId: string; text: string; meta?: Record<string, unknown> }) {
  const t = await sessionThread(app, input.plugin, input.conversationId, input.userId);
  const { receive } = await import("../../../agent/session/inbox.ts");
  const r = await receive(app, { conversationId: t.id, channel: t.channel, userId: input.userId, text: input.text, ...(input.meta ? { meta: input.meta } : {}) });
  return { messageId: r.messageId, runId: r.runId, reply: r.reply };
}

/** The owner hands a block in: grade, keep the answers and result, and tell the agent. */
export async function submitBlock(app: App, env: PluginEnv, input: { blockId: string; userId: string; answers: Record<string, unknown> }) {
  // A question of this session (ask_user): `answers` is { value?, text?, choice? }, answered like anywhere else.
  const ask = await one<{ conversation_id: string | null; user_id: string }>(app.db, "select conversation_id, user_id from asks where id = ?", input.blockId);
  if (ask) {
    if (!ask.conversation_id || ask.user_id !== input.userId) throw new HttpError(404, `没有内容块 ${input.blockId}`);
    await sessionThread(app, env.id, ask.conversation_id, input.userId);
    const { answerAsk } = await import("../../../asks/asks.ts");
    const a = input.answers as { value?: Record<string, unknown>; text?: string; choice?: number };
    const done = await answerAsk(app, input.blockId, { value: a.value, text: typeof a.text === "string" ? a.text : undefined, choice: typeof a.choice === "number" ? a.choice : undefined, by: input.userId });
    return { result: { answer: done.answer }, runId: null };
  }
  // Claim the block first, so a double click cannot grade it twice.
  const claimed = await run(app.db, "update plugin_blocks set status = 'submitted', answers = ?, submitted_at = ?, updated_at = ? where id = ? and plugin = ? and user_id = ? and status = 'open'", JSON.stringify(input.answers), now(), now(), input.blockId, env.id, input.userId);
  const row = await one<Row>(app.db, "select * from plugin_blocks where id = ? and plugin = ? and user_id = ?", input.blockId, env.id, input.userId);
  if (!row) throw new HttpError(404, `没有内容块 ${input.blockId}`);
  if (!claimed.changes) throw new HttpError(409, row.status === "shown" ? "这个内容块只用来展示，不用提交" : "这一组已经提交过了");
  const def = env.def(row.kind);
  if (!def?.grade) {
    await run(app.db, "update plugin_blocks set status = 'open', answers = null, submitted_at = null, updated_at = ? where id = ?", now(), row.id);
    throw new HttpError(400, `插件已不再提供 ${row.kind} 类型的内容块`);
  }
  const space = (await one<{ space_id: string }>(app.db, "select space_id from conversations where id = ?", row.conversation_id))!.space_id;
  const ctx = { ...await pluginContext(app, env, { userId: input.userId, spaceId: space, runId: null, actor: "user", conversationId: row.conversation_id }), blockId: row.id };
  let graded;
  try {
    graded = await def.grade(ctx, json(row.data, {}), input.answers);
  } catch (e) {
    await run(app.db, "update plugin_blocks set status = 'open', answers = null, submitted_at = null, updated_at = ? where id = ?", now(), row.id);
    throw e;
  }
  await run(app.db, "update plugin_blocks set result = ?, updated_at = ? where id = ?", JSON.stringify(graded.result ?? null), now(), row.id);
  await app.emit({ type: "plugin", plugin: env.id, conversationId: row.conversation_id, blockId: row.id });
  const sent = await sendMessage(app, { plugin: env.id, conversationId: row.conversation_id, userId: input.userId, text: truncate(graded.message, 20_000), meta: { submission: row.id } });
  return { result: graded.result, runId: sent.runId };
}
