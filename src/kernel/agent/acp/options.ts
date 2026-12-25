import { ClientSideConnection, type McpServer, type SessionConfigOption } from "@agentclientprotocol/sdk";
import type { AgentProfile } from "../../../core/config.ts";
import type { AgentEvent } from "../types.ts";
import type { AcpOpenOptions } from "./types.ts";

export function optionValues(option: SessionConfigOption): string[] {  if (option.type !== "select") return [];
  const out: string[] = [];
  for (const o of option.options as unknown[]) {
    const group = o as { options?: { value: string }[]; value?: string };
    if (Array.isArray(group.options)) out.push(...group.options.map((x) => x.value));
    else if (typeof group.value === "string") out.push(group.value);
  }
  return out;
}

/** Option names → values, for a model chosen by the name the agent shows (Doubao's ids are numbers). */
export function optionNames(option: SessionConfigOption): Map<string, string> {
  const out = new Map<string, string>();
  if (option.type !== "select") return out;
  for (const o of option.options as unknown[]) {
    const group = o as { options?: { value: string; name?: string }[]; value?: string; name?: string };
    for (const x of Array.isArray(group.options) ? group.options : [group]) if (typeof x.value === "string" && typeof x.name === "string" && x.name) out.set(x.name, x.value);
  }
  return out;
}

/**
 * What the agent tells about each model besides its id: the entry's description and `_meta` (a
 * provider may put a model's daily limit or what is left of it there). Kept as text, not parsed:
 * which fields mean what differs per agent, and the chooser reads it as written.
 */
export function modelNotes(option: SessionConfigOption | undefined, available?: { modelId: string; name?: string; description?: string | null; _meta?: unknown }[] | null): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (id: unknown, e: { name?: unknown; description?: unknown; _meta?: unknown }) => {
    if (typeof id !== "string") return;
    const parts = [
      typeof e.description === "string" && e.description.trim() ? e.description.trim() : "",
      e._meta && typeof e._meta === "object" && Object.keys(e._meta).length ? JSON.stringify(e._meta) : "",
    ].filter(Boolean);
    if (parts.length) out[id] = parts.join(" ").slice(0, 300);
  };
  if (option?.type === "select") {
    for (const o of option.options as unknown[]) {
      const group = o as { options?: Record<string, unknown>[]; value?: unknown };
      if (Array.isArray(group.options)) for (const x of group.options) add(x.value, x);
      else add(group.value, group as Record<string, unknown>);
    }
  }
  for (const m of available ?? []) add(m.modelId, m);
  return out;
}

/** Delays before opening a fresh session after a short catalog (acp.ts openAcpOnce cutDown). */
export let catalogRetryMs = { named: [15_000, 30_000, 60_000, 120_000], other: [15_000, 45_000] };
export function setCatalogRetryForTests(v: typeof catalogRetryMs) {
  const before = catalogRetryMs;
  catalogRetryMs = v;
  return before;
}

/** How long a run that named a thinking level waits, within one session, for the agent to list that setting. */
export let effortWaitMs = 3_000;
export function setEffortWaitForTests(ms: number) {
  effortWaitMs = ms;
}

export function isModelOption(o: SessionConfigOption) {
  return (o as { category?: string }).category === "model" || o.id === "model";
}

/** Agents name permission modes differently; map omem's role modes onto what the agent offers. */
const MODE_ALIASES: Record<string, string[]> = {
  "read-only": ["read-only", "readonly", "read_only", "ask"],
  plan: ["plan", "architect"],
  default: ["default", "normal", "code"],
  acceptEdits: ["acceptEdits", "accept-edits", "auto_edit", "autoEdit", "auto-edit"],
  auto: ["auto", "agent", "act"],
  // The backend's full-access mode, selected by the host for this run.
  "full-access": ["agent-full-access", "full-access", "bypassPermissions", "bypass_permissions", "danger-full-access", "yolo"],
};
export function pickMode(wanted: string[], available: string[]) {
  for (const w of wanted) for (const alias of MODE_ALIASES[w] ?? [w]) if (available.includes(alias)) return alias;
  return undefined;
}

/**
 * Some agents (traex) offer a reasoning-effort option only after a model that has one is selected,
 * so the default model's session says nothing about effort. Switch through the offered models in
 * the probe session and record each one's levels. Returns undefined when there is no model option.
 */
export async function probeEfforts(connection: ClientSideConnection, sessionId: string, options: SessionConfigOption[], failed: Promise<never>): Promise<Record<string, string[]> | undefined> {
  const modelOpt = options.find(isModelOption);
  if (!modelOpt) return undefined;
  const isEffort = (o: SessionConfigOption) => !isModelOption(o) && ((o as { category?: string }).category === "thought_level" || /effort|reasoning/i.test(o.id));
  const out: Record<string, string[]> = {};
  const current = (modelOpt as { currentValue?: string }).currentValue;
  const initialEffort = options.find(isEffort);
  if (current) out[current] = initialEffort ? optionValues(initialEffort) : [];
  for (const model of optionValues(modelOpt).slice(0, 60)) {
    if (model in out) continue;
    try {
      const reply = await Promise.race([connection.setSessionConfigOption({ sessionId, configId: modelOpt.id, value: model }), failed, new Promise<never>((_, r) => setTimeout(() => r(new Error("timeout")), 10_000))]);
      const effort = (reply.configOptions ?? []).find(isEffort);
      out[model] = effort ? optionValues(effort) : [];
    } catch {
      // A model that cannot be selected just has no recorded levels.
    }
  }
  return out;
}

