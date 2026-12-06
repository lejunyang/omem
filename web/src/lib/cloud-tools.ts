/**
 * Cloud backends calling a few read-only tools over HTTP (`GET /api/cloud-tools`, src/agents/cloud-tools.ts,
 * cloud-probe.ts; the setting is `agents.cloudTools`). Off by default; a backend is used only when it is
 * named, its probe at the current address succeeded and the owner confirmed it. Pure.
 */
/** `git`: cloud coding and review (L3) through the run's Git endpoint; `gitMaxInputMB`: the largest push taken back. */
export type CloudToolsConfig = { enabled: boolean; privateAddress?: boolean; git?: boolean; gitMaxInputMB?: number; tools: string[]; ttlMinutes: number; maxCalls: number; backends: string[]; credentialIn: "channel" | "message" };
export type CloudLevel = 0 | 1 | 2 | 3;
/** Who the sandbox said it was (`omem whoami --probe`), checked against the Doubao token's owner. */
export type CloudIdentity = { source: string; authenticator: string; userId: string; expiresAt: string | null; reason: string | null };
/**
 * One probe (src/agents/cloud-probe.ts `Probe`, docs/v2/external-access.md “豆包按人探测和运行票”). The
 * level fields are absent from an older server: then only `mode` says anything.
 */
export type CloudProbe = {
  id: string; url: string; at: string; mode: false | "header" | "url"; reason: string; confirmed: boolean;
  level?: CloudLevel; confirmation?: string; userId?: string;
  identitySources?: { plugin: string; authenticator: string }[]; identityResults?: CloudIdentity[]; identity?: CloudIdentity | null;
  environment?: { git: string; node: string; cli: string; npx?: string; commands: Record<string, string | null> } | null;
  git?: { ok: boolean; reason: string; commit?: string; author?: string };
  failures?: number; failureReason?: string | null; lastFailureRun?: string | null;
};
/** One cloud backend for one person: the level in effect, the latest probe and the confirmed one. */
export type CloudProfileStatus = { backend: string; name?: string; userId?: string; probe: CloudProbe | null; active?: CloudProbe | null; level?: CloudLevel; reason?: string };
export type CloudStatus = CloudToolsConfig & {
  url: string | null; addressError: string | null; activeCredentials: number;
  /** `title`: the run's own title (null when the run is gone; absent from an older server). */
  recent: { runId: string; title?: string | null; calls: number; errors: number; lastError: string | null; at: string }[];
  profiles: CloudProfileStatus[];
  /** The tools a cloud backend may be given (`cloudToolNames`), with the first sentence of each one's description. */
  availableTools?: { name: string; description: string }[];
};

/**
 * The tools to pick from, named by what they do (the description up to its first pause), the tool's
 * name as the hint. An older server does not list them: then only the ones already chosen, by name.
 */
