import { computed, onBeforeUnmount, onMounted, reactive, ref, watch, type Ref } from "vue";
import { mockEventBus } from "../shared/mock-connection";
import type { MockEvent } from "../shared/mock-events";
import type { MockProposalPreview } from "../shared/mock-sync-types";
import type { MockContent } from "../shared/mock-set";
import { proposalCards, type ProposalCard } from "../shared/mock-view";
import { MockCommandError, type MockTabContext } from "../shared/use-mock-tab";

// 侧边栏 Mock 页的“和助手说”：发一句话（POST /api/mocks/assist，后台补上页面、场景、样本），等助手交回提议，
// 提议画成改动卡，本人选“在这个标签页试试 / 存下来 / 不要”。
// 提议怎么到：omem 的 SSE 里 changed/mock-proposal 事件经后台转成 omem-mock:changed（带 event），这里按 runId
// 或集 id 认出是不是这一段对话的，再取详情；不自己轮询 omem。这一轮跑完却没交提议，从同一页面的事件总线（run 事件）知道。
// 对话按集分开：同一个集接着说就是接着改（omem 那边同一人同一集回到同一个会话）；还没有集时按站点记。
// 记录只在侧边栏的内存里：关掉侧边栏再开，等着的提议从 omem 重新读回来（proposals），说过的话不再显示。

export interface AssistTurn {
  role: "me" | "note";
  text: string;
  tone?: "default" | "danger" | "ok";
}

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
  conversationId: string | null;
  proposals: ProposalView[];
}

const ENDED = new Set(["done", "failed", "error", "cancelled", "canceled", "stopped", "interrupted"]);

export function useMockAssist(mock: MockTabContext, page: Ref<{ origin: string } | null>, options: { space: () => string | undefined }) {
  // 断言回原类型：提议里的 MockJson 是递归类型，Vue 的深层解包会让类型检查展开不完（TS2589）；运行时仍是响应式的。
  const conversations = reactive(new Map<string, Conversation>()) as unknown as Map<string, Conversation>;
  const sending = ref(false);
  const sendError = ref("");
  /** 本人能用的集（可在 omem 上接着改的）：本地集要先存到 omem */
  const setId = computed(() => mock.currentSetId.value);
  const key = computed(() => setId.value ?? (page.value ? "page:" + page.value.origin : ""));

  function conversation(id = key.value): Conversation {
    let item = conversations.get(id);
    if (!item) {
      item = { turns: [], waiting: null, conversationId: null, proposals: [] };
      conversations.set(id, item);
    }
    return item;
  }
  // 换到一个集（或一个站点）就备好它的对话：提议事件按对话认，本人还没说过话的集也要收得到
  watch(key, (value) => value && conversation(value), { immediate: true });
  const current = computed(() => (key.value ? conversations.get(key.value) ?? null : null));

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
    if (preview.status !== "pending") {
      const at = talk.proposals.findIndex((item) => item.id === proposalId);
      if (at >= 0) talk.proposals.splice(at, 1);
      return;
    }
    const cards = proposalCards(await baseContent(target), preview);
    const view: ProposalView = { setId: target, id: proposalId, runId: preview.runId, preview, cards };
    // 事件和“读回等着的提议”可能同时读同一份：等完再找一次，同一个提议只留一张卡
    const at = talk.proposals.findIndex((item) => item.id === proposalId);
    if (at >= 0) talk.proposals.splice(at, 1, { ...talk.proposals[at], ...view });
    else talk.proposals.push(view);
    // 等着的这一轮有提议到了就不再“等着”：提议的 runId 可能是工具调用自己的运行（外部 Agent 交的），不强求对上
    talk.waiting = null;
  }

  /** 换到一个集时把 omem 上还等着处理的提议读回来（关掉侧边栏再开也看得到）。 */
  async function loadPending(): Promise<void> {
    const id = setId.value;
    if (!id || id.startsWith("local-")) return;
    const conversationKey = key.value;
    const list = await mock.command("proposals", { id }).catch(() => []);
    for (const item of list.filter((proposal) => proposal.status === "pending").slice(-5)) await showProposal(id, item.id, conversationKey);
  }
  watch(() => [setId.value, mock.state.value?.preview?.id] as const, ([id], previous) => {
    if (id !== previous?.[0]) void loadPending();
  }, { immediate: true });

  /** 后台转来的提议事件：是这一轮的（runId 对得上），或是当前集的，就读出来。 */
  function onEvent(event: MockEvent): void {
    if (event.type !== "changed" || event.entity !== "mock-proposal") return;
    for (const [conversationKey, talk] of conversations) {
      const mine = (event.runId && talk.waiting?.runId === event.runId) || talk.proposals.some((item) => item.id === event.proposalId) || conversationKey === event.id;
      if (mine) {
        void showProposal(event.id, event.proposalId, conversationKey);
        return;
      }
    }
  }

  // 这一轮跑完了却没交提议：在对话里说一句，不让“等着”一直挂着
  const onBus = (raw: Event) => {
    const event = (raw as CustomEvent<MockEvent>).detail;
    if (event.type !== "run" || !ENDED.has(event.status)) return;
    for (const talk of conversations.values()) {
      if (talk.waiting?.runId !== event.runId) continue;
      // 提议的事件可能比 run 结束晚一点到：等两秒再判断
      const runId = event.runId;
      window.setTimeout(() => {
        if (talk.waiting?.runId !== runId) return;
        talk.waiting = null;
        talk.turns.push(event.status === "done"
          ? { role: "note", text: "助手这一轮说完了，没有交回改动。可以在 omem 里看它说了什么，或者换个说法再说一次。" }
          : { role: "note", tone: "danger", text: "助手这一轮没跑完（" + event.status + "）。可以再说一次。" });
      }, 2000);
    }
  };
  onMounted(() => mockEventBus.addEventListener("event", onBus));
  onBeforeUnmount(() => mockEventBus.removeEventListener("event", onBus));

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
      const reply = await mock.command("assist", { text: words, ...(id ? { setId: id } : {}), ...(space ? { space } : {}) });
      talk.turns.push({ role: "me", text: words });
      talk.waiting = { runId: reply.runId, conversationId: reply.conversationId, at: Date.now() };
      talk.conversationId = reply.conversationId;
      return true;
    } catch (error) {
      sendError.value = (error as Error).message;
      return false;
    } finally {
      sending.value = false;
    }
  }

  /** 新对话：只清这里的记录和等着的提议卡（omem 那边同一个集仍回到原来的会话，见说明）。 */
  function reset(): void {
    if (key.value) conversations.set(key.value, { turns: [], waiting: null, conversationId: null, proposals: [] });
    sendError.value = "";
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
        talk.turns.push({ role: "note", tone: "ok", text: `存下来了：${item.cards[0]?.title ?? "助手的改动"}${result.revision ? `（第 ${result.revision} 版）` : ""}` });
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

  return { current, sending, sendError, send, reset, act, redo, onEvent };
}

export type MockAssistContext = ReturnType<typeof useMockAssist>;
