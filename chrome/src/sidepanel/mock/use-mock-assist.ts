import { computed, onBeforeUnmount, onMounted, reactive, ref, watch, type Ref } from "vue";
import type { BridgeReply } from "../../shared/bridge/bridge-messages";
import { mockEventBus } from "../../shared/mock/mock-connection";
import type { MockHistory } from "../../shared/mock/panel/mock-conversations";
import type { MockEvent } from "../../shared/mock/mock-events";
import { answeredRun, applyHistory, upsertById, type AssistTurn } from "../../shared/mock/panel/mock-history";
import type { MockProposalPreview } from "../../shared/mock/mock-sync-types";
import type { MockContent } from "../../shared/mock/mock-set";
import { proposalCards, type ProposalCard } from "../../shared/mock/panel/mock-view";
import { MockCommandError, type MockTabContext } from "../../shared/mock/panel/use-mock-tab";

// 侧边栏 Mock 页的“和助手说”：发一句话（POST /api/mocks/assist，后台补上页面、场景、样本，带上这台浏览器在
// 助手通道里登记的 id），等助手交回提议，提议画成改动卡，本人选“在这个标签页试试 / 存下来 / 不要”。
// 对话记录以 omem 为准（后台 history 命令：GET /api/mocks/:id/conversation，没有集时按对话 id 读）：
// - 打开、换集、重新连上 omem、一轮跑完、omem 说这段对话有新消息时读一次；先显示本地缓存，读到了整份换成 omem 的；
// - 读不到（离线、接口报错）继续显示缓存，标一句“离线，显示的是上次的记录”；
// - 换了浏览器、清了扩展数据，打开同一个集照样读得到以前的对话。
// 提议怎么到：读回的对话带着这段对话里等着的提议；omem 的 SSE 里 changed/mock-proposal 事件经后台转成
// omem-mock:changed（带 event），这里按对话 id（conversationId）认出是不是这一段对话的，再取详情。runId 只标实际
// 交提议的那次运行，不用它认；同一个集上别人的对话、本人以前的对话交的提议都不显示。同一个提议只留一张卡。
// 对话按集分开：同一个集接着说就是接着改；「新对话」让下一句带 fresh，omem 另起一段，之后接着新的。
// 还没有集时按站点记（omem 每次都新开，这一段里说过的几次都算）。

export type { AssistTurn } from "../../shared/mock/panel/mock-history";

export interface ProposalView {
  setId: string;
  id: string;
  runId: string | null;
  preview: MockProposalPreview;
  cards: ProposalCard[];
  /** 存下来遇到 409：集已经被改过 */
  conflict?: string;
  busy?: "try" | "accept" | "reject";
  error?: string;
}

interface Conversation {
  turns: AssistTurn[];
  waiting: { runId: string; conversationId: string; at: number } | null;
  /** 当前这段对话（最近一次 assist 或读回的）；“在 omem 里看”的链接用它 */
  conversationId: string | null;
  /** 这一段里认的对话 id：有集时只有一个；没有集时每说一次 omem 新开一段，都算这一段的 */
  conversationIds: string[];
  proposals: ProposalView[];
  /** 点了「新对话」、还没发下一句：下一句带 fresh，提议先一条都不认，读回的旧对话也不显示 */
  fresh: boolean;
  /** 「新对话」之前的样子，撤销时放回去 */
  undo: Conversation | null;
  /** 记录从哪来：还没读过、本地缓存、omem、读不到 omem（显示的是缓存） */
  history: "none" | "cache" | "omem" | "offline";
}

const blank = (): Conversation => ({ turns: [], waiting: null, conversationId: null, conversationIds: [], proposals: [], fresh: false, undo: null, history: "none" });

const ENDED = new Set(["done", "failed", "error", "cancelled", "canceled", "stopped", "interrupted"]);
/** 站点那一段的键前缀（还没有集） */
const PAGE_KEY = "page:";

/**
 * 这台浏览器在助手通道里登记的 id：和「选择」发提问同一个取法（omem-bridge:context，按这个窗口当前的标签页）。
 * 没登记过、站点名单为空、当前页不在名单里时后台不给，就不带。
 */
