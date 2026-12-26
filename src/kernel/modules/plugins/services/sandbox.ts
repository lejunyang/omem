import { dbAfter } from "../../../../core/db.ts";
import type { TelemetryContext, TelemetrySubscription } from "../../../../../packages/plugin-sdk/telemetry.ts";
import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { callConnection } from "../../../identity/connections/connection-sharing.ts";
import { extensions } from "../../extension-points.ts";
import { registerTool, saveSourceFor, watchesFor } from "../../../../agents/tools.ts";
import type { ToolContext } from "../../../tools/context.ts";
import { asActing } from "../../../../loops/rules/acting.ts";
import { platformList, registerPlatform } from "../catalog/platforms.ts";
import { registerObject, withObjectActions } from "../catalog/objects.ts";
import { registerHook } from "../hooks/hooks.ts";
import { HOOK_ACCEPT_IPC_MS } from "../hooks/hook-accept.ts";
import { emitPluginSignal } from "../catalog/signals.ts";
import { ensureService } from "./services.ts";
import { PluginExited } from "./exited.ts";
import { pluginStore } from "../store.ts";
import { pluginWrites } from "../tool-writes.ts";
import type { PluginAssessFacts, PluginConnection, PluginContext, PluginPlatform, PluginObject, PluginTool } from "../types.ts";

/**
 * Running a plugin's code in its own process (docs/v2/plugins.md, “隔离运行”): Node's permission model
 * lets it read its directory and omem's package, write <data>/plugin-data/<id>, and nothing else; no
 * child processes. Its tools and platform readers register here as stand-ins that ask the process;
 * what the process asks back (a platform request with someone's token, its records, saving a source)
 * is answered as the person and space of the call in progress, never as whoever it names.
 */
const here = dirname(fileURLToPath(import.meta.url));
const runner = () => ["sandbox-runner.js", "sandbox-runner.ts"].map((f) => join(here, f)).find((f) => existsSync(f))!;

type Declared = {
  telemetry: Omit<TelemetrySubscription, "handle">[];
  gates: Omit<import("../types.ts").StageGate, "review">[];
  runners: (Omit<import("../types.ts").StageRunner, "start" | "check" | "cancel"> & { checks: boolean; cancels: boolean })[];
  signals: Omit<import("../types.ts").FlowSignal, "check">[];
  notifiers: { id: string; name: string; resolves: boolean; updates: boolean; asks: boolean; retracts: boolean }[];
  parsers: Omit<import("../types.ts").SourceParser, "parse">[];
  materials: Omit<import("../types.ts").MaterialFilter, "check">[];
  kinds: (Omit<import("../types.ts").WikiPageKind, "check"> & { checked: boolean })[];
  items: (Pick<import("../types.ts").ItemProvider, "id" | "label" | "statuses" | "targetHint" | "object" | "tiers"> & { writable: boolean })[];
  devices: (Pick<import("../types.ts").DeviceProvider, "id" | "label" | "access"> & { renews: boolean })[];
  retrievers: { id: string; label: string }[];
  rerankers: { id: string; label: string }[];
  embedders: Omit<import("../types.ts").EmbedderProvider, "embed">[];
  reviews: { id: string; label: string; objectKind: string; resolves: boolean }[];
  tiers?: (Omit<import("../types.ts").RequestTiers, "classify"> & { classifies: boolean })[];
  subscriptions: Pick<import("../types.ts").Subscription, "id" | "events">[];
  objects: (Omit<PluginObject, "match" | "read" | "workflow" | "readMany" | "assess"> & { workflows: boolean; batches: boolean; assesses: boolean; finds: boolean })[];
  hooks?: (import("../types.ts").PluginHookOptions & { accepts: boolean })[];
  tools: { name: string; description: string; jsonSchema: Record<string, unknown>; write: boolean; page: boolean; approval: boolean; whenConnected: boolean; members?: boolean; group?: string; rung?: "ask" | "report"; writes?: PluginTool["writes"] }[];
  platforms: (Omit<PluginPlatform, "readers"> & { readers: { kind: string; label: string; id: string; read: boolean; changes: boolean }[] })[];
};
type Pending = { connections: Map<string, PluginConnection>; ok: (v: any) => void; fail: (e: Error) => void; ctx?: ToolContext; eventCtx?: import("../types.ts").CallContext; telemetryCtx?: TelemetryContext; connect?: PluginContext["connection"]; timer: NodeJS.Timeout };

