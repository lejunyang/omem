import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { pageProbe } from "../../background/ui-probe-page";
import { originPattern } from "../../shared/connections";
import { previewIdOf } from "../../shared/pick/pick-proto";
import { findingProtoComment, pageChange, type WalkAnswer, type WalkDone, type WalkFinding, type WalkProto, type WalkSpace } from "../../shared/pick/walk";
import type { WalkMarkReply } from "../../inject/walk-marks";
import type { OmemContext } from "../use-omem";
import { useWebTab } from "../use-web-tab";

// 「走查」分段的状态和副作用（界面在 WalkPanel.vue，纯函数在 shared/pick/walk.ts）：
// 在当前标签页采页面快照（background/ui-probe-page.ts 的同一套采集，侧边栏直接注入，不经助手和后台），
// 交给 omem 的 POST /api/uidesign/walk，留着每个标签页上一次的结果（切走再回来还在，侧边栏关了就没了）；
// 点问题时注入 inject/walk-marks.js 在页面上框元素。
//
// 边界：
// - 采集要这个站点的权限（optional_host_permissions），没有时由本人点「授权这个站点」当场申请（要用户手势，
//   所以申请是那次点击里的第一个 await）。浏览器内置页面、扩展商店里读不了。
// - 原型的预览页（/pv/<id>/…）切过来时先问一次 omem（不带快照），知道能不能和确认的版本对照，开关才显示；
//   别的页面只在本人点「走查这一页」时才把地址发给 omem。
// - 页面刷新、地址变了以后清单里的元素多半对不上：结果留着，提示重新走查（shared/pick/walk.ts 的 pageChange）。

/** 走查到了哪一步；error 带一句原因和能做的事（授权站点、选空间、重试）。 */
export type WalkPhase = "idle" | "preparing" | "reading" | "checking" | "done" | "error";
export type WalkProblem = { text: string; action?: "grant" | "retry" | "connect"; detail?: string };

export interface TabWalk {
  tabId: number;
  /** 走查时的地址和这个标签页当时加载过几次（页面变没变就比这两样） */
  url: string;
  loads: number;
  phase: WalkPhase;
  problem?: WalkProblem;
  /** 页面对应好几个空间、或没对应上：让本人选一个 */
  choose?: { reason: "none" | "many"; spaces: WalkSpace[]; message: string };
  /** 本人选过的空间（下次走查同一个标签页沿用） */
  space?: string;
  result?: WalkDone;
  /** 选中的那条问题（页面上框着的），找不到元素的那几条 */
  selected?: string;
  missing: string[];
}

/** 一次快照最多这么大（和 omem 那边、助手通道里页面快照的预算一样） */
const PROBE_CHARS = 3 * 1024 * 1024;
const MARKS_FILE = "inject/walk-marks.js";
const MARKS_PORT = "omem-walk-marks";

