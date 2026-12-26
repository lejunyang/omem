import { registerTelemetry } from "../telemetry/telemetry.ts";
import { untilAbort } from "../../../../core/util.ts";
import { z } from "zod";
import { run } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { pluginConnection } from "../../../identity/connections/connections.ts";
import { pluginLogins } from "../../../agent/credentials/credential-hooks.ts";
import type { StageGate, StageRunner, FlowSignal, Notifier, CallContext, ItemProvider, MetricProvider, EmbedderProvider, Retriever, Reranker, ReviewProvider, ProcessApi, Subscription, CiProvider, DeviceProvider, RequestTiers } from "../../../../../packages/plugin-sdk/server.ts";
import type { PluginManifest } from "../registry.ts";

import { registerFormats } from "../catalog/formats.ts";
import { registerMaterials } from "../catalog/materials.ts";
import { pluginSettings } from "../settings.ts";
import { pluginSpaces } from "../catalog/spaces.ts";
import { pluginTierList } from "../catalog/tiers.ts";

type Entry<T> = {
  spaces: readonly string[];
  plugin: string;
  /** Platforms the manifest lets it connect to. */
  connectors?: readonly string[];
  def: T;
  context(app: App, userId: string, spaceId: string, signal: AbortSignal): CallContext | Promise<CallContext>;
};
export const stageGates = new Map<string, Entry<StageGate>>();
/** Remember only declarations from a successfully loaded plugin, including for older owner settings. */
export async function rememberGateScopes(app: App, plugin: string) {
  for (const [id, entry] of stageGates) {
    if (entry.plugin === plugin) await run(app.db, "insert or replace into kv(key,value) values(?,?)",
      "flow-gate-scope:" + id, JSON.stringify({ ...entry.def.applies, spaces: entry.spaces }));
  }
}
export const stageRunners = new Map<string, Entry<StageRunner> & { settings(app: App, user: string): Record<string, unknown> }>();
export const flowSignals = new Map<string, Entry<FlowSignal>>();
export const notifiers = new Map<string, Entry<Notifier> & { lifetime: AbortSignal }>();
export const subscriptions = new Map<string, Entry<Subscription>>();
export const itemProviders = new Map<string, Entry<ItemProvider>>();
export const reviewProviders = new Map<string, Entry<ReviewProvider>>();
/** 插件给的需求级别清单（context/items/tracking/tiers.ts），键 `plugin:id`。 */
export const tierLists = new Map<string, Entry<RequestTiers>>();
const comment = z.object({ id: z.string().min(1).max(500), url: z.httpUrl().max(4096), revision: z.string().max(500).optional() });
const thread = z.object({ state: z.enum(["open", "replied", "resolved", "outdated"]), reply: z.object({
  author: z.string().min(1).max(500), at: z.iso.datetime({ offset: true }), summary: z.string().max(1000),
}).optional() });
export const retrievers = new Map<string, Entry<Retriever>>();
export const embedders = new Map<string, Entry<EmbedderProvider>>();
export type RegisteredReranker = Entry<Reranker>;
export const rerankers = new Map<string, RegisteredReranker>();
export const metricProviders = new Map<string, Entry<MetricProvider>>();
/** CI on pushed commits (agents/code-ci.ts), keyed `plugin:id`. */
export const ciProviders = new Map<string, Entry<CiProvider>>();
export const deviceProviders = new Map<string, Entry<DeviceProvider> & {
  lifetime: AbortSignal;
  closeSessions?: (app: App, provider: string) => Promise<void>;
  stopping?: Promise<void>;
}>();

/** A normal unload can return devices while the provider is still running. Trust withdrawal stops code immediately. */
export async function stopDeviceProviders(app: App, plugin: string) {
  const entries = [...deviceProviders].filter(([, entry]) => entry.plugin === plugin);
  const results = await Promise.allSettled(entries.map(async ([id, entry]) => {
    entry.stopping ??= entry.closeSessions?.(app, id) ?? Promise.resolve();
    await entry.stopping;
  }));
  const failed = results.find(r => r.status === "rejected");
  if (failed) {
    // 插件仍在运行。已归还设备的来源也要重新开放，下次停用再查一遍。
    for (const [, entry] of entries) delete entry.stopping;
    throw failed.reason;
  }
}

