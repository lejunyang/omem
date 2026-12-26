import { expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { checkPublished, saveDraft, writeAndVerify } from "../../../src/context/wiki/verify.ts";
import { readPage } from "../../../src/context/wiki/store.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";

it("keeps a completed Wiki draft when its checker is interrupted, and checks it after restarting", async () => {
  const first = await testApp();
  const r = await createRun(first, { userId: "owner", kind: "wiki-write", spaceId: "personal", title: "写示例页", input: { brief: { slug: "example", title: "示例页", kind: "guide", question: "如何开始？", outline: "先读示例", entry_points: [] } } });
  const controller = new AbortController();
  const result = { text: "完成", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  const spy = vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    if (input.role === "wiki-writer") { await saveDraft(app, r.id, { slug: "example", title: "示例页", kind: "guide", summary: "示例", body: "这是一页虚构的示例。" }); return result; }
    controller.abort(); throw new Error("CANCELLED");
  });
  const event = () => {};
  try {
    await expect(writeAndVerify({ app: first, run: await getRun(first, r.id), signal: controller.signal, event, output: data => setRunOutput(first, r.id, data) })).rejects.toThrow("CANCELLED");
    expect((await getRun(first, r.id)).output.stageResults).toHaveProperty("wiki/initial");
    const next = await testApp(first.home);
    spy.mockClear();
    spy.mockImplementation(async (app, input) => {
      expect(input.role).toBe("wiki-checker");
      await setRunOutput(app, r.id, { pageCheck: { findings: [], summary: "已核对" } }); return result;
    });
    try {
      await writeAndVerify({ app: next, run: await getRun(next, r.id), signal: new AbortController().signal, event, output: data => setRunOutput(next, r.id, data) });
      expect(spy).toHaveBeenCalledTimes(1);
      expect((await readPage(next, "personal", "example")).body).toContain("这是一页虚构的示例。");
    } finally { next.db.close(); }
  } finally { spy.mockRestore(); first.db.close(); }
}, 60_000);

it("keeps the draft a held revision already wrote when earlier stages are replayed", async () => {
  const first = await testApp();
  const r = await createRun(first, { userId: "owner", kind: "wiki-write", spaceId: "personal", title: "改示例页", input: { brief: { slug: "example", title: "示例页", kind: "guide", question: "如何开始？", outline: "先读示例", entry_points: [] } } });
  const controller = new AbortController();
  const result = { text: "完成", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  const draft = (body: string) => ({ slug: "example", title: "示例页", kind: "guide", summary: "示例", body });
  const spy = vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    if (input.hostSlot === "wiki/initial") await saveDraft(app, r.id, draft("原来的示例正文。"));
    else if (input.hostSlot === "wiki/revise/1") {
      await saveDraft(app, r.id, draft("修正后的示例正文。")); controller.abort(); throw new Error("CANCELLED");
    } else await setRunOutput(app, r.id, { pageCheck: { findings: [{ quote: "原来的示例正文", kind: "negative", problem: "示例要改", basis: "示例约定", fix: "改成修正后的示例正文" }], summary: "需修改" } });
    return result;
  });
  const ctx = async (app: Awaited<ReturnType<typeof testApp>>, signal: AbortSignal) => ({ app, run: await getRun(app, r.id), signal, event() {}, output: (data: Record<string, unknown>) => setRunOutput(app, r.id, data) });
  try {
    await expect(writeAndVerify(await ctx(first, controller.signal))).rejects.toThrow("CANCELLED");
    const next = await testApp(first.home);
    spy.mockClear();
    spy.mockImplementation(async (app, input) => {
      if (input.role === "wiki-checker") {
        expect(input.task).toContain("修正后的示例正文");
        await setRunOutput(app, r.id, { pageCheck: { findings: [], summary: "已核对" } });
      }
      return result;
    });
    try {
      await writeAndVerify(await ctx(next, new AbortController().signal));
      expect(spy.mock.calls.map(([,input]) => input.hostSlot)).toEqual(["wiki/revise/1", "wiki/check/2/1"]);
      expect((await readPage(next, "personal", "example")).body).toContain("修正后的示例正文");
    } finally { next.db.close(); }
  } finally { spy.mockRestore(); first.db.close(); }
}, 60_000);

it("keeps finished page checks in a batch and only checks the interrupted page", async () => {
  const first = await testApp();
  const r = await createRun(first, { userId: "owner", kind: "wiki-sweep", spaceId: "personal", title: "核对示例页" });
  const controller = new AbortController();
  const page = (slug: string) => ({ slug, title: slug, summary: "虚构示例", kind: "guide", body: "这是一页虚构示例。" });
  const ctx = async (app: Awaited<ReturnType<typeof testApp>>, signal: AbortSignal) => ({ app, run: await getRun(app, r.id), signal, event() {}, output: (data: Record<string, unknown>) => setRunOutput(app, r.id, data) });
  let calls = 0;
  const spy = vi.spyOn(runner, "runRole").mockImplementation(async (app) => {
    if (++calls === 2) { controller.abort(); throw new Error("CANCELLED"); }
    await setRunOutput(app, r.id, { pageCheck: { findings: [], summary: "已核对" } });
    return { text: "完成", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  });
  try {
    await checkPublished(await ctx(first, controller.signal), "personal", page("one"), ["personal"]);
    await expect(checkPublished(await ctx(first, controller.signal), "personal", page("two"), ["personal"])).rejects.toThrow("CANCELLED");
    const next = await testApp(first.home);
    spy.mockClear();
    try {
      const signal = new AbortController().signal;
      await checkPublished(await ctx(next, signal), "personal", page("one"), ["personal"]);
      await checkPublished(await ctx(next, signal), "personal", page("two"), ["personal"]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][1].hostSlot).toContain("/two/");
    } finally { next.db.close(); }
  } finally { spy.mockRestore(); first.db.close(); }
}, 60_000);
