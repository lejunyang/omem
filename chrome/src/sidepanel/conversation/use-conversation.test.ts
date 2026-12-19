import { afterEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import type { ConversationDetail, ConversationTurn } from "../../shared/omem-client.ts";
import type { OmemContext } from "../use-omem.ts";
import { createConversation, pendingTurn } from "./use-conversation.ts";

vi.mock("vue", async original => ({
  ...await original<typeof import("vue")>(),
  onBeforeUnmount: vi.fn()
}));

const question = { id: "q", role: "user", text: "哪一条响应有问题？", runId: "r" };
const answer = { id: "a", role: "assistant", text: "第二条" };
const turn = { conversationId: "thread-a", messageId: question.id, runId: "r" };
const done = { messages: [question, answer] };
const key = "omem.sidepanel.conversation.account-a";
const tick = () => vi.advanceTimersByTimeAsync(0);

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function harness(stored: Record<string, unknown> = {}) {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  const get = vi.fn().mockResolvedValue(stored);
  const set = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("chrome", { storage: { session: { get, set } }, runtime: {} });
  const account = ref("account-a");
  const conversation = vi.fn<() => Promise<ConversationDetail>>().mockResolvedValue(done);
  const turnStatus = vi.fn().mockResolvedValue({ status: "queued" });
  const followUp = vi.fn<() => Promise<ConversationTurn>>();
  const chat = createConversation({
    account, conversation, turnStatus, followUp, webUrl: (path: string) => path
  } as unknown as OmemContext);
  return { chat, account, get, set, conversation, turnStatus, followUp };
}

describe("侧边栏里的对话", () => {
  it("上一轮、过程消息和前台回执都不能结束本轮等候", () => {
    const messages = [answer, question, { ...answer, meta: { interim: true } }, { ...answer, meta: { front: true } }];
    expect(pendingTurn({ messages }, turn)).toEqual({ waiting: true, working: false, runId: "r" });
    expect(pendingTurn({ ...done, working: { runId: "next" } }, turn).waiting).toBe(true);
    expect(pendingTurn({ ...done, front: [{ runId: "next", status: "queued" }] }, turn).waiting).toBe(true);
    expect(pendingTurn(done, turn).waiting).toBe(false);
    const note = { ...question, runId: null, meta: { demo: { kind: "stop" } } };
    expect(pendingTurn({ messages: [note] }, { conversationId: "demo" }).waiting).toBe(false);
  });

  it.each([undefined, null, "", " ", { 0: "thread-a" }, "x".repeat(201)])("空或不合法的编号忽略，不回写 %j", async value => {
    const { chat, set, conversation } = harness({ [key]: value });
    await tick();
    chat.open({ conversationId: "" });
    expect(chat.latest.value).toBe("");
    expect(set).not.toHaveBeenCalled();
    expect(conversation).not.toHaveBeenCalled();
  });

  it("只保存对话编号，恢复时等用户打开才取消息，账号切换清空内容和草稿", async () => {
    const { chat, set, account, conversation } = harness({ [key]: "old" });
    await tick();
    expect(chat.latest.value).toBe("old");
    expect(conversation).not.toHaveBeenCalled();
    chat.open(turn);
    await tick();
    expect(set.mock.calls[0]?.[0]).toEqual({ [key]: "thread-a" });
    expect(chat.messages.value).toEqual(done.messages);
    chat.draft.value = "草稿";
    account.value = "account-b";
    await tick();
    expect(chat.current.value).toBeNull();
    expect(chat.latest.value).toBe("");
    expect(chat.messages.value).toEqual([]);
    expect(chat.draft.value).toBe("");
  });

  it("关闭或切换账号后丢弃迟到的读回，停止轮询", async () => {
    const { chat, account, conversation } = harness();
    let finish!: (detail: ConversationDetail) => void;
    conversation.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    chat.open(turn);
    account.value = "account-b";
    finish({ messages: [question] });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(chat.messages.value).toEqual([]);
    expect(conversation).toHaveBeenCalledTimes(1);
    conversation.mockResolvedValue({ messages: [question] });
    chat.open(turn);
    await tick();
    chat.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(conversation).toHaveBeenCalledTimes(2);
  });

  it("读取中断后自动重试，任务失败时给出原因并停止轮询", async () => {
    const { chat, conversation, turnStatus } = harness();
    conversation.mockRejectedValueOnce(new Error("离线")).mockResolvedValue({ messages: [question] });
    turnStatus.mockResolvedValue({ status: "failed", error: "任务失败" });
    chat.open(turn);
    await tick();
    expect(chat.notice.value).toContain("离线");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(chat.notice.value).toBe("任务失败");
    expect(chat.waiting.value).toBe(false);
    expect(conversation).toHaveBeenCalledTimes(2);
  });

  it("只追问文字。关掉又打开同一对话时不重复发，收到正式回答后停止刷新", async () => {
    const { chat, followUp, conversation } = harness();
    const next = { ...question, id: "q2", text: "看响应头" };
    let finish!: (result: ConversationTurn) => void;
    followUp.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    chat.open(turn);
    await tick();
    chat.draft.value = " 看响应头 ";
    const posting = chat.followUp();
    chat.close();
    chat.open(turn);
    await chat.followUp();
    expect(followUp.mock.calls).toEqual([["thread-a", "看响应头"]]);
    conversation.mockResolvedValueOnce({ messages: [...done.messages, next] })
      .mockResolvedValue({ messages: [...done.messages, next, { ...answer, id: "a2" }] });
    finish({ ...turn, messageId: "q2" });
    await posting;
    expect(chat.draft.value).toBe("");
    expect(chat.waiting.value).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(chat.messages.value.at(-1)?.id).toBe("a2");
    expect(chat.waiting.value).toBe(false);
    expect(conversation).toHaveBeenCalledTimes(3);
  });
});
