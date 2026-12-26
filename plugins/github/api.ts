import type { PluginConnection, PluginContext } from "../../src/kernel/modules/plugins/types.ts";
import { accessProblem, hasScope, type AccessProblem } from "./access.ts";

/**
 * Calling GitHub as the person who connected it (the plugin never sees the token: `c.fetch` adds it),
 * with errors an agent can act on: what GitHub said, whether trying again helps, and — when access is
 * what is missing — who was asked to fix it and how (PluginContext.needAccess).
 */
export const PROVIDER = "connect-github";
export const HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };

/** The platform pack's features (server.ts), by the scope each asks for: a missing scope names one. */
export const FEATURES = [
  { id: "public", label: "读公开仓库", description: "读公开仓库的 issue、PR、文件、检查和 Actions", scopes: ["read:user"] },
  { id: "private", label: "读私有仓库", description: "也读你能看到的私有仓库（GitHub 的 repo 权限包含写；omem 只在你让助手做、或批准时写）", scopes: ["repo"] },
  { id: "merge", label: "写：PR、issue、合并和 Actions", description: "开 PR、改 issue、评审和评论、合并、建删分支和发布、重跑或触发 Actions（用 GitHub 的 repo 权限）", scopes: ["repo"] },
  { id: "workflow", label: "改工作流文件", description: "改 .github/workflows 下的文件（GitHub 的 workflow 权限）", scopes: ["workflow"] },
  { id: "org", label: "组织和团队", description: "读你所在的组织和团队，请团队评审时要用", scopes: ["read:org"] },
];
const featureFor = (scope: string, write: boolean) => scope === "repo" || scope === "public_repo" ? (write ? "merge" : "private") : FEATURES.find((f) => f.scopes.includes(scope))?.id ?? null;

