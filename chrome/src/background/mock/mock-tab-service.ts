import { injectPageBridge } from "../page-hook-registration.ts";
import { compileMockSets, advanceMockFlows, matchMockInterface, type CompiledInterface } from "../../shared/mock/mock-compile.ts";
import { currentMockConnection, connectionChanged } from "../../shared/mock/mock-connection.ts";
import { emptyChoices, readProjectRuntime, readReproduction, reproductionLink, reproductionParam } from "../../shared/mock/mock-session.ts";
import { MOCK_CHANGED, type MockCommand, type MockPageView } from "../../shared/mock/mock-messages.ts";
import { parseSampleBody } from "../../shared/network/page-hook-protocol.ts";
import { MOCK_ENGINE_SYNC, parseHit, type HookHit, type MockEnginePayload } from "../../shared/mock/mock-hook-wire.ts";
import { mockAssistFields, mockContentFromSamples, sampleFromEvent } from "../../shared/mock/panel/mock-samples.ts";
import { redactUrl } from "../../shared/recording/recording.ts";
import { mockSetDetail, summaryOf, type MockSet, type MockSetSummary } from "../../shared/mock/mock-sync-types.ts";
import { createTabOperationQueue } from "../tab-operation-queue.ts";
import { createMockTabStore, type StoredMockTab } from "./mock-tab-store.ts";
import { appendHit, appendSample, forgetObservations, getHits, getSamples, sampleCount, resetSamples } from "./mock-observations.ts";
import { changeMockChoice } from "./mock-choice.ts";
import { joinConversationMessages, mockConversationStore, mockSiteKey, type MockHistory } from "../../shared/mock/panel/mock-conversations.ts";

type Connection = Awaited<ReturnType<typeof currentMockConnection>>;
interface Page {
  url: URL; title: string; state: StoredMockTab; sets: MockSet[]; summaries: MockSetSummary[]; offline: boolean;
  connection: Connection; entries: CompiledInterface[];
}
type Dependencies = {
  isCdp: () => Promise<boolean>;
  configure: (tab: number) => Promise<void>;
};
const ownerOf = (p: Page) => JSON.stringify([p.state.owner, p.url.origin]);

/** 按 id 覆盖原位置；预留集在试用期间也能从本页的列表和详情入口读到。 */
function effectiveSets<T extends MockSetSummary>(saved: T[], preview: T | null): T[] {
  if (!preview) return saved;
  const sets = new Map(saved.map(set => [set.id, set]));
  sets.set(preview.id, preview);
  return Array.from(sets.values());
}

// 已保存的集按需取最新详情；试用集的列表项自带正文，预留 id 无需去服务器查详情。
function pageCatalog(p: Page): (MockSetSummary | MockSet)[] {
  return effectiveSets<MockSetSummary | MockSet>(p.summaries, p.state.preview);
}

function endTrial(state: StoredMockTab) {
  Object.assign(state, state.beforeTrial);
  delete state.beforeTrial;
  state.preview = null;
}