export function useWalk(omem: OmemContext) {
  const webTab = useWebTab();
  const walks = reactive(new Map<number, TabWalk>());
  /** 每个标签页开始加载的次数：页面刷新、跳转都会加一，比走查时的次数大就是“页面刷新过” */
  const loads = reactive(new Map<number, number>());
  /** 原型预览页能对照的版本（切到预览页时问一次 omem） */
  const offer = ref<WalkProto | null>(null);
  const compareOn = ref(false);
  let offerSeq = 0;

  const tab = computed(() => webTab.tab.value);
  const current = computed<TabWalk | null>(() => (tab.value ? walks.get(tab.value.id) ?? null : null));
  /** 上一次走查以后页面变了没有：reloaded / moved / null */
  const changed = computed(() => {
    const walk = current.value;
    const now = tab.value;
    if (!walk?.result || !now) return null;
    return pageChange({ url: walk.url, loadedAt: walk.loads }, { url: now.url, loadedAt: loads.get(now.id) ?? 0 });
  });
  const busy = computed(() => ["preparing", "reading", "checking"].includes(current.value?.phase ?? ""));
  const isPreview = computed(() => !!tab.value && !!previewIdOf(tab.value.url));

  const onUpdated = (tabId: number, change: { status?: string }) => {
    if (change.status === "loading") loads.set(tabId, (loads.get(tabId) ?? 0) + 1);
  };
  const onRemoved = (tabId: number) => {
    walks.delete(tabId);
    loads.delete(tabId);
  };
  // 页面里的标记连过来的端口（inject/walk-marks.ts）：握着它，侧边栏关了端口就断，页面上的标记跟着撤
  const ports = new Set<chrome.runtime.Port>();
  const onConnect = (port: chrome.runtime.Port) => {
    if (port.name !== MARKS_PORT || port.sender?.id !== chrome.runtime.id) return;
    ports.add(port);
    port.onDisconnect.addListener(() => ports.delete(port));
  };
  onMounted(() => {
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.runtime.onConnect.addListener(onConnect);
  });
  onBeforeUnmount(() => {
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
    chrome.runtime.onConnect.removeListener(onConnect);
    for (const port of ports) port.disconnect();
  });

  // 原型的预览页：问 omem 这个原型有没有确认的版本、这个场景有没有快照，有就显示“和确认的版本对照”的开关
  watch(
    () => [tab.value?.url ?? "", omem.status.value.state] as const,
    async ([url, state]) => {
      const seq = ++offerSeq;
      offer.value = null;
      if (!url || state !== "ok" || !previewIdOf(url)) return;
      const answer = await omem.walk({ url }).catch(() => null);
      if (seq === offerSeq && answer && "proto" in answer && answer.proto) offer.value = answer.proto;
    },
    { immediate: true }
  );

  function entry(tabId: number, url: string): TabWalk {
    let walk = walks.get(tabId);
    if (!walk) {
      walk = { tabId, url, loads: loads.get(tabId) ?? 0, phase: "idle", missing: [] };
      walks.set(tabId, walk);
    }
    return walks.get(tabId)!;
  }

  function fail(walk: TabWalk, problem: WalkProblem): void {
    walk.phase = "error";
    walk.problem = problem;
  }

  /** 走查当前标签页：问空间和规范 → 采快照 → 检查。space 是本人在“选一个空间”里选的。 */
  async function run(space?: string): Promise<void> {
    const target = tab.value;
    if (!target) return;
    const walk = entry(target.id, target.url);
    if (busy.value) return;
    if (space) walk.space = space;
    walk.choose = undefined;
    walk.problem = undefined;
    walk.selected = undefined;
    walk.missing = [];
    if (omem.status.value.state !== "ok") return fail(walk, { text: omem.active.value ? "omem 还没连上：在顶上重试或重新登录后再走查" : "先在管理页连接 omem", action: "connect" });
    const granted = await chrome.permissions.contains({ origins: [originPattern(target.url)] }).catch(() => false);
    if (!granted) return fail(walk, { text: `扩展还不能读 ${new URL(target.url).host} 的页面：授权这个站点后再走查`, action: "grant" });
    try {
      walk.phase = "preparing";
      // 视口宽度：空间按宽度分规范时（手机宽度用移动端那份），第一步就选对认组件用的规范
      const width = (await chrome.tabs.get(target.id).catch(() => null))?.width;
      const ask = { url: target.url, ...(walk.space ? { space: walk.space } : {}), ...(width ? { width } : {}) };
      const ready = await omem.walk(ask);
      if (ready.state !== "ready") return settle(walk, ready);
      walk.phase = "reading";
      let probe: string;
      try {
        probe = await pageProbe(target.id, ready.collect);
      } catch (error) {
        return fail(walk, { text: "读不了这个页面：浏览器内置页面、扩展商店和没加载完的页面读不了，刷新后再试", action: "retry", detail: (error as Error).message });
      }
      const collected = JSON.parse(probe) as { ok: boolean; error?: string };
      if (!collected.ok) return fail(walk, { text: `页面里的采集没成功：${collected.error ?? "原因不明"}`, action: "retry" });
      if (probe.length > PROBE_CHARS) return fail(walk, { text: "页面太大，快照超过了 3 MB：先收起长列表、或换一个内容少一点的状态再走查", action: "retry" });
      walk.phase = "checking";
      const baseline = compareOn.value && offer.value?.baseline ? offer.value.baseline : undefined;
      const done = await omem.walk({ ...ask, probe, ...(baseline ? { baseline } : {}) });
      // 走查期间切走了也照样记在原来那个标签页上；地址和加载次数记采快照时的
      walk.url = target.url;
      walk.loads = loads.get(target.id) ?? 0;
      settle(walk, done);
    } catch (error) {
      fail(walk, { text: (error as Error).message, action: "retry" });
    }
  }

  function settle(walk: TabWalk, answer: WalkAnswer): void {
    if (answer.state === "done") {
      walk.phase = "done";
      walk.result = answer;
      return;
    }
    if (answer.state === "choose-space") {
      walk.phase = "error";
      walk.choose = { reason: answer.reason, spaces: answer.spaces, message: answer.message };
      return;
    }
    if (answer.state === "ready") return fail(walk, { text: "omem 没有检查页面（版本太旧？）", action: "retry" });
    // 没有规范、规范读不了：说清在哪里补（omem 的空间设置「界面设计」、规范页），再走查
    fail(walk, { text: answer.state === "no-spec" ? `${answer.message}：在 omem 的空间设置「界面设计」里选一份规范后再走查` : `${answer.message}。在 omem 的设计页「规范」里改好后再走查` });
  }

  /** 「授权这个站点」：必须在点击里直接申请（第一个 await），给了就接着走查。 */
  async function grant(): Promise<void> {
    const target = tab.value;
    if (!target) return;
    const ok = await chrome.permissions.request({ origins: [originPattern(target.url)] }).catch(() => false);
    if (ok) await run();
  }

  /** 在页面上框出一条问题的元素：scroll 为真（点中）时滚到看得见；悬停时 hover 为真，只临时框一下。 */
  async function mark(finding: WalkFinding | null, label: string, how: "select" | "hover" | "unhover"): Promise<WalkMarkReply | null> {
    const walk = current.value;
    const target = tab.value;
    if (!walk || !target) return null;
    if (how === "select" && finding) walk.selected = finding.id;
    if (!finding?.sel && how !== "unhover") return null;
    try {
      await chrome.scripting.executeScript({ target: { tabId: target.id }, files: [MARKS_FILE] });
      const [reply] = await chrome.scripting.executeScript({
        target: { tabId: target.id },
        func: (sel: string | null, text: string, mode: string) => {
          const api = (globalThis as typeof globalThis & { __omemWalkMarks?: { show(s: string, l: string, scroll: boolean): unknown; hover(s: string | null, l: string): unknown } }).__omemWalkMarks;
          if (!api) return null;
          return mode === "select" ? api.show(sel ?? "", text, true) : api.hover(sel, text);
        },
        args: [how === "unhover" ? null : finding?.sel ?? null, label, how]
      });
      const result = (reply?.result ?? null) as WalkMarkReply | null;
      if (how === "select" && finding && result && !result.found && !walk.missing.includes(finding.id)) walk.missing.push(finding.id);
      return result;
    } catch {
      if (how === "select" && finding && !walk.missing.includes(finding.id)) walk.missing.push(finding.id);
      return null;
    }
  }

  /** 撤掉页面上的标记（切回「选择」、重新走查时） */
  async function clearMarks(): Promise<void> {
    const target = tab.value;
    if (current.value) current.value.selected = undefined;
    if (!target) return;
    await chrome.scripting.executeScript({
      target: { tabId: target.id },
      func: () => (globalThis as typeof globalThis & { __omemWalkMarks?: { clear(): void } }).__omemWalkMarks?.clear()
    }).catch(() => undefined);
  }

  /** 忽略一条（可记成规范的例外，要写理由）：omem 改好以后本地跟着改，摘要按本地状态重算。返回提议 id 或出错原因。 */
  async function ignore(finding: WalkFinding, note: string, exception: boolean): Promise<{ proposal?: string; error?: string }> {
    try {
      const [result] = await omem.updateFindings([{ id: finding.id, status: "ignored", ...(note.trim() ? { note: note.trim() } : {}), ...(exception ? { exception: true } : {}) }]);
      if (!result || result.error) return { error: result?.error ?? "omem 没有回答" };
      finding.status = "ignored";
      if (note.trim()) finding.note = note.trim();
      return result.proposal ? { proposal: result.proposal } : {};
    } catch (error) {
      return { error: (error as Error).message };
    }
  }

  /** 重新打开忽略过的一条 */
  async function reopen(finding: WalkFinding): Promise<string | null> {
    try {
      const [result] = await omem.updateFindings([{ id: finding.id, status: "open" }]);
      if (!result || result.error) return result?.error ?? "omem 没有回答";
      finding.status = "open";
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }

  /** 「提给原型」：这条问题连同元素记成原型的一条批注（先在页面上量一下元素的位置作定位）。 */
  async function toProto(finding: WalkFinding, label: string): Promise<{ seq?: number; error?: string }> {
    const walk = current.value;
    const protoId = walk?.result?.proto?.id ?? offer.value?.id;
    if (!walk?.result || !protoId) return { error: "这一页不是原型的预览" };
    const placed = await mark(finding, label, "select");
    const at = placed?.found && placed.rect && placed.viewport ? { rect: placed.rect, viewport: placed.viewport } : undefined;
    try {
      const result = await omem.protoComment(protoId, findingProtoComment(finding, walk.url, at));
      return { seq: result.seq };
    } catch (error) {
      return { error: (error as Error).message };
    }
  }

  return { tab, current, changed, busy, offer, compareOn, isPreview, run, grant, mark, clearMarks, ignore, reopen, toProto, ready: webTab.ready };
}

export type WalkContext = ReturnType<typeof useWalk>;
