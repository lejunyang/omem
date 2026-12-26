import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { one, run, withinTx } from "../../core/db.ts";
import { HttpError, now } from "../../core/util.ts";
import { keyHint, keyOf } from "../../kernel/agent/ai/ai-keys.ts";
import { providers } from "./providers/index.ts";
import { webKey } from "./keys.ts";
import { boundedText, isPlainHttpUrl, publicFetch, WebError } from "./http.ts";
import type { Capability, ReadResult, SearchInput, WebProvider } from "./types.ts";
import { htmlToText } from "../../context/sources/import.ts";
import { addRunEvent } from "../../kernel/agent/run/runs.ts";

export const READ_LIMIT = 60_000;
export function checkBlockTerms(app: App, text: string) {
  if (app.config.web.search.blockTerms.some(term => text.toLowerCase().includes(term.toLowerCase())))
    throw new HttpError(403, "查询触发拦词，请换通用说法后再搜。内容没有发往外部提供方。");
}
export function providerKey(app: App, p: WebProvider) {
  if (p.id !== "gemini") return webKey(app.home, p.id);
  const ref = app.config.web.search.research.geminiKeyRef;
  const google = app.config.ai.providers.find(x => (!ref || x.id === ref) && x.baseUrl && new URL(x.baseUrl).hostname === "generativelanguage.googleapis.com");
  return google ? keyOf(google.id, app.home) : "";
}
export function webReady(app: App, capability: Capability) {
  return providers.some(p => p.capabilities.includes(capability) && app.config.web.search.providers.some(x => x.id === p.id && x.enabled) && !!providerKey(app, p));
}
export async function webUsage(app: App, id: string, date = new Date().toISOString().slice(0, 10)) {
  const today = await one<{ calls: number; estimated_usd: number }>(app.db, "select calls,estimated_usd from web_usage where provider=? and date=?", id, date);
  const month = date.slice(0, 7);
  const monthly = (await one<{ calls: number; usd: number }>(app.db, "select coalesce(sum(calls),0) calls,coalesce(sum(estimated_usd),0) usd from web_usage where provider=? and date>=? and date<?", id, month + "-01", month + "-32"))!;
  const last = await one<{ last_error: string; error_at: string }>(app.db, "select last_error,error_at from web_usage where provider=? and last_error is not null order by date desc limit 1", id);
  return { today: today?.calls ?? 0, month: monthly.calls, estimatedUsd: monthly.usd, lastError: last ? { message: last.last_error, at: last.error_at } : null };
}
export async function reserveUsage(app: App, p: WebProvider, cost: number) {
  return withinTx(app.db, async () => {
    const config = app.config.web.search.providers.find(x => x.id === p.id);
    if (!config?.enabled || !providerKey(app, p)) throw new WebError(409, `${p.name} 未启用或没有密钥`, true);
    const usage = await webUsage(app, p.id);
    if ((config.dailyCap !== undefined && usage.today >= config.dailyCap) || (config.monthlyCap !== undefined && usage.month >= config.monthlyCap))
      throw new WebError(409, `${p.name} 的本机用量已达上限`, true);
    await run(app.db, `insert into web_usage(provider,date,calls,estimated_usd) values(?,?,1,?)
      on conflict(provider,date) do update set calls=web_usage.calls+1,estimated_usd=web_usage.estimated_usd+excluded.estimated_usd`, p.id, new Date().toISOString().slice(0, 10), cost);
  });
}
export async function recordWebError(app: App, id: string, error: string) {
  await run(app.db, `insert into web_usage(provider,date,last_error,error_at) values(?,?,?,?)
    on conflict(provider,date) do update set last_error=excluded.last_error,error_at=excluded.error_at`, id, new Date().toISOString().slice(0, 10), error, now());
}
export async function webSettings(app: App) {
  return { settings: app.config.web.search, researchBudget: { ...await researchMonth(app), perTaskUsd: app.config.web.search.research.perTaskUsd, monthlyUsd: app.config.web.search.research.monthlyUsd }, providers: await seqMap(providers, async p => {
    const usage = await webUsage(app, p.id);
    const amount = p.free.period === "day" ? usage.today : usage.month;
    // One-time credits require lifetime usage; this provider has only a few thousand daily rows.
    const total = p.free.period === "once" ? (await one<{ calls: number }>(app.db, "select coalesce(sum(calls),0) calls from web_usage where provider=?", p.id))!.calls : amount;
    return { id: p.id, name: p.name, capabilities: p.capabilities, supports: p.supports, prices: p.prices, free: p.free, docs: p.docs,
      keyHint: keyHint(providerKey(app, p)), ready: app.config.web.search.providers.some(x => x.id === p.id && x.enabled) && !!providerKey(app, p), usage,
      ...(p.research ? { researchDomains: p.research.domains } : {}),
      freeRemaining: p.free.credits !== undefined ? { unit: "credits", amount: Math.max(0, p.free.credits - usage.estimatedUsd / p.free.usdPerCredit!) } : p.free.requests === undefined ? p.free.usd === undefined ? null : { unit: "USD", amount: Math.max(0, p.free.usd - usage.estimatedUsd) }
        : { unit: "requests", amount: Math.max(0, p.free.requests - total) } };
  }) };
}