/** owner/repo#12 from that or a link (github.com/owner/repo/issues/12, /pull/12). */
export function issueRef(id: string) {
  const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)/.exec(id) ?? /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(id.trim());
  if (!m) throw new Error(`PR 或 issue 写成 owner/repo#编号或它的链接：${id}`);
  return { owner: m[1], repo: m[2], n: Number(m[3]) };
}
export const repoRef = (id: string) => {
  const m = /^(?:https?:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(id.trim());
  if (!m) throw new Error(`仓库写成 owner/repo：${id}`);
  return { owner: m[1], repo: m[2] };
};
export const day = (s: string | null | undefined) => (s ? s.slice(0, 16).replace("T", " ") : "");
/** Cut long text and say how to get the rest. */
export function cut(text: string, max: number, more: string) {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（还有 ${text.length - max} 字没给出；${more}）`;
}

export class GitHubError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** One person's GitHub for one tool call: their connection, and the call's context to ask for access. */
export type Hub = { c: PluginConnection; ctx: PluginContext | null; write: boolean };

export async function hub(ctx: PluginContext, write = false): Promise<Hub> {
  const c = await ctx.connection(PROVIDER);
  if (!c) {
    const reason = "没有连接 GitHub";
    throw new GitHubError(ctx.needAccess ? await ctx.needAccess({ provider: PROVIDER, features: [write ? "merge" : "public"], reason }) : "请先在账号页连接 GitHub。", 401);
  }
  return { c, ctx, write };
}

/** Ask for what is missing (a scope the connection lacks), or say where to fix it. */
async function accessText(h: Hub, p: AccessProblem, what: string, said: string): Promise<string | null> {
  const need = h.ctx?.needAccess?.bind(h.ctx);
  const held = (fs: string[]) => [...new Set([...FEATURES.filter((f) => f.scopes.every((s) => hasScope(h.c.scopes, s))).map((f) => f.id), ...fs])];
  switch (p.kind) {
    case "scope": {
      const features = [...new Set(p.missing.map((s) => featureFor(s, h.write)).filter((f): f is string => !!f))].slice(0, 1);
      const reason = `${what}要 GitHub 的 ${p.missing.join(" 或 ")} 权限，现在的连接没有`;
      // Asking again with what is held as well: the new token carries all of it.
      if (need && features.length) return await need({ provider: PROVIDER, features: held(features), reason });
      return `${reason}：在账号页给 GitHub 打开对应的功能再试。`;
    }
    case "private": {
      const reason = `${what}：GitHub 找不到它；现在的连接只能读公开仓库，私有仓库要 repo 权限`;
      if (need) return await need({ provider: PROVIDER, features: held([h.write ? "merge" : "private"]), reason });
      return `${reason}。在账号页给 GitHub 打开“读私有仓库”再试；如果它是公开的，检查名字有没有写错。`;
    }
    case "org": {
      const reason = p.sso ? `${what}：这个组织要求 SAML 单点登录，omem 的 GitHub 授权还没在组织里通过 SSO 授权` : `${what}：这个组织限制了 OAuth 应用，omem 的 GitHub 应用还没被组织批准`;
      const link = p.link ?? "https://github.com/settings/applications";
      if (need) return await need({ provider: PROVIDER, reason, link });
      return `${reason}。打开 ${link} 申请或授权（组织管理员批准后才能用）。GitHub 原话：${said}`;
    }
    case "integration": {
      const reason = `${what}：GitHub 说这个应用没有被装到这个仓库，或没有给这项权限`;
      if (need) return await need({ provider: PROVIDER, reason, link: "https://github.com/settings/applications" });
      return `${reason}。请仓库的管理员处理。`;
    }
    case "ratelimit":
      return `${what}：GitHub 限流了（不是权限问题），${p.retryAt ? `${day(p.retryAt)}（UTC）以后` : "过一会儿"}再试。`;
    case "forbidden":
      return `${what}：你连接的 GitHub 账号在这个仓库上没有这项权限（多半要仓库的写权限或管理权限），重新授权解决不了：请找仓库管理员给权限，或请有权限的人来做。GitHub 原话：${said}`;
  }
}

/** Precheck for a write: the connection reports its scopes and none of them allows writing to repositories. */
export async function needWrite(h: Hub, what: string) {
  if (!h.c.scopes.length || hasScope(h.c.scopes, "repo") || hasScope(h.c.scopes, "public_repo")) return;
  throw new GitHubError((await accessText({ ...h, write: true }, { kind: "scope", missing: ["repo"] }, what, ""))!, 403);
}

type Init = { method?: string; body?: unknown; accept?: string; what?: string };
export type Reply<T> = { body: T; status: number; headers: Headers; next: boolean };

/**
 * One call. `what` names it for the error (“合并 acme/app#7”). A refused call throws a GitHubError
 * whose message says what GitHub said (its message and, for 422, the field errors), whether trying
 * again helps, and what to do.
 */
export async function gh<T = any>(h: Hub, path: string, init: Init = {}): Promise<Reply<T>> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { ...HEADERS, ...(init.accept ? { accept: init.accept } : {}) };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const r = await h.c.fetch(path, { method, headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
  const text = await r.text();
  if (r.ok || (r.status >= 300 && r.status < 400)) {
    let body: T;
    try { body = (text ? JSON.parse(text) : null) as T; } catch { body = text as unknown as T; }
    return { body, status: r.status, headers: r.headers, next: /rel="next"/.test(r.headers.get("link") ?? "") };
  }
  throw await refused(h, r, text, init.what ?? `${method} ${path.split("?")[0]}`);
}

/** The error for a refused call. */
export async function refused(h: Hub, r: Pick<Response, "status" | "headers">, text: string, what: string) {
  let parsed: { message?: string; errors?: ({ field?: string; code?: string; message?: string; resource?: string } | string)[]; documentation_url?: string } = {};
  try { parsed = JSON.parse(text); } catch { /* Not JSON. */ }
  const message = (parsed.message ?? text).replace(/\s+/g, " ").trim().slice(0, 300);
  const fields = (parsed.errors ?? []).map((e) => typeof e === "string" ? e : [e.resource, e.field, e.code, e.message].filter(Boolean).join(" ")).filter(Boolean).slice(0, 8);
  const said = `HTTP ${r.status}${message ? ` ${message}` : ""}${fields.length ? `（${fields.join("；")}）` : ""}`;
  const p = accessProblem(r, text, h.c.scopes);
  if (p) return new GitHubError((await accessText(h, p, what, said))!, r.status);
  const hint = r.status === 404 ? "对象不存在，或名字写错了；不用重试同样的调用。"
    : r.status === 422 ? "参数不对，按上面的字段错误改了再试。"
    : r.status === 409 ? "和现在的状态冲突（分支变了、已经合并、仓库为空），先读一次最新状态。"
    : r.status >= 500 ? "GitHub 自己出错，稍后可以重试一次。"
    : "不要换方式重试同样的事，把原因告诉本人。";
  return new GitHubError(`GitHub 没有完成${what}：${said}。${hint}`, r.status);
}

/** Pages of a list endpoint: `?page=` and `per_page`, with whether there is more. */
export function pageQuery(q: Record<string, string | number | boolean | undefined | null>) {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== "") out.set(k, String(v));
  return out.toString();
}
export const moreNote = (next: boolean, page: number, extra = "") => (next ? `\n（还有下一页：同样的参数加 page=${page + 1}${extra}）` : "");
