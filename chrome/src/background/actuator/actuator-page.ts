import { parseDomReply, type AimPoint, type DomCommand, type DomReply } from "../../shared/actuator/actuator-messages.ts";
import type { ActuatorStep } from "../../shared/bridge/bridge-protocol.ts";
import type { PageFetchInput, PageFetchResult } from "../../inject/browser-fetch.ts";
import { captureVisible } from "../capture-visible.ts";
import { matchesAnyHost } from "../../shared/host-patterns.ts";
import { paginateBrowserText, redactPageText } from "../../shared/bridge/bridge-results.ts";
import { chooserCommand, startChooser } from "./actuator-chooser.ts";

type PageTab = chrome.tabs.Tab & { id: number; url: string };
interface FrameDocument { parentFrameId?: number; frameId: number; documentId: string; url: string; scopeUrl: string }
const inheritedUrl = (url: string) => /^about:(blank|srcdoc)(?:[?#]|$)/.test(url);
/** 空白和 srcdoc 文档按浏览器枚举的父链继承站点范围，不采信页面提供的父地址。 */
function frameScope(frameId: number, byId: Map<number, { parentFrameId: number; url: string }>, sites: string[]): string | undefined {
  for (let depth = 0; depth < 20; depth++) {
    const frame = byId.get(frameId);
    if (!frame) return;
    if (matchesAnyHost(sites, frame.url)) return frame.url;
    if (!inheritedUrl(frame.url)) return;
    frameId = frame.parentFrameId;
  }
}
/** 先按浏览器给的地址过滤，再注入。名单外框架不执行任何脚本。 */
async function frameDocuments(tab: PageTab, sites: string[]): Promise<{ frames: FrameDocument[]; outside: string[]; skipped: string[] }> {
  const listed = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
  const byId = new Map((listed ?? []).map(frame => [frame.frameId, frame]));
  const frames: FrameDocument[] = []; const outside = new Set<string>(); const skipped: string[] = [];
  for (const frame of listed ?? []) {
    const scopeUrl = frameScope(frame.frameId, byId, sites);
    if (!scopeUrl) {
      try { if (/^https?:/.test(frame.url)) outside.add(new URL(frame.url).hostname); } catch { /* 特殊文档无主机。 */ }
      continue;
    }
    try {
      if (frame.errorOccurred) throw new Error("框架加载失败");
      const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frame.frameId] }, files: ["inject/dom-actuator.js"], injectImmediately: true });
      if (!injected?.documentId) throw new Error("注入没有返回文档编号");
      frames.push({ parentFrameId: frame.parentFrameId, frameId: frame.frameId, documentId: injected.documentId, url: frame.url, scopeUrl });
    } catch (error) {
      const detail = `${redactPageText(frame.url)}（${redactPageText((error as Error).message).slice(0, 500)}）`;
      // 被站点拒绝嵌入或刚移除的子框架，不应连带阻止主页面的操作与读取。
      if (frame.frameId === 0) throw new Error(`主框架注入失败：${detail}`);
      skipped.push(detail);
    }
  }
  return { frames: frames.sort((a, b) => a.frameId - b.frameId), outside: [...outside], skipped };
}
/** CDP 可信输入：收到页面给的坐标后发事件（只用于顶层框架，坐标就是标签页视口的 CSS 像素）。 */
export type TrustedDispatch = (aim: AimPoint, step: ActuatorStep) => Promise<{ nativeChooser?: boolean } | void>;
async function callFrame(tab: PageTab, frame: FrameDocument, command: DomCommand, sites: string[], expiresAt: number, trusted?: TrustedDispatch): Promise<DomReply> {
  if (trusted && frame.frameId === 0 && command.kind === "step") command = { ...command, aim: true };
  const before = command.kind === "step" && command.taskId ? await startChooser(tab.id, frame.documentId, command.taskId, expiresAt) : undefined;
  if (command.kind === "clear") await chooserCommand(tab.id, frame.documentId, { kind: "clear" });
  const [reply] = await chrome.scripting.executeScript({ target: { tabId: tab.id, documentIds: [frame.documentId] }, injectImmediately: true,
    func: (c: DomCommand, allowed: string[], url: string, deadline: number, scopeUrl: string) => (globalThis as typeof globalThis & { __omemActuator: (c: DomCommand, sites: string[], url: string, expiresAt: number, scopeUrl: string) => Promise<DomReply> }).__omemActuator(c, allowed, url, deadline, scopeUrl),
    args: [command, sites, frame.url, expiresAt, frame.scopeUrl] });
  let result = parseDomReply(reply?.result);
  if (trusted && result.ok && result.aim && command.kind === "step") {
    // 先发可信事件，再照常核对文件选择框：点击上传按钮触发的选择框照样能认出来。
    const sent = await trusted(result.aim, command.step);
    const { aim: _aim, ...rest } = result; result = rest;
    // 可信点击直接点在文件输入框上时页面脚本看不到“打开选择框”，由 CDP 的 Page.fileChooserOpened 报出来（原生对话框已被拦下）。
    if (sent?.nativeChooser) result = { ...result, message: "页面打开了文件选择框（原生对话框已拦下），用带 locator 的 upload 步骤把文件交给那个文件输入框" };
  }
  if (before && command.kind === "step" && command.step.action !== "upload") {
    const after = await chooserCommand(tab.id, frame.documentId, { kind: "current" });
    if (after.chooser && (after.chooser.id !== before.chooser?.id || after.at !== before.at)) return {
      ...result, fileChooser: { ...after.chooser, id: `${frame.frameId}:${after.chooser.id}` }, message: "页面想打开文件选择框，用 upload 步骤交文件"
    };
  }
  return result;
}
/** 各框架只交最佳定位层级；全局先比较层级，再判断是否唯一。 */
export function chooseFrame(replies: { frame: FrameDocument; reply: DomReply }[]) {
  const matched = replies.filter(r => r.reply.rank !== undefined);
  const rank = Math.min(...matched.map(r => r.reply.rank!));
  const best = matched.filter(r => r.reply.rank === rank);
  const candidates = best.flatMap(({ frame, reply }) => (reply.candidates ?? []).map(c => ({ ...c,
    ...(frame.frameId !== 0 && { frame: redactPageText(frame.url) }) }))).slice(0, 20);
  return { frame: best.length === 1 && best[0]!.reply.ok ? best[0]!.frame : undefined,
    ambiguous: best.length > 1 || best.some(r => r.reply.reason === "ambiguous"), candidates };
}
/** 文档 id 把定位和执行锁在同一文档；每次调用重新枚举名单内的框架。 */
export async function invokeActuator(tab: PageTab, command: DomCommand, sites: string[], expiresAt = Date.now() + 15_000, trusted?: TrustedDispatch): Promise<DomReply> {
  const { frames, outside, skipped } = await frameDocuments(tab, sites);
  const reply = await runInFrames(tab, command, sites, expiresAt, frames, outside, trusted);
  return skipped.length ? { ...reply, message: [reply.message, `已跳过无法注入的子框架：${skipped.join("；")}`].filter(Boolean).join("\n") } : reply;
}
async function runInFrames(tab: PageTab, command: DomCommand, sites: string[], expiresAt: number, frames: FrameDocument[], outside: string[], trusted?: TrustedDispatch): Promise<DomReply> {
  if (!frames.some(f => f.frameId === 0 && f.url === tab.url)) return { ok: false, reason: "navigation", error: "主页面已跳转，请重新读取" };
  if (command.kind === "step" && command.step.action !== "extract") {
    if (command.step.action === "upload" && !command.step.locator) {
      // 扫描选择框时单帧可能被移除或禁用 MAIN world，不应丢掉其他文档已捕获的选择框。
      const scanned = await Promise.allSettled(frames.map(async frame => ({ frame, reply: command.taskId ? await startChooser(tab.id, frame.documentId, command.taskId, expiresAt) : await chooserCommand(tab.id, frame.documentId, { kind: "current" }) })));
      const current = scanned.flatMap(r => r.status === "fulfilled" ? [r.value] : []);
      const latest = current.filter(r => r.reply.chooser).sort((a, b) => b.reply.at! - a.reply.at!)[0];
      if (!latest) return { ok: false, reason: "unsupported", error: "这个任务还没有文件选择框，请先点击页面上的上传按钮" };
      const reply = await chooserCommand(tab.id, latest.frame.documentId, { kind: "upload", id: latest.reply.chooser!.id, files: command.uploadFiles ?? [] });
      return { ok: reply.ok, ...(reply.error && { error: reply.error, reason: "unsupported" }), ...(reply.ok && { data: { files: command.uploadFiles!.map(f => ({ name: f.name, type: f.type })) } }) };
    }
    if (command.step.action === "scroll" && !command.step.locator && !command.step.point)
      return callFrame(tab, frames[0]!, command, sites, expiresAt);
    const actionCommand = command;
    async function resolvePoint(point: NonNullable<typeof actionCommand.step.point>) {
      let frame = frames[0]!; const step = { ...actionCommand.step, point, locator: undefined };
      for (let depth = 0; depth < 20; depth++) {
        const reply = await callFrame(tab, frame, { kind: "locate", step }, sites, expiresAt);
        if (!reply.ok) return { reply };
        if (!reply.frameTarget) return { frame, point: step.point };
        const target = reply.frameTarget;
        let url: URL | undefined;
        try { url = new URL(target.url); } catch { /* 无 src 框架的地址可能为空，改按真实父链核对。 */ }
        const anonymous = !url || inheritedUrl(url.href);
        if (url && !anonymous && !matchesAnyHost(sites, url)) return { reply: { ok: false, reason: "site", error: `元素在名单外的框架里：${url.hostname || url.protocol}` } as DomReply };
        const children = frames.filter(f => f.parentFrameId === frame.frameId && (anonymous ? inheritedUrl(f.url) && (!url || f.url === url.href) : f.url === url!.href));
        if (anonymous && children.length !== 1) return { reply: { ok: false, reason: children.length ? "ambiguous" : "navigation", error: "这个框架没有可核对地址，请改用元素定位" } as DomReply };
        if (!children.length) return { reply: { ok: false, reason: "navigation", error: "坐标命中的框架地址已变化或文档不可用，请重新读取或改用元素定位" } as DomReply };
        if (children.length > 1) return { reply: { ok: false, reason: "ambiguous", error: "坐标命中的框架地址对应多个文档，请改用元素定位" } as DomReply };
        frame = children[0]!; step.point = target.point;
      }
      return { reply: { ok: false, reason: "unsupported", error: "框架嵌套超过20层" } as DomReply };
    }
    async function executeIn(frame: FrameDocument, point = actionCommand.step.point): Promise<DomReply> {
      let step = { ...actionCommand.step, point };
      if (step.action === "drag" && step.to?.point) {
        const end = await resolvePoint(step.to.point);
        if (end.reply) return end.reply;
        if (end.frame!.frameId !== frame.frameId) return { ok: false, reason: "unsupported", error: "拖拽终点在别的框架里，当前不支持跨框架拖拽" };
        step = { ...step, to: { ...step.to, point: end.point } };
      }
      if (step.action === "drag" && step.to?.locator) {
        const ends = await Promise.all(frames.map(async f => ({ frame: f, reply: await callFrame(tab, f, { kind: "locate", step: { ...step, point: undefined, locator: step.to!.locator } }, sites, expiresAt) })));
        const end = chooseFrame(ends);
        if (end.ambiguous) return { ok: false, reason: "ambiguous", error: "拖拽终点对上多个元素", candidates: end.candidates };
        if (!end.frame) return { ok: false, reason: "missing", error: "找不到拖拽终点" };
        if (end.frame.frameId !== frame.frameId) return { ok: false, reason: "unsupported", error: "拖拽终点在别的框架里，当前不支持跨框架拖拽" };
      }
      return callFrame(tab, frame, { ...actionCommand, step }, sites, expiresAt, trusted);
    }
    if (command.step.point) {
      const found = await resolvePoint(command.step.point);
      return found.reply ?? executeIn(found.frame!, found.point);
    }
    const replies = await Promise.all(frames.map(async frame => ({ frame, reply: await callFrame(tab, frame, { kind: "locate", step: command.step }, sites, expiresAt) })));
    const blocked = replies.find(r => r.reply.login || ["site", "navigation", "timeout"].includes(r.reply.reason ?? ""));
    if (blocked) return blocked.reply;
    const found = chooseFrame(replies);
    if (found.ambiguous) return { ok: false, reason: "ambiguous", error: "对上多个元素，请收窄定位", candidates: found.candidates };
    if (found.frame) return executeIn(found.frame);
    // 不读取名单外文档，所以这里只能报告框架线索，不能声称里面已经匹配到元素。
    return outside.length ? { ok: false, reason: "missing", outsideFrames: outside, error: `名单内未找到元素，页面含名单外的框架：${outside.join("、")}` }
      : { ok: false, reason: "missing", error: "找不到要操作的元素", candidates: replies.flatMap(r => r.reply.candidates ?? []).slice(0, 20) };
  }
  if (command.kind === "read") {
    const sections = await Promise.all(frames.map(async frame => ({ frame, reply: await callFrame(tab, frame, { ...command, start: 0, limit: 2 }, sites, expiresAt) })));
    const failure = sections.find(r => !r.reply.ok); if (failure) return failure.reply;
    let offset = 0; let text = ""; const data: Record<string, unknown[]> = {};
    for (const { frame, reply } of sections) {
      const marker = frame.frameId === 0 ? "" : `\n[iframe <${new URL(frame.scopeUrl).origin}>]\n`;
      const length = reply.textLength ?? reply.text?.length ?? 0;
      const start = Math.max(0, command.start - offset);
      const remaining = command.limit - text.length;
      if (start < marker.length && remaining > 0) text += marker.slice(start, start + remaining);
      const bodyStart = Math.max(0, start - marker.length);
      if (command.limit > text.length && bodyStart < length) {
        const body = await callFrame(tab, frame, { ...command, start: bodyStart, limit: command.limit - text.length }, sites, expiresAt);
        if (!body.ok) return body;
        text += body.text ?? "";
      }
      for (const [key, values] of Object.entries(reply.data ?? {})) if (Array.isArray(values)) data[key] = [...(data[key] ?? []), ...values].slice(0, 100);
      offset += marker.length + length;
    }
    const page = paginateBrowserText(text, 0, command.limit);
    const nextStart = command.start + page.text.length;
    return { ok: true, text: page.text, ...(nextStart < offset && { nextStart }), ...(command.selectors && { data }) };
  }
  const replies = await Promise.all(frames.map(frame => callFrame(tab, frame, command, sites, expiresAt)));
  const failed = replies.find(r => !r.ok); if (failed) return failed;
  if (command.kind === "scene") return { ok: true, text: replies.map((r, i) => (frames[i]!.frameId === 0 ? "" : `\n[iframe <${new URL(frames[i]!.scopeUrl).origin}>]\n`) + (r.text ?? "")).join("").slice(0, 4000) };
  if (command.kind === "step") {
    const data: Record<string, unknown[]> = {};
    for (const reply of replies) for (const [key, values] of Object.entries(reply.data ?? {})) if (Array.isArray(values)) data[key] = [...(data[key] ?? []), ...values].slice(0, 100);
    return { ok: true, data };
  }
  return replies[0]!;
}
export async function actuatorScreenshot(tab: PageTab, sites: string[]): Promise<{ screenshot: string; viewport: NonNullable<DomReply["viewport"]> }> {
  const hidden = await invokeActuator(tab, { kind: "capture-hide" }, sites);
  if (!hidden.ok || !hidden.viewport) throw new Error(hidden.error ?? "没有返回视口大小");
  try { return { screenshot: await captureVisible(tab.id, tab.windowId, { format: "png" }, tab.url), viewport: hidden.viewport }; }
  finally { await invokeActuator(tab, { kind: "capture-restore" }, sites).catch(() => undefined); }
}
/** 现场查询不走任务检查点或登录接管；失败时如实交空摘要，不沿用上一页的正文。 */
export async function actuatorScene(tabId: number, sites: string[]): Promise<string> {
  const page = await chrome.tabs.get(tabId).catch(() => undefined);
  if (page?.id === undefined || !page.url || !matchesAnyHost(sites, page.url)) return "";
  const reply = await invokeActuator(page as chrome.tabs.Tab & { id: number; url: string }, { kind: "scene" }, sites).catch(() => undefined);
  return reply?.ok ? redactPageText(reply.text ?? "").slice(0, 4000) : "";
}
/** 请求留在 MAIN world 用页面登录；后台不会读取 Cookie、Storage 或生成凭据头。 */
export async function actuatorFetch(tabId: number, input: PageFetchInput, signal: AbortSignal): Promise<PageFetchResult> {
  const [injected] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["inject/browser-fetch.js"] });
  signal.throwIfAborted();
  const target = { tabId, documentIds: [injected!.documentId!] };
  const abort = () => { void chrome.scripting.executeScript({ target, world: "MAIN",
    func: (id: string) => (globalThis as typeof globalThis & { __omemBrowserFetchCancel?: (id: string) => void }).__omemBrowserFetchCancel?.(id), args: [input.id]
  }).catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const [reply] = await chrome.scripting.executeScript({ target, world: "MAIN", func: (request: PageFetchInput) =>
      (globalThis as typeof globalThis & { __omemBrowserFetch: (input: PageFetchInput) => Promise<PageFetchResult> }).__omemBrowserFetch(request), args: [input] });
    signal.throwIfAborted();
    const result = reply?.result;
    if (!result || !Number.isInteger(result.status) || result.status < 0 || result.status > 599 || typeof result.text !== "string" || result.text.length > 400_000 || typeof result.contentType !== "string") throw new Error("页面返回的请求结果格式不对");
    return { status: result.status, text: result.text, contentType: result.contentType.slice(0, 256), truncated: result.truncated === true };
  } finally { signal.removeEventListener("abort", abort); }
}