export function createMockTabService(deps: Dependencies) {
  const store = createMockTabStore();
  const conversations = mockConversationStore(chrome.storage.local);
  const queue = createTabOperationQueue();
  const pages = new Map<number, Page>();
  const notify = (tabId: number, event?: unknown) => chrome.runtime.sendMessage({ type: MOCK_CHANGED, tabId, event }).catch(() => undefined);
  const push = (tabId: number) => chrome.tabs.sendMessage(tabId, { type: MOCK_ENGINE_SYNC }).catch(() => undefined);
  function compile(p: Page) {
    const available = effectiveSets(p.sets, p.state.preview);
    const sets = p.state.setIds.flatMap(id => available.find(set => set.id === id) ?? []);
    const choices = Object.fromEntries(sets.map(({ id }) => [id, { ...emptyChoices(), ...p.state.selections[id], overrides: { ...p.state.selections[id]?.overrides, ...p.state.drafts[id] }, remembered: p.state.remembered[id] ?? {} }]));
    p.entries = p.state.enabled ? compileMockSets(sets, choices) : [];
  }

  async function load(tab: number, refresh = false): Promise<Page> {
    const info = await chrome.tabs.get(tab);
    const url = URL.parse(info.url ?? info.pendingUrl ?? "");
    if (!url || !["http:", "https:"].includes(url.protocol)) {
      pages.delete(tab);
      throw new Error("请选一个网页标签页");
    }
    url.searchParams.delete(reproductionParam);
    const prior = pages.get(tab);
    if (!refresh && prior && prior.url.origin === url.origin && prior.url.pathname === url.pathname) {
      prior.url = url;
      prior.title = info.title ?? "";
      return prior;
    }
    const connection = await currentMockConnection();
    if (prior?.url.origin !== url.origin || prior.url.pathname !== url.pathname || prior.connection.owner !== connection.owner) pages.delete(tab);
    const state = await store.load(tab, url.origin, connection.owner);
    const list = await connection.sync.list(url.href).catch(error => { pages.delete(tab); throw error; });
    // 即使试用中换了所选集，刷新后结束试用也要能立刻编译原组合。
    const selected = new Set([...state.setIds.filter(id => id !== state.preview?.id), ...(state.beforeTrial?.setIds ?? [])]);
    const sets = await Promise.all(list.sets.filter(s => selected.has(s.id)).map(s => connection.sync.get(s.id, s.revision)))
      .catch(error => { pages.delete(tab); throw error; });
    const p = { url, title: info.title ?? "", state, sets, summaries: list.sets, offline: list.offline, connection, entries: [] };
    compile(p);
    pages.set(tab, p);
    return p;
  }
  async function fetchSelected(p: Page, ids: string[]) {
    const missing = p.summaries.filter(s => ids.includes(s.id) && !p.sets.some(set => set.id === s.id));
    p.sets.push(...await Promise.all(missing.map(s => p.connection.sync.get(s.id, s.revision))));
  }

  async function view(tab: number, p: Page): Promise<MockPageView> {
    const count = await sampleCount(tab, p.state.sampleSession);
    const { beforeTrial, ...state } = p.state;
    return { state, compiled: p.entries, offline: p.offline, sampleCount: count,
      sets: pageCatalog(p).map(set => "content" in set ? summaryOf(set) : set) };
  }
  async function refresh(tab: number, event?: unknown) {
    try { await queue(tab, () => load(tab, true)); }
    finally { await deps.configure(tab); void push(tab); void notify(tab, event); }
  }
  function invalidate(event?: unknown) {
    for (const tab of pages.keys()) void refresh(tab, event).catch(() => undefined);
  }
  async function engine(p?: Page): Promise<MockEnginePayload> {
    const cdp = await deps.isCdp();
    // 页面只知道该变体要进沙箱，脚本原文留在扩展里。
    const entries = cdp ? [] : (p?.entries ?? []).map(e => e.variant.script ? { ...e, variant: { ...e.variant, script: "sandbox" } } : e);
    return { enabled: p?.state.enabled ?? true, cdp, sampling: p?.state.sampling ?? false, entries };
  }
  async function handleHit(tab: number, p: Page, e: CompiledInterface, hit: HookHit) {
    await appendHit(tab, ownerOf(p), { setId: e.setId, interfaceId: e.interfaceId, variantId: e.variant.id,
      method: hit.method, url: redactUrl(hit.url), at: Date.now(), patchMiss: hit.patchMiss, returned: hit.returned, reason: e.reason });
    const content = effectiveSets(p.sets, p.state.preview).find(s => s.id === e.setId)?.content;
    if (hit.returned && !hit.patchMiss && content?.flows.length) {
      const choices = p.state.selections[e.setId] ?? emptyChoices();
      const selection = { ...choices, remembered: p.state.remembered[e.setId] ?? {} };
      const next = advanceMockFlows(content, selection, e, hit.body);
      if (next !== selection) {
        p.state.selections[e.setId] = { ...choices, flows: next.flows ?? {} };
        p.state.remembered[e.setId] = next.remembered ?? {};
        compile(p);
        await store.save(tab, p.state);
        void push(tab);
      }
    }
    void notify(tab);
  }
  async function handleHook(type: string, message: Record<string, unknown>, sender: chrome.runtime.MessageSender) {
    const tab = sender.tab!.id!;
    return queue(tab, async () => {
      const p = await load(tab, type === "omem-mock:open-link");
      if (!sender.url || new URL(sender.url).origin !== p.url.origin) return { engine: await engine() };
      if (type === "omem-mock:open-link" && sender.frameId === 0) {
        try {
          const raw = new URL(sender.url).searchParams.get(reproductionParam);
          if (raw === null) return {};
          const combination = readReproduction(raw, p.offline ? null : p.connection.server, p.summaries.filter(s => s.space !== null).map(s => s.id));
          await fetchSelected(p, combination.setIds);
          endTrial(p.state);
          Object.assign(p.state, combination, { preview: null, drafts: {}, remembered: {}, notice: undefined });
        } catch (error) { p.state.notice = error instanceof SyntaxError ? "复现组合格式无效" : String(error); }
        compile(p);
        await store.save(tab, p.state);
        await deps.configure(tab);
        void notify(tab);
      }
      if (type === "omem-mock:project-runtime" && sender.frameId === 0) {
        const runtime = readProjectRuntime(message.json);
        if (runtime) { p.state.runtime = runtime; await store.save(tab, p.state); void notify(tab); }
      }
      if (type === "omem-mock:sample-body" && p.state.sampling) {
        const b = parseSampleBody(message.json);
        if (b && await deps.isCdp()) {
          // Fetch 域的替换在页面钩子以下；采样只把真实响应作为“真实”变体的来源。
          const e = matchMockInterface(p.entries, { ...b, body: b.requestBody });
          if (e && !(e.variant.passthrough && e.variant.patch === undefined && !e.variant.headers && !e.variant.status)) return {};
        }
        const sample = b && sampleFromEvent(b, p.url.href);
        if (sample) { await appendSample(tab, p.state.sampleSession, sample); void notify(tab); }
      }
      if (type === "omem-mock:hook-hit" && !await deps.isCdp()) {
        const report = parseHit(message.raw);
        const e = report && matchMockInterface(p.entries, report.hit);
        if (e && report && e.setId === report.hit.setId && e.interfaceId === report.hit.interfaceId && e.variant.id === report.hit.variantId) {
          await handleHit(tab, p, e, report.hit);
        }
      }
      return type === "omem-mock:hook-engine" || type === "omem-mock:hook-hit" ? { engine: await engine(p) } : {};
    });
  }

  /**
   * 「和助手说」的对话记录，以 omem 为准、本地缓存兜底（shared/mock/panel/mock-conversations.ts）：
   * - cached：只读缓存（侧边栏先显示用），不发请求；
   * - 有集：读 GET /api/mocks/:id/conversation；omem 上还没有、但缓存里记着一段（助手新建的集刚存下来，对话还挂在
   *   站点那一段上）时，按对话 id 读那一段；
   * - 没有集：按缓存里这个站点记下的几段对话 id 逐段读，合成一列；
   * - 读到了整份换掉缓存；没连接、断线、接口报错（含旧版 omem 没有这个接口的 404）都退回缓存（source "offline"），由界面标一句。
   */
  async function history(p: Page, setId: string | undefined, cachedOnly: boolean): Promise<MockHistory> {
    const owner = p.connection.owner;
    const key = setId ?? mockSiteKey(p.url.origin);
    const cached = owner ? await conversations.cached(owner, key).catch(() => null) : null;
    const fallback = (source: MockHistory["source"]): MockHistory => ({ conversationId: cached?.conversationId ?? null,
      conversationIds: cached?.conversationIds ?? [], messages: cached?.messages ?? [], proposals: [], source });
    if (cachedOnly) return fallback("cache");
    if (!owner || setId?.startsWith("local-")) return fallback("offline");
    const { sync } = p.connection;
    try {
      let live: Omit<MockHistory, "source">;
      if (setId) {
        const reply = await sync.conversation({ setId });
        const known = !reply.conversationId && cached?.conversationId ? await sync.conversation({ conversationId: cached.conversationId }) : null;
        const use = known?.conversationId ? known : reply;
        live = { ...use, conversationIds: use.conversationId ? [use.conversationId] : [] };
      } else {
        const parts = await Promise.all((cached?.conversationIds ?? []).map((id) => sync.conversation({ conversationId: id })));
        const kept = parts.filter((part) => part.conversationId);
        live = { conversationId: kept.at(-1)?.conversationId ?? null, conversationIds: kept.map((part) => part.conversationId!),
          messages: joinConversationMessages(kept.map((part) => part.messages)), proposals: kept.flatMap((part) => part.proposals) };
      }
      await conversations.saveHistory(owner, key, live).catch(() => undefined);
      return { ...live, source: "omem" };
    } catch {
      return fallback("offline");
    }
  }

  async function command(m: MockCommand) {
    const tab = m.tabId;
    let reload = false;
    let changed = false;
    const value = await queue(tab, async () => {
      const p = await load(tab);
      const { state, connection: { sync } } = p;
      const samples = () => getSamples(tab, state.sampleSession);
      switch (m.op) {
        case "state": return view(tab, p);
        case "hits": return getHits(tab, ownerOf(p));
        case "site": return sync.location(p.url.href);
        case "get": {
          const set = pageCatalog(p).find(set => set.id === m.id);
          return set && "content" in set ? set : sync.get(m.id);
        }
        case "revisions": return sync.revisions(m.id);
        case "proposals": return sync.proposals(m.id);
        case "history": return history(p, m.id, m.cached === true);
        case "proposal": return sync.preview(m.id, m.proposal);
        case "samples": return samples();
        case "link":
          if (!p.connection.server || !state.setIds.length || state.preview || state.setIds.some(id => Object.keys(state.drafts[id] ?? {}).length) || state.setIds.some(id => !p.sets.find(s => s.id === id)?.space)) {
            throw new Error("请选择已存到同一个 omem 的集");
          }
          return reproductionLink(p.url.href, p.connection.server, state);
        case "assist": {
          const results = await chrome.scripting.executeScript({ target: { tabId: tab },
            func: () => Array.from(document.scripts).slice(0, 60).map(s => s.src.slice(0, 2048)) }).catch(() => []);
          const scripts = results[0]?.result;
          const matches = await sync.location(p.url.href);
          if (m.setId?.startsWith("local-")) throw new Error("请先将本地集存到 omem，再让助手修改");
          const reply = await sync.assist({ pageTitle: p.title.slice(0, 500), pageUrl: redactUrl(p.url.href), text: m.text, setId: m.setId,
            space: m.space ?? (matches.length === 1 ? matches[0].space : undefined), sceneId: m.setId ? state.selections[m.setId]?.scene : undefined,
            ...(m.fresh ? { fresh: true } : {}),
            // 只收通道登记的 id 的形状（1–128 字符），不是字符串的当没带；omem 认不认由它自己判断
            ...(typeof m.browser === "string" && m.browser.length > 0 && m.browser.length <= 128 ? { browser: m.browser } : {}),
            ...mockAssistFields(await samples(), Array.isArray(scripts) ? scripts.filter(s => typeof s === "string").slice(0, 60) : [], p.url.href) });
          // 记下这个集当前的对话：侧边栏关了再开时按它认提议（omem 对同一人同一集续接这一段，fresh 时换成新的）
          // 还没有集时按站点记（omem 每次都新开一段，这几段都算这个站点的）
          await conversations.remember(p.connection.owner, m.setId ?? mockSiteKey(p.url.origin), reply.conversationId, Date.now(), !m.setId).catch(() => undefined);
          return reply;
        }
        case "publish": reload = true; return sync.publishLocal(m.id, m.space);
        case "create": reload = true; return sync.create(m.space, m.data);
        case "save": reload = true; return sync.update(m.id, m.baseRevision, m.data, m.note);
        case "delete": reload = true; return sync.remove(m.id, m.baseRevision);
        case "revert": reload = true; return sync.revert(m.id, m.revision, m.baseRevision);
        case "accept": case "reject": {
          const result = await sync.decide(m.id, m.proposal, m.op);
          // 助手新建的集（预留 id）存下来以后，提议所在的对话就是这个集的当前对话
          if (m.op === "accept" && result.conversationId) {
            const known = await conversations.current(p.connection.owner, m.id);
            if (!known) await conversations.remember(p.connection.owner, m.id, result.conversationId).catch(() => undefined);
          }
          if (state.preview?.id === m.id) {
            if (m.op === "reject") endTrial(state);
            else { state.preview = null; delete state.beforeTrial; }
          }
          await store.save(tab, state);
          reload = true; return result;
        }
        case "try": {
          const proposal = await sync.preview(m.id, m.proposal);
          endTrial(state);
          const { enabled, setIds, selections, drafts, remembered } = state;
          state.beforeTrial = structuredClone({ enabled, setIds, selections, drafts, remembered });
          state.preview = mockSetDetail(proposal.result, { id: m.id, space: proposal.space, revision: proposal.baseRevision });
          state.setIds = [...setIds.filter(id => id !== m.id), m.id];
          state.enabled = true;
          break;
        }
        case "endTrial": endTrial(state); break;
        case "change": {
          const mutation = m.mutation;
          const ids = mutation.kind === "sets" ? mutation.ids : "setId" in mutation ? [mutation.setId] : [];
          await fetchSelected(p, ids.filter(id => id !== state.preview?.id));
          changeMockChoice(state, mutation, effectiveSets(p.sets, state.preview));
          break;
        }
        case "sampling": state.sampling = m.enabled; break;
        case "sampleScene": state.sampling = true; break;
      }
      compile(p);
      await store.save(tab, state, m.op === "change" && !state.preview);
      changed = true;
      if (m.op === "sampling") return (await samples()).length;
      if (m.op === "sampleScene") return mockContentFromSamples(await samples());
      return view(tab, p);
    });
    if (reload) {
      await refresh(tab);
      for (const other of pages.keys()) if (other !== tab) void refresh(other).catch(() => undefined);
    } else if (changed) {
      await deps.configure(tab);
      const response = await push(tab);
      if (!response && (!await deps.isCdp() || m.op === "sampling" || m.op === "sampleScene")) {
        await injectPageBridge(tab).catch(() => { throw new Error("请先授权访问此站点，再应用 Mock 或采样"); });
        await push(tab);
      }
      void notify(tab);
    }
    return value;
  }
  function install() {
    chrome.runtime.onStartup.addListener(() => void resetSamples());
    chrome.tabs.onRemoved.addListener(tab => {
      void queue(tab, async () => { pages.delete(tab); await Promise.all([store.remove(tab), forgetObservations(tab)]); });
    });
    chrome.tabs.onActivated.addListener(({ tabId }) => { void refresh(tabId).catch(() => undefined); });
    chrome.tabs.onUpdated.addListener((tab, change) => {
      if (change.status !== "loading" && !change.url) return;
      void queue(tab, async () => {
        const p = await load(tab, true);
        if (change.status === "loading") { p.state.runtime = null; await store.save(tab, p.state); }
      }).finally(async () => {
        await deps.configure(tab);
        if (change.url) { void push(tab); void notify(tab); }
      }).catch(() => undefined);
    });
    chrome.storage.onChanged.addListener((changes, area) => { if (connectionChanged(changes, area)) invalidate(); });
    chrome.runtime.onMessage.addListener((m, sender, reply) => {
      const type = m?.type;
      const surface = sender.url?.startsWith(chrome.runtime.getURL(""));
      if (surface && type === "omem-mock:invalidate") { invalidate(m.event); return; }
      const ui = surface && type === "omem-mock:command" && Number.isInteger(m.tabId);
      const hook = typeof sender.tab?.id === "number" && ["hook-engine", "open-link", "project-runtime", "sample-body", "hook-hit"].some(k => type === "omem-mock:" + k);
      if (!ui && !hook) return;
      const call = ui ? command(m).then(value => ({ ok: true, value })) : handleHook(type, m, sender);
      void call.then(reply).catch(async error => {
        const current = ui && error.status === 409 && m.id ? await (await currentMockConnection()).sync.get(m.id).catch(() => undefined) : undefined;
        reply({ ok: false, error: String(error.message ?? error), status: error.status, current });
      });
      return true;
    });
  }
  return { install, entries: (tab: number) => pages.get(tab)?.entries ?? [], enabled: (tab: number) => pages.get(tab)?.state.enabled ?? true,
    invalidate, cdpHit: (tab: number, e: CompiledInterface, hit: HookHit) => queue(tab, async () => {
      const p = pages.get(tab);
      if (p && p.entries.includes(e)) await handleHit(tab, p, e, hit);
    }) };
}