export async function researchMonth(app: App) {
  const month = new Date().toISOString().slice(0, 7);
  const usage = (await one<{ usd: number; tasks: number }>(app.db, "select coalesce(sum(estimated_usd),0) usd,count(*) tasks from web_research_tasks where created_at>=? and created_at<?", month + "-01", month + "-32"))!;
  return { estimatedUsd: usage.usd, tasks: usage.tasks, remainingUsd: Math.max(0, app.config.web.search.research.monthlyUsd - usage.usd) };
}

export function selectProviders(app: App, capability: Capability, id?: string, purpose: SearchInput["purpose"] = "general") {
  if (id) {
    const p = providers.find(p => p.id === id && p.capabilities.includes(capability));
    if (!p) throw new HttpError(400, `提供方 ${id} 不支持 ${capability}`);
    return [p];
  }
  const order = capability === "search" ? app.config.web.search.order[purpose] : [];
  const ids = order.length ? order : app.config.web.search.providers.map(p => p.id);
  return [...new Set(ids)].map(id => providers.find(p => p.id === id && p.capabilities.includes(capability)))
    .filter((p): p is WebProvider => !!p && app.config.web.search.providers.some(x => x.id === p.id && x.enabled) && !!providerKey(app, p));
}

type WebCall = { runId?: string | null; provider?: string };
export async function webSearch(app: App, input: SearchInput & WebCall) {
  const start = Date.now();
  let provider = input.provider ?? "", count = 0, cost = 0;
  const switched: string[] = [];
  try {
    checkBlockTerms(app, [input.query, ...(input.domains ?? [])].join("\n"));
    for (const p of selectProviders(app, "search", input.provider, input.purpose)) {
      provider = p.id;
      if ((input.since && !p.supports.since) || (input.domains?.length && !p.supports.domains) || (input.language && !p.supports.language)) {
        if (input.provider) throw new HttpError(400, `${p.name} 不支持这次的过滤参数，请换提供方或调整条件`);
        switched.push(`${p.name} 不支持过滤参数`); continue;
      }
      try {
        const estimate = p.prices.search! + Math.max(0, Math.min(input.limit, p.supports.limit) - 10) * (p.prices.additionalResult ?? 0);
        await reserveUsage(app, p, estimate);
        cost += estimate;
        const results = await p.search!(providerKey(app, p), { ...input, limit: Math.min(input.limit, p.supports.limit) });
        count = results.length;
        return { results, provider, estimatedUsd: cost, ...(switched.length ? { note: `已换提供方：${switched.join("；")}，使用 ${p.name}` } : {}) };
      } catch (e) {
        const message = (e as Error).message;
        await recordWebError(app, p.id, message);
        if (input.provider || !(e instanceof WebError && e.fallback)) throw e;
        switched.push(`${p.name}：${message}`);
      }
    }
    throw new HttpError(409, `没有可用的搜索提供方${switched.length ? `：${switched.join("；")}` : "，请本人配置并启用"}`);
  } finally {
    if (input.runId) await addRunEvent(app, input.runId, "web", { operation: "search", provider, query: input.query, count, elapsedMs: Date.now() - start, estimatedUsd: cost, ...(switched.length ? { switched } : {}) });
  }
}

export async function webRead(app: App, input: { url: string } & WebCall): Promise<ReadResult> {
  const start = Date.now();
  let provider = "host", cost = 0, count = 0;
  const switched: string[] = [];
  try {
    if (!isPlainHttpUrl(input.url)) throw new HttpError(400, "地址须为不带账号密码的 HTTP(S) URL");
    checkBlockTerms(app, input.url);
    let result: ReadResult | undefined;
    const candidates = selectProviders(app, "read", input.provider);
    for (const p of candidates) {
      provider = p.id;
      try {
        await reserveUsage(app, p, p.prices.read!); cost += p.prices.read!;
        result = await p.read!(providerKey(app, p), input.url); break;
      } catch (e) {
        await recordWebError(app, p.id, (e as Error).message);
        switched.push(`${p.name}：${(e as Error).message}`);
        if (input.provider || !(e instanceof WebError && e.fallback)) throw e;
      }
    }
    if (!result) {
      if (candidates.length) throw new HttpError(409, "已配置的正文提供方均不可用");
      const r = await publicFetch(input.url, { headers: { "user-agent": "omem/0.2 (+personal knowledge capture)" } });
      const raw = await boundedText(r);
      const x = r.headers.get("content-type")?.includes("html") ? htmlToText(raw.text) : { title: input.url, body: raw.text };
      result = { title: x.title || input.url, url: input.url, text: x.body, truncated: raw.truncated, provider: "host" };
    }
    count = 1;
    return { ...result, ...(switched.length ? { note: `已换提供方：${switched.join("；")}，使用 ${provider}` } : {}), text: result.text.slice(0, READ_LIMIT), ...(result.text.length > READ_LIMIT ? { truncated: true } : {}) };
  } finally {
    if (input.runId) await addRunEvent(app, input.runId, "web", { operation: "read", provider, query: input.url, count, elapsedMs: Date.now() - start, estimatedUsd: cost });
  }
}

export async function testWebProvider(app: App, id: string) {
  const p = providers.find(x => x.id === id);
  if (!p) throw new HttpError(404, "没有这个提供方");
  if (!p.search && !p.read) return { ok: false, detail: "该提供方只支持异步调研，请用 web_research 发起小任务验证（会计费）" };
  const result = p.search ? await webSearch(app, { provider: id, query: "TypeScript official documentation", limit: 1 })
    : await webRead(app, { provider: id, url: "https://example.com" });
  return { ok: true, detail: p.search ? "搜索可用（已计入用量）" : "正文读取可用（已计入用量）", result };
}
