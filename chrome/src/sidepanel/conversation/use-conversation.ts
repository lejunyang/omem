import { computed, inject, onBeforeUnmount, provide, ref, shallowRef, watch, type InjectionKey } from "vue";
import { getStorageItems, setStorageItems } from "../../shared/extension-storage.ts";
import type { ConversationDetail, ConversationMessage, ConversationTurn } from "../../shared/omem-client.ts";
import type { OmemContext } from "../use-omem.ts";

/** “已经答过”只看最新一次提问后面的正式消息。过程消息和上一轮的回答都不能结束等候。 */
export function pendingTurn(detail: ConversationDetail, turn: ConversationTurn) {
  const messages = detail.messages;
  let last = messages.length - 1;
  while (last >= 0 && messages[last].role !== "user") last--;
  const answered = messages.slice(last + 1).some(m => m.role === "assistant" && !m.meta?.interim && !m.meta?.front);
  const working = !!detail.working || !!detail.front?.length;
  const latest = messages[last];
  const runId = detail.working?.runId ?? latest?.runId ?? (turn.messageId === latest?.id ? turn.runId : null);
  // 演示里的选择和结束记录只留在时间线上，用户明确交给助手整理时才有要等的回答。
  const note = latest?.meta?.demo && latest.meta.demo.kind !== "organize" && !runId;
  return { waiting: working || (!note && !answered && (!!latest || !!turn.messageId)), working, runId };
}

const storageKey = (account: string) => "omem.sidepanel.conversation." + account;
const KEY: InjectionKey<Conversation> = Symbol("omem-side-conversation");
export type Conversation = ReturnType<typeof createConversation>;

/** 选择、诊断、录制和演示共用。浏览器会话里只记最近的对话编号，消息每次从对应账号重新读。 */
export function createConversation(omem: OmemContext) {
  const latest = ref("");
  const current = ref<ConversationTurn | null>(null);
  const messages = shallowRef<ConversationMessage[]>([]);
  const draft = ref("");
  const notice = ref("");
  const waiting = ref(false);
  const loading = ref(false);
  const sending = ref(false);
  const ready = ref(false);
  const link = computed(() => current.value ? omem.webUrl("/ask/" + encodeURIComponent(current.value.conversationId)) : null);
  let timer = 0;
  let read: AbortController | undefined;
  let generation = 0;
  let failures = 0;
  // 关掉面板不会撤销已经发出的追问。重新打开同一对话时等原请求完成，避免重复发送。
  const posting = new Map<string, symbol>();

  function stopReading() {
    clearTimeout(timer);
    read?.abort();
    loading.value = false;
  }

  function close() {
    generation++;
    stopReading();
    current.value = null;
    messages.value = [];
    waiting.value = ready.value = sending.value = false;
    notice.value = "";
    failures = 0;
  }

  watch(omem.account, async account => {
    close();
    posting.clear();
    draft.value = latest.value = "";
    if (!account) return;
    const key = storageKey(account);
    const stamp = generation;
    const data = await getStorageItems(chrome.storage.session, key).catch(() => null);
    const id = data?.[key];
    if (stamp === generation && typeof id === "string" && id.trim() && id.length <= 200) latest.value = id;
  }, { immediate: true, flush: "sync" });
  onBeforeUnmount(close);

  async function refresh() {
    const turn = current.value;
    if (!turn || sending.value) return;
    stopReading();
    const { signal } = read = new AbortController();
    loading.value = true;
    try {
      const detail = await omem.conversation(turn.conversationId, signal);
      if (signal.aborted) return;
      messages.value = detail.messages.filter(m => m.role === "assistant" || m.role === "user");
      ready.value = true;
      failures = 0;
      notice.value = "";
      const state = pendingTurn(detail, turn);
      waiting.value = state.waiting;
      if (state.waiting && !state.working && state.runId) {
        // 部分账号能读对话、不能查看运行，查不到不影响继续读对话。
        const run = await omem.turnStatus(state.runId, signal).catch(() => undefined);
        if (signal.aborted) return;
        if (run && ["failed", "cancelled", "done"].includes(run.status)) {
          waiting.value = false;
          notice.value = run.error || (run.status === "cancelled" ? "这次任务已取消。" : "这轮已经结束，暂时没有回复。");
        }
      }
      if (waiting.value) timer = window.setTimeout(refresh, 2000);
    } catch (error) {
      if (signal.aborted) return;
      notice.value = "读取对话失败，" + (error as Error).message;
      if (++failures < 3) timer = window.setTimeout(refresh, 4000);
      else waiting.value = false;
    } finally {
      if (!signal.aborted) loading.value = false;
    }
  }

  function open(turn: ConversationTurn) {
    const account = omem.account.value;
    if (!account || !turn.conversationId?.trim() || turn.conversationId.length > 200) return;
    close();
    if (latest.value !== turn.conversationId) draft.value = "";
    current.value = turn;
    latest.value = turn.conversationId;
    sending.value = posting.has(turn.conversationId);
    void setStorageItems(chrome.storage.session, { [storageKey(account)]: latest.value }).catch(() => undefined);
    void refresh();
  }

  async function followUp() {
    const turn = current.value;
    const text = draft.value.trim();
    if (!turn || !ready.value || sending.value || waiting.value || !text) return;
    stopReading();
    const id = turn.conversationId;
    const token = Symbol();
    posting.set(id, token);
    const stillOpen = () => current.value?.conversationId === id && posting.get(id) === token;
    sending.value = true;
    notice.value = "";
    try {
      const next = await omem.followUp(turn.conversationId, text);
      if (posting.get(id) === token && latest.value === id && draft.value.trim() === text) draft.value = "";
      if (!stillOpen()) return;
      current.value = { ...next, conversationId: id };
      waiting.value = true;
    } catch (error) {
      if (stillOpen()) {
        sending.value = false;
        if (!ready.value) await refresh();
        if (stillOpen()) notice.value = "追问没有发出，" + (error as Error).message;
      }
      return;
    } finally {
      if (stillOpen()) sending.value = false;
      if (posting.get(id) === token) posting.delete(id);
    }
    await refresh();
  }

  return { open, close, latest, current, messages, link, draft, waiting, sending, ready, loading, notice, refresh, followUp };
}

export function provideConversation(omem: OmemContext) {
  const conversation = createConversation(omem);
  provide(KEY, conversation);
  return conversation;
}

export function useConversation() {
  const conversation = inject(KEY);
  if (!conversation) throw new Error("对话需要侧边栏的连接");
  return conversation;
}