export function sessionMcp(opts: AcpOpenOptions, httpMcp: boolean, emitSetup: (e: AgentEvent) => void) {
  const mcpServers: McpServer[] = opts.mcp
    ? httpMcp
      ? [{ type: "http", name: opts.mcp.name ?? "omem", url: opts.mcp.url, headers: [{ name: "authorization", value: `Bearer ${opts.mcp.token}` }] }]
      : [
          {
            name: opts.mcp.name ?? "omem",
            command: opts.mcp.stdio.command,
            args: opts.mcp.stdio.args,
            env: Object.entries({ OMEM_URL: opts.mcp.baseUrl, OMEM_TOKEN: opts.mcp.token }).map(([name, value]) => ({ name, value })),
          },
        ]
    : [];
  for (const [name, srv] of Object.entries(opts.extraMcp ?? {})) {
    if ("url" in srv) {
      if (httpMcp) mcpServers.push({ type: "http", name, url: srv.url, headers: Object.entries(srv.headers).map(([n, value]) => ({ name: n, value })) });
      else emitSetup({ type: "status", text: `该 Agent 不支持 HTTP MCP，跳过 ${name}` });
    } else mcpServers.push({ name, command: srv.command, args: srv.args, env: Object.entries(srv.env).map(([n, value]) => ({ name: n, value })) });
  }
  return mcpServers;
}

export type SessionInfo = {
  sessionId?: string;
  modes?: { availableModes: { id: string }[]; currentModeId: string } | null;
  configOptions?: SessionConfigOption[] | null;
  /** Older agents (gemini, qwen, …) list models here and switch with session/set_model. */
  models?: { availableModels?: { modelId: string; name?: string }[]; currentModelId?: string } | null;
};

export function sessionMode(profile: AgentProfile, opts: AcpOpenOptions, session: SessionInfo, taken: boolean, emit: (e: AgentEvent) => void) {
  // Permission mode: prefer the role's choice when the agent offers it.
  const options = session.configOptions ?? [];
  const modeOption = options.find(o => o.category === "mode");
  const optionFull = opts.backendFull && !opts.probe && modeOption ? pickMode(["full-access"], optionValues(modeOption)) : undefined;
  const modes = (session.modes?.availableModes ?? []).map(m => m.id);
  const currentMode = optionFull ? modeOption?.currentValue : session.modes?.currentModeId;
  const full = optionFull ?? (opts.fullAccess && !opts.probe ? pickMode(["full-access"], modes) : undefined);
  if (opts.fullAccess && !opts.probe && !taken) emit({ type: "status", text: full ? `完全访问：${full}（后端自己的审批已关闭，omem 的权限和操作规则照常生效）` : "这个后端没有完全访问模式，仍按沙箱和审批运行" });
  // Claude Code's auto mode checks each action on Anthropic's servers: on a third party's key that check
  // is unreachable and every action needing it is refused ("Classifier unavailable"). Ask as default does.
  const picked = full ?? pickMode(opts.modes ?? [], modes);
  const noAuto = !!profile.keyModels && (picked ?? currentMode) === "auto";
  const wanted = noAuto ? pickMode(["default"], modes) ?? picked : picked;
  return { modes, options, modeOption, optionFull, currentMode, wanted };
}

export function sessionProbe(session: SessionInfo, modes: string[], options: SessionConfigOption[], agent: string, effortsByModel: Awaited<ReturnType<typeof probeEfforts>>) {
  const modelOption = options.find(isModelOption);
  const names = modelOption ? optionNames(modelOption) : new Map((session.models?.availableModels ?? []).flatMap(m => m.name ? [[m.name, m.modelId] as const] : []));
  const modelNames = Object.fromEntries([...names].map(([name, id]) => [id, name]));
  return {
    agent,
    modes,
    options: [
      ...options.map((o) => ({ id: o.id, category: (o as { category?: string }).category ?? null, current: (o as { currentValue?: string }).currentValue ?? null, values: optionValues(o) })),
      ...(!options.some(isModelOption) && session.models?.availableModels?.length
        ? [{ id: "model", category: "model", current: session.models.currentModelId ?? null, values: session.models.availableModels.map((m) => m.modelId) }]
        : []),
    ],
    ...(effortsByModel ? { effortsByModel } : {}),
    ...(Object.keys(modelNames).length ? { modelNames } : {}),
    ...(() => {
      const notes = modelNotes(options.find(isModelOption), session.models?.availableModels);
      return Object.keys(notes).length ? { modelNotes: notes } : {};
    })(),
  };
}
