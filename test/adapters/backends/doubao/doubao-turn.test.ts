import { afterEach, expect, it, vi } from "vitest";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { runDoubao, setDoubaoFetchForTests } from "../../../../src/adapters/backends/doubao/doubao.ts";

const profile = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "example" });
const context = { home: ".", app: { appId: "app", secret: "" }, credential: { token: "test", appId: "app", userId: "ann" } };
const ok = (data: unknown) => Response.json({ code: 0, data });
const query = { id: "Q", role: "user", status: "completed" };
const reply = (id: string, text: string, reply_id = query.id) => ({
  id, role: "assistant", reply_id, status: "completed", items: [{ id: "t" + id, type: "text", text }],
});
const first = reply("A", "我去核对。");
const final = reply("B", "已核对，共三项。");
const saved = { sessionId: "S", queryId: "Q", replyId: "A" };

afterEach(() => { vi.useRealTimers(); setDoubaoFetchForTests(null); });

it.each(["stream", "restart"])("同一问题收到进度和最终回复，只交付这一轮的最终回复 (%s)", async mode => {
  vi.useFakeTimers();
  let sent = 0, polls = 0;
  const replies: string[] = [];
  setDoubaoFetchForTests(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === "POST") { sent++; return ok({ id: "S", messages: [query] }); }
    if (path.endsWith("/events/Q")) return new Response("event: message.completed\ndata: " + JSON.stringify({ message: first }) + "\n\n");
    if (path.endsWith("/messages/A")) return ok({ message: first });
    if (path.endsWith("/messages/Q")) return ok({ message: query, turn_status: ++polls <= 2 ? "in_progress" : "succeeded" });
    if (path.endsWith("/messages")) return ok({ messages: [reply("C", "其他轮次", "Q2"), final, first, query] });
    throw new Error("unexpected request " + path);
  });
  let finished = false;
  const task = runDoubao(profile, {
    cwd: ".", prompt: "核对", doubaoTurn: mode === "restart" ? saved : undefined,
    onDoubaoTurn: t => { if (t.replyId) replies.push(t.replyId); },
  }, () => {}, context).then(result => { finished = true; return result; });
  await vi.advanceTimersByTimeAsync(14_999);
  expect(finished).toBe(false);
  await vi.advanceTimersByTimeAsync(30_001);
  expect((await task).text).toBe("已核对，共三项。");
  expect(replies.at(-1)).toBe("B");
  expect(sent).toBe(mode === "stream" ? 1 : 0);
});

it("整轮失败时不把已经完成的进度消息当作成功", async () => {
  setDoubaoFetchForTests(async input => String(input).endsWith("/messages/A")
    ? ok({ message: first }) : ok({ message: query, turn_status: "failed" }));
  await expect(runDoubao(profile, { cwd: ".", prompt: "核对", doubaoTurn: saved }, () => {}, context)).rejects.toThrow("没有完成");
});

it("重启时只知道问题 ID，读取同一问题的回复，不重发问题", async () => {
  vi.useFakeTimers();
  let posts = 0;
  setDoubaoFetchForTests(async (input, init) => {
    if (init?.method === "POST") posts++;
    if (String(input).endsWith("/events/Q")) return new Response(null, { status: 503 });
    if (String(input).endsWith("/messages/Q")) return ok({ message: query, turn_status: "succeeded" });
    if (String(input).endsWith("/messages")) return ok({ messages: [final, first, query] });
    throw new Error("unexpected request");
  });
  const task = runDoubao(profile, { cwd: ".", prompt: "核对", doubaoTurn: { sessionId: "S", queryId: "Q" } }, () => {}, context);
  await vi.advanceTimersByTimeAsync(15_000);
  expect((await task).text).toBe("已核对，共三项。");
  expect(posts).toBe(0);
});

it.each([false, true])("授权明确缺少读取消息权限时才提示单独完成，续接会话 %s", async resumed => {
  let text = "";
  const requests: string[] = [];
  setDoubaoFetchForTests(async (input, init) => {
    requests.push(String(input));
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      text = (body.initial_events ?? body.events)[0].contents[0].text;
      return ok({ id: "S", messages: [query] });
    }
    return new Response("event: message.completed\ndata: " + JSON.stringify({ message: final }) + "\n\n");
  });
  const result = await runDoubao(profile, { cwd: ".", prompt: "核对", resumeSessionId: resumed ? "S" : undefined }, () => {},
    { ...context, credential: { ...context.credential, scope: "doubao:session.message.stream:read" } });
  expect(text).toContain("不要启动子 Agent");
  expect(text.endsWith("核对")).toBe(true);
  expect(result.text).toBe("已核对，共三项。");
  expect(requests).toHaveLength(2);
});

it("进度消息里的文件仍随最终结果交付", async () => {
  const file = { id: "file", type: "artifact", name: "清单", file: { url: "https://example.com/list" } };
  setDoubaoFetchForTests(async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/messages/A")) return ok({ message: first });
    if (path.endsWith("/messages/Q")) return ok({ message: query, turn_status: "succeeded" });
    return ok({ messages: [final, { ...first, items: [...first.items, file] }, query] });
  });
  const result = await runDoubao(profile, { cwd: ".", prompt: "核对", doubaoTurn: saved }, () => {}, context);
  expect(result.text).toBe("已核对，共三项。\n\n[清单](https://example.com/list)");
});

it("豆包流和查询重复返回用量时只记一次，以整轮的分项为准", async () => {
  const message = { ...final, usage: { input_tokens: 18, output_tokens: 4 } };
  setDoubaoFetchForTests(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === "POST") return ok({ id: "S", messages: [query] });
    if (path.endsWith("/events/Q")) return new Response("event: message.completed\ndata: " + JSON.stringify({ message }) + "\n\n");
    if (path.endsWith("/messages/Q")) return ok({ message: query, turn_status: "succeeded", usage: { prompt_tokens: 35, completion_tokens: 9 } });
    if (path.endsWith("/messages")) return ok({ messages: [message, first, query] });
    throw new Error("unexpected request " + path);
  });
  const counts: unknown[] = [];
  await runDoubao(profile, { cwd: ".", prompt: "核对" }, e => { if (e.type === "tokens") counts.push(e); }, context);
  expect(counts).toEqual([{ type: "tokens", input: 35, output: 9 }]);
});