export function toolOptions(s: Pick<CloudStatus, "availableTools" | "tools">): { value: string; label: string; hint?: string }[] {
  if (!s.availableTools) return s.tools.map((t) => ({ value: t, label: t }));
  return s.availableTools.map((t) => ({ value: t.name, label: t.description.split(/[：:，,。；;（(]/)[0].trim() || t.name, hint: t.name }));
}

/** The whole `agents.cloudTools` to save: a save replaces the object, so every field travels (one left out falls back to its default). */
export const cloudConfig = (s: CloudToolsConfig): CloudToolsConfig => ({ enabled: s.enabled, privateAddress: !!s.privateAddress, git: !!s.git,
  ...(s.gitMaxInputMB !== undefined ? { gitMaxInputMB: s.gitMaxInputMB } : {}), tools: [...s.tools], ttlMinutes: s.ttlMinutes, maxCalls: s.maxCalls, backends: [...s.backends], credentialIn: s.credentialIn });

/** What a backend's probe says, in a few words, and whether it waits for the owner's confirmation. */
export function probeState(p: CloudProbe | null, url: string | null): { text: string; tone: "ok" | "warn" | "muted"; confirm: boolean } {
  if (!p) return { text: "还没探测", tone: "muted", confirm: false };
  if (!p.mode) return { text: "探测没通过", tone: "warn", confirm: false };
  if (url && p.url !== url) return { text: "地址换过，要重新探测", tone: "warn", confirm: false };
  const how = p.mode === "header" ? "带鉴权头" : "无头 GET";
  return p.confirmed ? { text: `已确认 · ${how}`, tone: "ok", confirm: false } : { text: `探测通过 · ${how} · 等你确认`, tone: "warn", confirm: true };
}

// ---- levels (L0–L3): what a confirmed probe lets the backend do ---------------------------------

/** What each level adds, in a few words (the table in external-access.md). */
export const LEVEL_TEXT: Record<CloudLevel, string> = {
  0: "只用提示里的材料",
  1: "调配置里允许的云端工具",
  2: "以你的身份调全部角色工具",
  3: "再加云端编码和评审",
};

/**
 * The latest probe while it is not the confirmed one: a result waiting for a decision (or a failed
 * one, shown with its reason). Null once it was confirmed, or when there is none.
 */
export function pendingProbe(s: Pick<CloudProfileStatus, "probe" | "active">): CloudProbe | null {
  const p = s.probe;
  if (!p || p.confirmed || (s.active && s.active.id === p.id && s.active.confirmed)) return null;
  return p;
}

/** Whether the owner (or the member) can confirm it now: it passed, is not confirmed, and is for the current address. */
export const confirmable = (p: CloudProbe | null, url: string | null) => !!p && !!p.mode && !p.confirmed && (!url || p.url === url);

export type ProbeFact = { label: string; text: string; tone?: "ok" | "warn" | "muted"; hint?: string };

/** A short date for a fact line; the full time goes in the hint. */
const day = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
/** The first line of a tool's version output, cut short (`git version 2.43.0` → `git 2.43.0`). */
const version = (s: string | undefined) => (s ?? "").split("\n")[0].replace(/^git version /, "git ").trim().slice(0, 40);

/**
 * A probe said line by line, for the two columns (in effect / latest): when, whose identity from which
 * plugin and until when, the environment, the Git round trip, and why it ended where it did.
 */
export function probeFacts(p: CloudProbe, now = Date.now()): ProbeFact[] {
  const out: ProbeFact[] = [{ label: "时间", text: day(p.at), hint: p.at }];
  if (p.level !== undefined) out.push({ label: "级别", text: `L${p.level}`, hint: LEVEL_TEXT[p.level] });
  const id = p.identity;
  if (id) {
    out.push({ label: "身份", text: `${id.source} · ${id.authenticator}`, tone: id.reason ? "warn" : undefined, hint: id.reason ?? undefined });
    if (id.expiresAt) {
      const left = Date.parse(id.expiresAt) - now;
      out.push({ label: "有效期", text: left <= 0 ? `已过期（${day(id.expiresAt)}）` : `到 ${day(id.expiresAt)}`, tone: left <= 0 ? "warn" : undefined, hint: id.expiresAt });
    } else out.push({ label: "有效期", text: "没有到期时间", tone: "muted" });
  } else if (p.identitySources?.length) out.push({ label: "身份", text: "没有收到身份请求", tone: "warn" });
  const env = p.environment;
  if (env) {
    const missing: string[] = (["git", "node", "cli"] as const).filter((k) => !env[k]).map((k) => (k === "cli" ? "omem 轻量 CLI" : k));
    if (env.npx === "") missing.push("npx");
    const parts = [version(env.git), env.node && `node ${env.node.replace(/^v/, "")}`, env.npx && `npx ${version(env.npx)}`, env.cli && `CLI ${version(env.cli)}`].filter(Boolean);
    const cmds = Object.entries(env.commands ?? {});
    const found = cmds.filter(([, v]) => v).map(([k]) => k);
    out.push({ label: "环境", text: missing.length ? `缺 ${missing.join("、")}` : parts.join(" · "), tone: missing.length ? "warn" : undefined, hint: parts.join("\n") });
    if (cmds.length) out.push({ label: "命令", text: found.length ? found.join("、") : "插件声明的命令都没找到", tone: found.length ? undefined : "muted", hint: cmds.map(([k, v]) => `${k}: ${v ?? "没找到"}`).join("\n") });
  } else if (p.level !== undefined && p.mode) out.push({ label: "环境", text: "没有收到环境回报", tone: "muted" });
  if (p.git) out.push({ label: "Git 往返", text: p.git.ok ? `通过${p.git.commit ? ` · ${p.git.commit.slice(0, 8)}` : ""}` : p.git.reason, tone: p.git.ok ? "ok" : "warn", hint: p.git.ok ? [p.git.reason, p.git.author].filter(Boolean).join("\n") : undefined });
  if (p.reason) out.push({ label: "原因", text: p.reason, tone: p.mode ? "muted" : "warn" });
  if (p.failures) out.push({ label: "失败", text: `连续 ${p.failures} 轮${p.failureReason ? `：${p.failureReason}` : ""}`, tone: "warn" });
  return out;
}

/**
 * Confirms the latest probe. From L2 up the backend acts as the person in the cloud, so the server's own
 * `confirmation` sentence is shown first, word for word (it is not shortened here). Returns false when
 * the person backed out.
 */
export async function confirmCloudProbe(
  p: CloudProbe,
  ask: (title: string, opts: { message?: string; okText?: string }) => Promise<boolean>,
  send: () => Promise<unknown>,
): Promise<boolean> {
  if ((p.level ?? 0) >= 2 && !(await ask(`确认 L${p.level}？`, { message: p.confirmation ?? "", okText: "确认" }))) return false;
  await send();
  return true;
}
