import { nextTick, ref } from "vue";
import { del, get, post } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { fmt } from "../../../lib/time";
import { toast } from "../../../store";
import type { Delivery, Hook, Plugin } from "./plugin-details";

export function usePluginHooks(load: () => Promise<void>) {
  /** Cards with 详情 open. */
  const open = ref<Record<string, boolean>>({});
  /** A callback's secret right after it was made: shown this once. */
  const freshHook = ref<{ key: string; secret: string; legacyUrl: string } | null>(null);
  /** Recent deliveries per callback (`<plugin>/<name>`); null while loading. */
  const deliveries = ref<Record<string, Delivery[] | null>>({});
  const allDeliveries = ref<Record<string, boolean>>({});
  const deliverySeq: Record<string, number> = {};
  const openLog = ref<string | null>(null);

  type Need = { key: string; text: string; detail?: string; tone: "warn" | "danger"; act?: () => void; actText?: string; to?: string };
  /** What waits for the owner on this plugin, shown on the card's face. */
  function needs(p: Plugin): Need[] {
    const out: Need[] = [];
    if (p.trust === "required") out.push({ key: "trust", text: "带代码，你确认之前不运行", tone: "warn" });
    if (p.trust === "changed") out.push({ key: "trust", text: p.linked && !p.permissions.credential ? "链接的目录换了，要重新确认才运行" : "代码改过，要重新确认才运行", tone: "warn" });
    for (const h of p.hooks ?? []) {
      const name = hookName(h);
      if (!h.secret) out.push({ key: `hook:${h.name}`, text: `回调“${name}”还没有密钥，外部平台还接不进来`, tone: "warn", act: () => showHook(p, h), actText: "去生成" });
      else if (h.lastDelivery?.status === "failed") out.push({ key: `hook:${h.name}`, text: `回调“${name}”最近一次投递处理失败`, detail: h.lastDelivery.error ?? undefined, tone: "danger", act: () => showHook(p, h), actText: "查看" });
    }
    for (const m of p.mcp) if (m.missing.length) out.push({ key: `mcp:${m.name}`, text: `MCP“${m.name}”还要填：${m.missing.join("、")}`, tone: "warn", to: "/agents?tab=mcp", actText: "去填" });
    for (const r of p.rules) if (!r.id && r.error) out.push({ key: `rule:${r.file}`, text: `规则“${r.name}”没有创建`, detail: r.error, tone: "warn" });
    for (const f of p.flows ?? []) if (f.error) out.push({ key: `flow:${f.id}`, text: `流程“${f.id}”没有加入`, detail: f.error, tone: "warn" });
    return out;
  }

  // ------------------------------------------------------------------ callbacks

  const hookKey = (p: Plugin, h: Hook) => `${p.id}/${h.name}`;
  const hookName = (h: Hook) => h.label || h.name;
  /** The address to give the platform: the server's (`webUrl`), or where this page was opened from. */
  const hookUrl = (h: Hook) => h.url ?? `${location.origin}${h.headerPath}`;
  const loopback = (url: string) => {
    try {
      const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
      return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
    } catch {
      return false;
    }
  };
  const hookHeader = (h: Hook) => (h.secretHeader === "authorization" ? "Authorization: Bearer " : `${h.secretHeader}: `);
  const when = (at: string | number) => fmt(at, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  function secretState(h: Hook) {
    if (!h.secret) return "还没有密钥";
    return `密钥生成于 ${when(h.secret.createdAt)} · ${h.secret.usedAt ? `上次使用 ${when(h.secret.usedAt)}` : "还没用过"}`;
  }
  const DELIVERY: Record<string, { text: string; tone: "ok" | "danger" | "accent" | "" }> = {
    done: { text: "已处理", tone: "ok" },
    failed: { text: "失败", tone: "danger" },
    running: { text: "处理中", tone: "accent" },
    pending: { text: "排队中", tone: "accent" },
    admitting: { text: "受理中", tone: "accent" },
    duplicate: { text: "重复", tone: "" },
  };
  const deliveryStatus = (d: Delivery) => (d.status === "pending" && d.attempts > 0 ? { text: "等待重试", tone: "accent" as const } : DELIVERY[d.status] ?? { text: d.status, tone: "" as const });
  function deliveryNote(d: Delivery) {
    if (d.error) return d.error;
    if (d.status === "duplicate") return "同一投递又发了一次，沿用前一次的结果";
    return [d.attempts > 1 ? `第 ${d.attempts} 次尝试` : "", d.durationMs != null && d.status === "done" ? `用时 ${d.durationMs} ms` : ""].filter(Boolean).join(" · ");
  }

  /** Why a request was refused before it became a delivery, in the owner's words. */
  const refusedWhy = (status: number) => status === 401 ? "密钥不对" : status === 429 ? "来得太频繁" : status === 409 ? "同一个投递编号、内容不同"
    : status === 413 || status === 431 || status === 414 ? "请求太大" : status >= 500 ? "当时没能收下" : "请求不符合这个回调的约定";
  async function loadDeliveries(p: Plugin, h: Hook) {
    const key = hookKey(p, h), seq = (deliverySeq[key] = (deliverySeq[key] ?? 0) + 1);
    if (!deliveries.value[key]) deliveries.value[key] = null;
    try {
      const [list, refused] = await Promise.all([get<Delivery[]>(`/api/plugins/${p.id}/hooks/${h.name}/deliveries`),
        get<{ lastRefused: Hook["lastRefused"] }>(`/api/plugins/${p.id}/hooks/${h.name}/refused`).catch(() => null)]);
      if (deliverySeq[key] !== seq) return;
      if (refused) h.lastRefused = refused.lastRefused;
      deliveries.value[key] = list;
      const last = list.find((d) => d.status !== "duplicate");
      h.lastDelivery = last ? { at: last.receivedAt, status: last.status, error: last.error } : null;
    } catch (e) {
      if (deliverySeq[key] !== seq) return;
      deliveries.value[key] = [];
      toast((e as Error).message, "error");
    }
  }
  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(`已复制${what}`, "ok");
    } catch {
      toast("复制失败，请手动选中复制", "error");
    }
  }
  async function makeSecret(p: Plugin, h: Hook) {
    if (h.secret && !(await confirmDialog(`重新生成“${hookName(h)}”的密钥？`, { message: "旧密钥立即失效，外部平台要换用新密钥才能继续投递。", okText: "重新生成" }))) return;
    try {
      const r = await post<{ secret: string; path: string; legacyUrl: string | null }>(`/api/plugins/${p.id}/hooks/${h.name}/secret`);
      freshHook.value = { key: hookKey(p, h), secret: r.secret, legacyUrl: r.legacyUrl ?? `${location.origin}${r.path}` };
      await load();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  async function revokeSecret(p: Plugin, h: Hook) {
    if (!(await confirmDialog(`撤销“${hookName(h)}”的密钥？`, { message: "外部平台之后用这个密钥投递会被拒绝；已经收下的投递不受影响。", okText: "撤销" }))) return;
    try {
      await del(`/api/plugins/${p.id}/hooks/${h.name}/secret`);
      if (freshHook.value?.key === hookKey(p, h)) freshHook.value = null;
      await load();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }

  // ------------------------------------------------------------------ 详情

  function setOpen(p: Plugin, on: boolean) {
    open.value[p.id] = on;
    if (on) for (const h of p.hooks ?? []) if (deliveries.value[hookKey(p, h)] === undefined) void loadDeliveries(p, h);
  }
  /** From a note on the card's face: open 详情 at that callback. */
  async function showHook(p: Plugin, h: Hook) {
    setOpen(p, true);
    await nextTick();
    const el = document.getElementById(`hook-${p.id}-${h.name}`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
    el?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }

  return {
    open, freshHook, deliveries, allDeliveries, openLog, needs, hookKey, hookName, hookUrl, loopback, hookHeader,
    when, secretState, deliveryStatus, deliveryNote, refusedWhy, loadDeliveries, copy, makeSecret, revokeSecret,
    setOpen,
  };
}