export function registerProcessHooks(manifest: PluginManifest, undo: (() => void)[], version = manifest.version): Omit<ProcessApi, "answerAsk"> {
  const spaces = pluginSpaces(manifest).map(s => s.id);
  const lifetime = new AbortController();
  undo.push(() => lifetime.abort());
  const context: Entry<Subscription>["context"] = async (app, userId, spaceId, callSignal) => {
    const signal = AbortSignal.any([lifetime.signal, callSignal]);
    return {
      userId, spaceId, signal,
      ...(manifest.permissions.credential ? { credential: await pluginLogins(app, userId, manifest.id) } : {}),
      async connection(provider) {
        signal.throwIfAborted();
        if (!manifest.connectors.some(c => c.provider === provider)) throw new Error("连接未获授权");
        const c = await pluginConnection(app, userId, provider);
        if (!c) return null;
        return {
          ...c,
          fetch(path, init = {}) {
            signal.throwIfAborted();
            return c.fetch(path, { ...init, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal });
          },
        };
      },
    };
  };
  function add<T extends { id: string }>(map: Map<string, Entry<T>>, def: T) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(def.id)) throw new Error("插件能力 id 无效");
    const key = manifest.id + ":" + def.id;
    if (map.has(key)) throw new Error("重复注册 " + key);
    const entry = { plugin: manifest.id, connectors: manifest.connectors.map(c => c.provider), def, spaces, context, settings: (app: App, user: string) => pluginSettings(app, manifest.id, manifest.settings, user), lifetime: lifetime.signal };
    map.set(key, entry);
    undo.push(() => { map.delete(key); });
  }
  return {
    ...registerFormats(manifest, version, spaces, context, undo),
    ...registerMaterials(manifest, undo, lifetime.signal),
    stageGate(def) {
      if (!manifest.permissions.flow?.gate) throw new Error("缺少 permissions.flow.gate");
      if (!def.name?.trim() || !def.describe?.trim() || typeof def.review !== "function") throw new Error("阶段检查声明无效");
      const applies = z.object({ flows: z.array(z.string()).optional(), stages: z.array(z.string()).optional() }).strict().optional().parse(def.applies);
      add(stageGates, { ...def, applies });
    },
    stageRunner(def) {
      if (!manifest.permissions.flow?.run) throw new Error("缺少 permissions.flow.run");
      if (!def.name?.trim() || !def.describe?.trim() || typeof def.start !== "function") throw new Error("阶段运行器声明无效");
      add(stageRunners, def);
    },
    flowSignal(def) {
      if (!manifest.permissions.flow?.signal) throw new Error("缺少 permissions.flow.signal");
      if (!def.name?.trim() || !def.describe?.trim() || typeof def.check !== "function") throw new Error("流程信号声明无效");
      add(flowSignals, def);
    },
    notifier(def) {
      if (!manifest.permissions.notify?.deliver) throw new Error("缺少 permissions.notify.deliver");
      if (!def.name?.trim() || typeof def.deliver !== "function") throw new Error("通知出口需要名称与 deliver");
      const interactive = manifest.permissions.notify.ask;
      add(notifiers, { ...def, ask: interactive ? def.ask : undefined, retract: interactive ? def.retract : undefined });
    },
    telemetry(def) { registerTelemetry(manifest, def, undo); },
    subscribe(def) {
      if (!def.events.length || !def.events.every(t => manifest.permissions.events.includes(t))) throw new Error("订阅未在 permissions.events 声明");
      add(subscriptions, def);
    },
    itemProvider(def) {
      if (!manifest.permissions.itemProvider) throw new Error("缺少 permissions.itemProvider");
      add(itemProviders, def);
    },
    requestTiers(def) {
      const { classify, ...data } = def;
      const parsed = pluginTierList.safeParse(data);
      if (!parsed.success) throw new Error(`级别清单 ${def?.id} 有误：${parsed.error.issues[0].path.join(".")} ${parsed.error.issues[0].message}`);
      if (classify !== undefined && typeof classify !== "function") throw new Error(`级别清单 ${def.id} 有误：classify 要是函数`);
      const tiers = parsed.data.tiers.map((t) => ({ ...t, create: t.create.map((k) => (k.includes(":") ? k : `${manifest.id}:${k}`)) }));
      add(tierLists, { ...parsed.data, tiers, classify });
    },
    reviewProvider(def) {
      if (!manifest.permissions.reviewProvider) throw new Error("缺少 permissions.reviewProvider");
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(def.objectKind) || !def.label?.trim() || def.label.length > 128 ||
        typeof def.publish !== "function" || typeof def.readThread !== "function") throw new Error("评审提供者声明无效");
      if ([...reviewProviders.values()].some(e => e.plugin === manifest.id && e.def.objectKind === def.objectKind))
        throw new Error("对象种类已有评审提供者");
      add<ReviewProvider>(reviewProviders, { ...def,
        publish: async (ctx, req) => comment.parse(await untilAbort(ctx.signal, () => def.publish(ctx, req))),
        readThread: async (ctx, ref) => thread.parse(await untilAbort(ctx.signal, () => def.readThread(ctx, ref))),
        resolve: def.resolve && (async (ctx, ref, note) => thread.parse(await untilAbort(ctx.signal, () => def.resolve!(ctx, ref, note)))),
      });
    },
    retriever(def) {
      if (!manifest.permissions.retriever) throw new Error("缺少 permissions.retriever");
      if (!def.label?.trim() || typeof def.search !== "function") throw new Error("retriever 声明无效");
      add(retrievers, def);
    },
    embedder(def) {
      if (!manifest.permissions.embedder) throw new Error("缺少 permissions.embedder");
      if (!def.name?.trim() || !def.model?.trim() || typeof def.embed !== "function" ||
          !Number.isInteger(def.dimensions) || def.dimensions < 1 || def.dimensions > 65536 ||
          (def.maxBatch !== undefined && (!Number.isInteger(def.maxBatch) || def.maxBatch < 1 || def.maxBatch > 256)) ||
          (def.maxChars !== undefined && (!Number.isInteger(def.maxChars) || def.maxChars < 1)))
        throw new Error("embedder 声明无效");
      add(embedders, def);
    },
    reranker(def) {
      if (!manifest.permissions.reranker) throw new Error("缺少 permissions.reranker");
      if (!def.label?.trim() || typeof def.score !== "function") throw new Error("reranker 声明无效");
      add(rerankers, def);
    },
    metricProvider(def) {
      if (!manifest.permissions.metricProvider) throw new Error("缺少 permissions.metricProvider");
      add(metricProviders, def);
    },
    ciProvider(def) {
      if (!manifest.permissions.ciProvider) throw new Error("缺少 permissions.ciProvider");
      if (!def.label?.trim() || typeof def.match !== "function" || typeof def.status !== "function") throw new Error("CI 提供者声明无效");
      add(ciProviders, def);
    },
    deviceProvider(def) {
      if (!manifest.permissions.deviceProvider) throw new Error("缺少 permissions.deviceProvider");
      if (def.access !== undefined && def.access !== "members" && def.access !== "owner")
        throw new Error("设备来源 access 只能是 owner 或 members");
      if (def.memberCredential !== undefined && (!manifest.permissions.credential || def.access !== "members" ||
          typeof def.memberCredential !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(def.memberCredential)))
        throw new Error("设备来源的成员登录需要 permissions.credential、members 和本插件的凭据名");
      if (!def.label?.trim() || typeof def.list !== "function" || typeof def.acquire !== "function" ||
          typeof def.release !== "function" || (def.renew !== undefined && typeof def.renew !== "function"))
        throw new Error("设备来源声明无效");
      add(deviceProviders, def);
    },
  };
}