export async function bridgeBrowserId(): Promise<string | undefined> {
  const window = await chrome.windows.getCurrent().catch(() => undefined);
  if (window?.id === undefined) return;
  const reply = (await chrome.runtime.sendMessage({ type: "omem-bridge:context", windowId: window.id }).catch(() => null)) as BridgeReply | null;
  const id = reply?.ok ? reply.browser?.id : undefined;
  return typeof id === "string" && id.length > 0 && id.length <= 128 ? id : undefined;
}

export function useMockAssist(mock: MockTabContext, page: Ref<{ origin: string } | null>, options: { space: () => string | undefined; online?: () => boolean }) {
  // 断言回原类型：提议里的 MockJson 是递归类型，Vue 的深层解包会让类型检查展开不完（TS2589）；运行时仍是响应式的。
  const conversations = reactive(new Map<string, Conversation>()) as unknown as Map<string, Conversation>;
  const sending = ref(false);
  const sendError = ref("");
  /** 本人能用的集（可在 omem 上接着改的）：本地集要先存到 omem */
  const setId = computed(() => mock.currentSetId.value);
  const key = computed(() => setId.value ?? (page.value ? PAGE_KEY + page.value.origin : ""));
  /** 每个键最近一次读对话的序号：慢的旧回答不盖新的 */
  const syncSeq = new Map<string, number>();
  let eventTimer = 0;

  function conversation(id = key.value): Conversation {
    let item = conversations.get(id);
    if (!item) {
      item = blank();
      conversations.set(id, item);
    }
    return item;
  }

  /** 键对应的集 id：站点那一段没有 */
  const setOf = (conversationKey: string) => (conversationKey.startsWith(PAGE_KEY) ? undefined : conversationKey);

  /** 这条提议是不是这一段对话的：按对话 id 对；点了「新对话」还没开口时一条都不认 */
  function belongs(talk: Conversation, conversationId: string | null | undefined): boolean {
    return !talk.fresh && !!conversationId && talk.conversationIds.includes(conversationId);
  }

  /**
   * 把后台给的一份对话放进这个键：omem 的为准；缓存只在还没读到 omem 之前用；读不到 omem 时已经读到过的留着，
   * 只标离线。别处另起了新对话（有集时 omem 的当前对话换了一段）：这里的记录和卡片一起换掉。
   */
  function apply(conversationKey: string, history: MockHistory): void {
    const talk = conversation(conversationKey);
    const result = applyHistory(talk, history, !setOf(conversationKey));
    if (!result) return;
    if (result.switched) {
      talk.proposals = [];
      talk.waiting = null;
    }
    Object.assign(talk, result.state);
    // 读回的对话带着这段里还等着的提议：和事件同一个入口取详情，同一张卡不会出两遍
    for (const item of result.show) void showProposal(item.setId, item.id, conversationKey);
  }

  /**
   * 读这个键的对话：先缓存（还没显示过东西时），再问 omem。助手新建的集（预留 id）刚换成当前集时，
   * 接着用交那份提议的那一段（还在站点那一段里）：先把它的对话 id 和记录带过来。
   */
  async function sync(conversationKey = key.value): Promise<void> {
    const id = setOf(conversationKey);
    if (!conversationKey || id?.startsWith("local-")) return;
    const my = (syncSeq.get(conversationKey) ?? 0) + 1;
    syncSeq.set(conversationKey, my);
    const talk = conversation(conversationKey);
    if (id && !talk.conversationIds.length && !talk.fresh) {
      const carrier = [...conversations.values()].find((other) => other !== talk && other.proposals.some((item) => item.setId === id));
      if (carrier) {
        talk.conversationId = carrier.conversationId;
        talk.conversationIds = [...carrier.conversationIds];
        talk.turns = [...carrier.turns];
      }
    }
    const args = id ? { id } : {};
    if (talk.history === "none") {
      const cached = await mock.command("history", { ...args, cached: true }).catch(() => null);
      if (cached && syncSeq.get(conversationKey) === my) apply(conversationKey, cached);
    }
    const live = await mock.command("history", args).catch(() => null);
    if (live && syncSeq.get(conversationKey) === my) apply(conversationKey, live);
  }

  // 换到一个集（或一个站点）就备好它的对话并读一次：提议事件按对话认，本人还没说过话的集也要收得到
  watch(key, (value) => {
    if (!value) return;
    conversation(value);
    void sync(value);
  }, { immediate: true });
  // 重新连上 omem（或从离线缓存恢复）：还没读到 omem 的这段再读一次
  watch(() => options.online?.() ?? true, (online, before) => {
    if (online && before === false && key.value && current.value?.history !== "omem") void sync(key.value);
  });
  const current = computed(() => (key.value ? conversations.get(key.value) ?? null : null));
  /** “助手在看”那一行：发出后到交回提议或读回它的回答为止 */
  const waitingShown = computed(() => {
    const talk = current.value;
    return !!talk?.waiting && !answeredRun(talk.turns, talk.waiting.runId);
  });

  /** 提议的基础内容：集还在原版本时就是它；试用中 get 拿到的是提议本身，所以在试用前读、存在卡上。 */
  async function baseContent(id: string): Promise<MockContent | undefined> {
    if (mock.state.value?.preview?.id === id) return undefined;
    try {
      return (await mock.command("get", { id })).content;
    } catch {
      return undefined; // 预留的新集在 omem 上还没有
    }
  }

  /** 读一条提议的详情并放进对应对话；已处理的从对话里收起。 */
  async function showProposal(target: string, proposalId: string, conversationKey: string): Promise<void> {
    let preview: MockProposalPreview;
    try {
      preview = await mock.command("proposal", { id: target, proposal: proposalId });
    } catch {
      return;
    }
    const talk = conversation(conversationKey);
    // 详情是最终依据：不是这段对话的（或者读的时候本人刚点了「新对话」）不显示；已经显示着的照常更新状态
    const shown = talk.proposals.some((item) => item.id === proposalId);
    if (!shown && !belongs(talk, preview.conversationId)) return;
    if (preview.status !== "pending") {
      const at = talk.proposals.findIndex((item) => item.id === proposalId);
      if (at >= 0) talk.proposals.splice(at, 1);
      return;
    }
    const cards = proposalCards(await baseContent(target), preview);
    const view: ProposalView = { setId: target, id: proposalId, runId: preview.runId, preview, cards };
    // 事件和“读回的对话”可能同时读同一份：等完再找一次，同一个提议只留一张卡
    talk.proposals = upsertById(talk.proposals, view);
    // 这段对话有提议到了就不再“等着”：提议的 runId 可能是助手另起的运行，不强求对上
    talk.waiting = null;
  }

  /** 后台转来的提议事件：是这段对话的（对话 id 对得上），或者是已经显示着的那张（状态变了），就读出来。 */
  function onEvent(event: MockEvent): void {
    if (event.type !== "changed" || event.entity !== "mock-proposal") return;
    for (const [conversationKey, talk] of conversations) {
      const mine = talk.proposals.some((item) => item.id === event.proposalId) || belongs(talk, event.conversationId);
      if (mine) {
        void showProposal(event.id, event.proposalId, conversationKey);
        return;
      }
    }
  }

  // omem 的事件：这一轮跑完了（读回助手的回答；没交提议就说一句，不让“等着”一直挂着）；
  // 某段对话有了新消息（conversation 事件）：是这里认的就合并到 600 毫秒后读一次
  const onBus = (raw: Event) => {
    const event = (raw as CustomEvent<MockEvent>).detail;
    if (event.type === "conversation") {
      if (!current.value || !key.value || !belongs(current.value, event.conversationId)) return;
      window.clearTimeout(eventTimer);
      const conversationKey = key.value;
      eventTimer = window.setTimeout(() => void sync(conversationKey), 600);
      return;
    }
    if (event.type !== "run" || !ENDED.has(event.status)) return;
    for (const [conversationKey, talk] of conversations) {
      if (talk.waiting?.runId !== event.runId) continue;
      // 提议的事件可能比 run 结束晚一点到：等两秒再判断
      const runId = event.runId;
      window.setTimeout(async () => {
        if (talk.waiting?.runId !== runId) return;
        await sync(conversationKey);
        if (talk.waiting?.runId !== runId) return;
        talk.waiting = null;
        talk.turns.push(event.status === "done"
          ? { role: "note", at: Date.now(), text: "助手这一轮没有交回改动。可以换个说法再说一次。" }
          : { role: "note", at: Date.now(), tone: "danger", text: "助手这一轮没跑完（" + event.status + "）。可以再说一次。" });
      }, 2000);
    }
  };
  onMounted(() => mockEventBus.addEventListener("event", onBus));
  onBeforeUnmount(() => {
    window.clearTimeout(eventTimer);
    mockEventBus.removeEventListener("event", onBus);
  });

  async function send(text: string): Promise<boolean> {
    const words = text.trim();
    if (!words || sending.value || !key.value) return false;
    const id = setId.value ?? undefined;
    if (id?.startsWith("local-")) {
      sendError.value = "这个集只在这台浏览器里：先在管理页把它存到 omem，助手才能改它";
      return false;
    }
    const talk = conversation();
    sending.value = true;
    sendError.value = "";
    try {
      const space = id ? undefined : options.space();
      const fresh = talk.fresh;
      const browser = await bridgeBrowserId();
      const reply = await mock.command("assist", { text: words, ...(id ? { setId: id } : {}), ...(space ? { space } : {}), ...(fresh ? { fresh: true } : {}), ...(browser ? { browser } : {}) });
      talk.fresh = false;
      talk.undo = null;
      talk.turns.push({ role: "me", text: words, at: Date.now() });
      // omem 不认这台浏览器（没连上通道、不属于本人）：照常发问，只在对话里轻轻说一句
      if (reply.browserIgnored) talk.turns.push({ role: "note", kind: "browser", at: Date.now(), text: "助手这次用不了这台浏览器：" + String(reply.browserIgnored).slice(0, 200) });
      talk.waiting = { runId: reply.runId, conversationId: reply.conversationId, at: Date.now() };
      talk.conversationId = reply.conversationId;
      // 有集时 omem 续接同一段（fresh 时是新的一段，旧的不再认）；没有集时每次新开，都算这一段的
      talk.conversationIds = id || fresh ? [reply.conversationId] : [...new Set([...talk.conversationIds, reply.conversationId])];
      return true;
    } catch (error) {
      sendError.value = (error as Error).message;
      return false;
    } finally {
      sending.value = false;
    }
  }

  /**
   * 新对话：清掉这里的记录和提议卡，下一句带 fresh（omem 另起一段，旧的留在 omem 里）。
   * 发下一句之前可以撤销（放回原来的记录，接着原来那段）。
   */
  function reset(): void {
    if (!key.value) return;
    const before = conversation();
    if (before.fresh) return;
    conversations.set(key.value, { ...blank(), fresh: true, undo: before });
    sendError.value = "";
  }

  /** 撤销「新对话」：还没发下一句时才有 */
  function undoReset(): void {
    const talk = current.value;
    if (key.value && talk?.fresh && talk.undo) conversations.set(key.value, talk.undo);
  }

  async function act(item: ProposalView, op: "try" | "accept" | "reject"): Promise<void> {
    item.busy = op;
    item.error = "";
    try {
      if (op === "try") {
        await mock.command("try", { id: item.setId, proposal: item.id });
        return;
      }
      const result = await mock.command(op, { id: item.setId, proposal: item.id });
      const talk = conversation();
      talk.proposals = talk.proposals.filter((proposal) => proposal.id !== item.id);
      if (op === "accept") {
        talk.turns.push({ role: "note", tone: "ok", at: Date.now(), text: `存下来了：${item.cards[0]?.title ?? "助手的改动"}${result.revision ? `（第 ${result.revision} 版）` : ""}` });
        // 新建的集（预留 id）存下来以后选上它，这一页接着用
        if (!mock.state.value?.setIds.includes(item.setId)) await mock.change({ kind: "sets", ids: [item.setId] }).catch(() => undefined);
      }
    } catch (error) {
      if (error instanceof MockCommandError && error.status === 409) item.conflict = "集已经被别人改过，这份改动的目标变了。";
      else item.error = (error as Error).message;
    } finally {
      item.busy = undefined;
    }
  }

  /** 409 以后“重新套一次”：接着对话让助手在最新版本上再交一份（omem 只在目标没变时自动重套）。 */
  async function redo(item: ProposalView): Promise<void> {
    const ok = await send(`集已经被改过，请在最新版本上重新套一次刚才的改动（${item.cards.map((card) => card.title).join("、")}）。`);
    if (ok) {
      const talk = conversation();
      talk.proposals = talk.proposals.filter((proposal) => proposal.id !== item.id);
    }
  }

  return { current, waitingShown, sending, sendError, send, reset, undoReset, act, redo, onEvent, sync };
}

export type MockAssistContext = ReturnType<typeof useMockAssist>;