export type Sandbox = { tools: Declared["tools"]; platforms: string[]; stop(): void };

const CALL_MS = 5 * 60_000;

export async function startSandbox(
  app: App,
  plugin: { id: string; dir: string; server: string; services: { name: string }[] },
  opts: Omit<import("../types.ts").ProcessApi, "metricProvider" | "ciProvider"> & { prefix: string; packageRoot: string; connected: (app: App, userId: string) => boolean | Promise<boolean>; settings: (userId: string) => Record<string, unknown> | Promise<Record<string, unknown>>; saveSettings: (userId: string, patch: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>; services: (name: string) => Parameters<typeof ensureService>[2] | undefined },
): Promise<Sandbox> {
  const data = join(app.home, "plugin-data", plugin.id);
  mkdirSync(data, { recursive: true });
  const child: ChildProcess = fork(runner(), [], {
    // omem's code and packages only, not the whole checkout: a development data directory can sit inside it.
    execArgv: ["--permission", `--allow-fs-read=${plugin.dir}`, ...["src", "dist", "node_modules", "package.json", "packages/plugin-sdk/telemetry.ts"].flatMap((x) => { const path = join(opts.packageRoot, x); return [...new Set([path, ...(existsSync(path) ? [realpathSync(path)] : [])])].map((p) => `--allow-fs-read=${p}`); }), `--allow-fs-read=${data}`, `--allow-fs-write=${data}`],
    // Nothing of omem's environment (tokens, keys) goes in.
    env: { OMEM_PLUGIN_ID: plugin.id, OMEM_PLUGIN_DIR: plugin.dir, OMEM_PLUGIN_SERVER: plugin.server, OMEM_PLUGIN_DATA: data, OMEM_PLATFORMS: JSON.stringify(platformList()), NODE_ENV: process.env.NODE_ENV ?? "production" },
    cwd: plugin.dir,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  let seq = 0;
  const pending = new Map<number, Pending>();
  let dead: string | null = null;

  function connectionHandle(call: Pending, connection: PluginConnection) {
    const handle = `c${++seq}`;
    call.connections.set(handle, connection);
    return { handle, account: connection.account, scopes: connection.scopes, base: connection.base, ...(connection.shared ? { shared: connection.shared } : {}) };
  }
  const ask = (msg: Record<string, unknown>, ctx?: ToolContext, scope?: import("../types.ts").CallContext | AbortSignal, readerConnection?: PluginConnection, telemetryCtx?: TelemetryContext, connect?: PluginContext["connection"]) =>
    new Promise<any>((ok, fail) => {
      if (dead) return fail(new PluginExited(`插件 ${plugin.id} 的进程已经退出：${dead}`));
      const id = ++seq;
      const acquiring = msg.t === "device" && msg.method === "acquire";
      // acquireDevice times out its caller after 30s. Allow one more interval for the provider's final reply.
      const callMs = msg.t === "hook.accept" ? HOOK_ACCEPT_IPC_MS : acquiring || msg.t === "object.readMany" ? 60_000 : msg.t === "device" ? 30_000 :
        String(msg.t).startsWith("object.") || (msg.t === "hook" || msg.t === "event" || msg.t === "telemetry" || msg.t === "review" || msg.t === "item" || msg.t === "parse" || msg.t === "check") ? 15000 : CALL_MS;
      const timer = setTimeout(() => {
        pending.delete(id);
        fail(new Error(`插件 ${plugin.id} 超过 ${callMs / 1000} 秒没有回应`));
      }, callMs);
      const eventCtx = scope instanceof AbortSignal ? undefined : scope;
      const signal = ["retriever", "reranker", "notifier", "embedder", "flowSignal", "stageRunner", "stageGate", "telemetry", "device", "material"].includes(String(msg.t))
        ? (scope instanceof AbortSignal ? scope : scope?.signal) : undefined;
      const cancel = () => {
        if (child.connected) child.send({ t: "cancel", id });
        // Only acquireDevice knows which returned keys are already in use. Let it release a late
        // reservation with a fresh context. The aborted eventCtx still rejects RPCs from this call.
        if (acquiring && signal?.reason?.name === "TimeoutError") return;
        clearTimeout(timer);
        pending.delete(id);
        fail(signal!.reason);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      const call: Pending = {
        ok: value => { signal?.removeEventListener("abort", cancel); ok(value); },
        fail: error => { signal?.removeEventListener("abort", cancel); fail(error); },
        ctx, eventCtx, telemetryCtx, connect, timer, connections: new Map(),
      };
      pending.set(id, call);
      child.send({ ...msg, id, ...(readerConnection ? { conn: connectionHandle(call, readerConnection) } : {}) });
    });
  /** What the process asks back, answered as the call in progress. */
  async function answer(op: string, a: Record<string, any>) {
    const call = pending.get(a.call);
    const telemetryCtx = call?.telemetryCtx;
    if (telemetryCtx) {
      telemetryCtx.signal.throwIfAborted();
      if (op === "store.get") return telemetryCtx.store.get(a.args[0], a.args[1]);
      if (op === "store.put") return telemetryCtx.store.put(a.args[0], a.args[1], a.args[2]);
      if (op === "store.delete") return telemetryCtx.store.delete(a.args[0], a.args[1]);
      throw new Error("上报回调只有插件存储权限");
    }
    const eventCtx = call?.eventCtx;
    if (eventCtx) {
      eventCtx.signal.throwIfAborted();
      if (op !== "connection" && op !== "fetch") throw new Error("当前调用没有此权限");
    }
    const ctx = call?.ctx;
    const need = () => {
      if (!ctx) throw new Error("这个请求不属于正在进行的调用");
      return ctx;
    };
    switch (op) {
      case "answerAsk": return opts.answerAsk(a.input);
      case "emit":
        need();
        return emitPluginSignal(app, plugin.id, a.signal);
      case "fetch": {
        const c = call?.connections.get(a.handle);
        if (!c) throw new Error("连接已经失效");
        const r = await c.fetch(a.path, a.init ?? {});
        const headers: [string, string][] = [];
        r.headers.forEach((v, k) => headers.push([k, v]));
        return { status: r.status, headers, body: Buffer.from(await r.arrayBuffer()).toString("base64") };
      }
      case "connection": {
        const c = eventCtx ? await eventCtx.connection(String(a.provider)) : call?.connect ? await call.connect(String(a.provider)) : await callConnection(app, need(), String(a.provider));
        return c ? connectionHandle(call!, c) : null;
      }
      case "store.get":
      case "store.put":
      case "store.list":
      case "store.delete": {
        const x = need();
        const store = pluginStore(app, plugin.id, x.userId, x.spaceId) as unknown as Record<string, (...args: unknown[]) => unknown>;
        return store[op.slice(6)](...(a.args ?? []));
      }
      case "settings.save": {
        const patch = a.patch;
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("设置要写成对象");
        return await opts.saveSettings(need().userId, patch);
      }
      case "runAs": {
        const runId = need().runId;
        return runId ? await (await import("../../../../loops/rules/run-as.ts")).runAsForRun(app, runId) : null;
      }
      case "saveSource":
        return saveSourceFor(need(), a.input);
      case "saveArtifact": {
        const x = need();
        const { savePluginArtifact, MAX_PLUGIN_ARTIFACT } = await import("../artifacts.ts");
        const data = typeof a.input?.data === "string" ? a.input.data : "";
        if (data.length > Math.ceil(MAX_PLUGIN_ARTIFACT / 3) * 4 + 4) throw new Error(`超过 ${MAX_PLUGIN_ARTIFACT / 1024 / 1024} MB 上限`);
        return savePluginArtifact(app, { userId: x.userId, runId: x.runId, plugin: plugin.id }, { name: String(a.input?.name ?? ""), caption: typeof a.input?.caption === "string" ? a.input.caption : undefined, data: new Uint8Array(Buffer.from(data, "base64")) });
      }
      case "saveProbe": {
        const x = need();
        // A module keeps probes (the design module's probe-store.ts); the sandbox's ctx always has the method, so say why it does nothing.
        const keep = extensions("pluginProbe")[0];
        if (!keep) throw new Error("这里存不了页面快照：保存页面快照的模块（界面设计）没有打开");
        return keep(app, { runId: x.runId, spaceId: x.spaceId }, a.probe);
      }
      case "watches.add":
        return watchesFor(need()).add(a.input);
      case "watches.remove":
        return watchesFor(need()).remove(String(a.id));
      case "watches.list":
        return watchesFor(need()).list(a.provider);
      case "service.ensure": {
        const spec = opts.services(String(a.name));
        if (!spec) throw new Error(`插件 ${plugin.id} 没有声明服务 ${a.name}`);
        const { port, token } = await ensureService(app, { id: plugin.id, dir: plugin.dir }, spec);
        return { url: `http://127.0.0.1:${port}`, token };
      }
    }
    throw new Error(`不支持的请求 ${op}`);
  }

  const declared = await new Promise<Declared>((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`插件 ${plugin.id} 30 秒内没有启动`)), 30_000);
    child.on("message", (m: any) => {
      if (m.t === "ready") {
        clearTimeout(timer);
        ok(m);
      } else if (m.t === "failed") {
        clearTimeout(timer);
        fail(new Error(`插件 ${plugin.id} 启动失败：${m.error}`));
      } else if (m.t === "result") {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.ok) p.ok(m.value);
        else p.fail(Object.assign(new Error(m.error), { code: m.code,
          status: Number.isInteger(m.status) && m.status >= 400 && m.status <= 599 ? m.status : undefined }));
      } else if (m.t === "rpc")
        dbAfter(() => answer(m.op, m.args ?? {})).then(
          (value) => child.connected && child.send({ t: "rpc-result", id: m.id, ok: true, value }),
          (e) => child.connected && child.send({ t: "rpc-result", id: m.id, ok: false, error: (e as Error).message }),
        );
    });
    child.on("exit", (code, signal) => {
      dead = `退出码 ${code ?? signal}`;
      clearTimeout(timer);
      fail(new Error(`插件 ${plugin.id} 的进程退出了（${dead}）`));
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.fail(new PluginExited(`插件 ${plugin.id} 的进程退出了（${dead}）`));
      }
      pending.clear();
    });
  }).catch((e) => {
    child.kill();
    throw e;
  });

  try {
    for (const def of declared.gates) opts.stageGate({ ...def, review: (arg, signal) =>
      ask({ t: "stageGate", name: def.id, arg }, undefined, signal) });
    for (const def of declared.runners) {
      const invoke = (method: string, arg: unknown, signal: AbortSignal) => ask({ t: "stageRunner", name: def.id, method, arg }, undefined, signal);
      opts.stageRunner({ ...def, start: (ctx, signal) => invoke("start", ctx, signal),
        check: def.checks ? (ref, signal) => invoke("check", ref, signal) : undefined,
        cancel: def.cancels ? (ref, signal) => invoke("cancel", ref, signal) : undefined });
    }
    for (const def of declared.signals) opts.flowSignal({ ...def, check: (arg, signal) =>
      ask({ t: "flowSignal", name: def.id, arg }, undefined, signal) });
    for (const def of declared.notifiers) {
      const invoke = (method: string, args: unknown[], signal: AbortSignal) =>
        ask({ t: "notifier", name: def.id, method, args }, undefined, signal);
      opts.notifier({ id: def.id, name: def.name,
        resolve: def.resolves ? (user, signal) => invoke("resolve", [user], signal) : undefined,
        deliver: (n, signal) => invoke("deliver", [n], signal),
        update: def.updates ? (ref, n, signal) => invoke("update", [ref, n], signal) : undefined,
        ask: def.asks ? (a, signal) => invoke("ask", [a], signal) : undefined,
        retract: def.retracts ? (ref, signal) => invoke("retract", [ref], signal) : undefined,
      });
    }
    const proxy = (t: "review" | "item" | "device" | "parse" | "check" | "tiers", name: string) =>
      (ctx: import("../types.ts").CallContext, method: string, arg: unknown, note?: string) =>
        ask({ t, name, method, arg, note, userId: ctx.userId, spaceId: ctx.spaceId,
          key: "idempotencyKey" in ctx ? ctx.idempotencyKey : undefined }, undefined, ctx);
    for (const def of declared.retrievers) opts.retriever({ ...def, search: (ctx, arg) =>
      ask({ t: "retriever", name: def.id, arg, userId: ctx.userId, spaceId: ctx.spaceId }, undefined, ctx) });
    for (const def of declared.embedders) opts.embedder({ ...def, embed: (texts, kind, signal) =>
      ask({ t: "embedder", name: def.id, texts, kind }, undefined, signal) });
    for (const def of declared.rerankers) opts.reranker({ ...def, score: (ctx, arg) =>
      ask({ t: "reranker", name: def.id, arg, userId: ctx.userId, spaceId: ctx.spaceId }, undefined, ctx) });
    for (const def of declared.parsers) {
      const invoke = proxy("parse", def.id);
      opts.sourceParser({ ...def, parse: (ctx, input) => invoke(ctx, "parse", { ...input, bytes: Buffer.from(input.bytes).toString("base64") }) });
    }
    for (const def of declared.materials) opts.materialFilter({ ...def, check: (ctx, batch) =>
      ask({ t: "material", name: def.id, batch, settings: ctx.settings }, undefined, ctx.signal) });
    for (const def of declared.kinds) {
      const invoke = proxy("check", def.kind);
      opts.wikiPageKind({ ...def, check: def.checked ? (ctx, page) => invoke(ctx, "check", page) : undefined });
    }
    for (const def of declared.items ?? []) {
      const invoke = proxy("item", def.id);
      opts.itemProvider({ ...def, pull: (ctx, req) => invoke(ctx, "pull", req),
        setStatus: def.writable ? (ctx, req) => invoke(ctx, "setStatus", req) : undefined });
    }
    for (const def of declared.devices ?? []) {
      const invoke = proxy("device", def.id);
      opts.deviceProvider({ id: def.id, label: def.label, access: def.access, list: ctx => invoke(ctx, "list", null),
        acquire: (ctx, req) => invoke(ctx, "acquire", req), release: (ctx, req) => invoke(ctx, "release", req),
        renew: def.renews ? (ctx, req) => invoke(ctx, "renew", req) : undefined });
    }
    for (const { classifies, ...def } of declared.tiers ?? []) {
      const invoke = proxy("tiers", def.id);
      opts.requestTiers({ ...def, classify: classifies ? (ctx, request) => invoke(ctx, "classify", request) : undefined });
    }
    for (const def of declared.reviews ?? []) {
      const invoke = proxy("review", def.id);
      opts.reviewProvider({ ...def, publish: (ctx, req) => invoke(ctx, "publish", req),
        readThread: (ctx, ref) => invoke(ctx, "readThread", ref),
        resolve: def.resolves ? (ctx, ref, note) => invoke(ctx, "resolve", ref, note) : undefined });
    }
    for (const sub of declared.telemetry ?? []) opts.telemetry({ ...sub,
      handle: (ctx, events) => ask({ t: "telemetry", name: sub.id, events, settings: ctx.settings }, undefined, ctx.signal, undefined, ctx),
    });
    for (const sub of declared.subscriptions ?? []) opts.subscribe({
      ...sub,
      handle: (ctx, event) => ask({ t: "event", name: sub.id, event, userId: ctx.userId, spaceId: ctx.spaceId }, undefined, ctx),
    });
  } catch (error) {
    child.kill();
    throw error;
  }
  const undo: (() => void)[] = [];
  for (const { workflows, batches, assesses, finds, ...def } of declared.objects ?? []) {
    // The object may be read as someone a team subscription names (flows/plugins/object-read.ts): the caller's ctx decides which connection.
    const invoke = (t: string) => async (ctx: PluginContext, arg: string | string[] | PluginAssessFacts) => {
      const toolCtx: ToolContext = { app, userId: ctx.userId, spaceId: ctx.spaceId, runId: ctx.runId, actor: ctx.actor, spaces: [ctx.spaceId], tools: new Set() };
      return ask({ t, kind: def.kind, arg, ctx: { userId: ctx.userId, spaceId: ctx.spaceId, runId: ctx.runId, actor: ctx.actor, conversationId: null, settings: await opts.settings(ctx.userId) } }, toolCtx, undefined, undefined, undefined, ctx.connection);
    };
    undo.push(registerObject(plugin.id, {
      ...def,
      match: (url) => ask({ t: "object.match", kind: def.kind, url }),
      read: invoke("object.read"),
      ...(workflows ? { workflow: invoke("object.workflow") } : {}),
      ...(batches ? { readMany: invoke("object.readMany") } : {}),
      ...(assesses ? { assess: invoke("object.assess") } : {}),
      ...(def.create ? { create: { ...def.create, ...(finds ? { find: invoke("object.find") } : {}) } } : {}),
    }));
  }
  for (const def of declared.hooks ?? []) undo.push(registerHook(plugin.id, {
    ...def,
    handle: async (ctx, req) => {
      const toolCtx: ToolContext = { app, userId: ctx.userId, spaceId: ctx.spaceId, runId: null, actor: ctx.actor, spaces: [ctx.spaceId], tools: new Set() };
      return ask({ t: "hook", name: def.name, req, ctx: { userId: ctx.userId, spaceId: ctx.spaceId, runId: null, actor: ctx.actor, conversationId: null, settings: await opts.settings(ctx.userId) } }, toolCtx);
    },
  }, def.accepts ? (req, state) => ask({ t: "hook.accept", name: def.name, req, state }) : undefined));
  for (const t of declared.tools) {
    if (!t.name.startsWith(opts.prefix)) throw new Error(`插件 ${plugin.id} 的工具名要以 ${opts.prefix} 开头：${t.name}`);
    registerTool(
      {
        name: t.name,
        description: t.description,
        // The process checks the arguments against its own schema; this one lets them through.
        schema: z.object({}).passthrough(),
        jsonSchema: t.jsonSchema,
        // Not marked is not a word that it only reads: its author may have left it out.
        write: t.write || undefined,
        writes: pluginWrites(plugin.id, t, t.jsonSchema.properties ?? {}),
        available: t.whenConnected ? opts.connected : undefined,
        // After act_as in a rule run, the plugin sees the member it works for (acting.ts).
        handler: withObjectActions(plugin.id, t.name, async (call, args) => { const ctx = asActing(call); return ask({ t: "call", tool: t.name, args, ctx: { userId: ctx.userId, spaceId: ctx.spaceId, runId: ctx.runId, actor: ctx.actor, conversationId: null, settings: await opts.settings(ctx.userId) } }, ctx).then(String); }),
      },
      { approval: t.approval },
    );
  }
  for (const def of declared.platforms)
    undo.push(
      registerPlatform(plugin.id, {
        ...def,
        readers: def.readers.map((r) => ({
          kind: r.kind,
          label: r.label,
          id: r.id,
          read: r.read ? (c, target) => ask({ t: "read", provider: def.provider, kind: r.kind, target }, undefined, undefined, c) : undefined,
          changes: r.changes ? (c, target, cursor) => ask({ t: "changes", provider: def.provider, kind: r.kind, target, cursor }, undefined, undefined, c) : undefined,
        })),
      }),
    );
  return {
    tools: declared.tools,
    platforms: declared.platforms.map((p) => p.provider),
    stop() {
      for (const u of undo.splice(0)) u();
      child.kill();
    },
  };
}
