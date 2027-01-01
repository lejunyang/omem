import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { generateWiki } from "../../../../src/context/wiki/generate.ts";
import { samplesOfAsk } from "../../../../src/context/wiki/outline/samples.ts";
import { applyOutlineSet } from "../../../../src/context/wiki/outline/templates.ts";
import { deleteSection, listSections } from "../../../../src/context/wiki/outline/sections.ts";
import { outlineProgress } from "../../../../src/context/wiki/outline/progress.ts";
import { settleWikiRun } from "../../../../src/context/wiki/verify.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers as handlers, getRun, listRuns, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { decideProposal, listVisibleProposals } from "../../../../src/kernel/proposals/service.ts";
import { testApp } from "../../../helpers.ts";

type Tool = (name: string, args: unknown) => Promise<{ text: string; isError?: boolean }>;
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
let act: (app: App, role: string, runId: string, tool: Tool) => Promise<void> = async () => {};
vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
  const token = issueToolToken({ userId: await runUser(app, input.runId), runId: input.runId, actor: "agent", role: input.role, spaceId: input.spaceId!, spaces: [input.spaceId!], tools: null, agentProfile: "strong", model: "model-x" });
  try { await act(app, input.role, input.runId!, async (name, args) => callTool((await toolContextForToken(app, token))!, name, args as Record<string, unknown>)); }
  finally { await revokeToolToken(token); }
  return { text: "好了", profileId: "fake", agent: "fake", ai: { profile: "fake" } } as never;
});

let app: App, source: string;
const manager = { userId: "manager", runId: null };
beforeEach(async () => {
  app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "strong", transport: "acp", command: process.execPath, model: "model-x" })];
  app.config.agents.default = "strong";
  await createSpace(app, { id: "shop", name: "示例商城" });
  await updateSpace(app, "shop", { settings: { wikiVerify: false } });
  for (const [id, name, role] of [["manager", "小王", "manager"], ["editor", "小林", "editor"], ["reader", "小陈", "reader"]] as const) {
    await createUser(app, { id, name });
    await addMember(app, "shop", id, role);
  }
  source = (await upsertSource(app, { spaceId: "shop", kind: "doc", title: "退款说明", uri: "test:refund", text: "退款申请提交后由渠道处理。\n签收七天内可以自己申请退款。\n" } as never)).id;
});
afterEach(async () => { act = async () => {}; app.db.close(); await new Promise<void>(r => setImmediate(r)); });

const page = (slug: string, title: string) => ({ slug, title, who: `值班的人想知道${title}`, sources: [`src:${source}#L1-L2`] });
const section = (id: string, name: string) => ({ id, name, answers: `${name}怎么查`, collect: "处理完的问题", skip: "没有结论的讨论", readers: ["客服"], when: `${name}、为什么失败`, kind: "guide",
  folder: id, body: `（${name}的开头）`, pages: [page(`${id}/first`, `${name}一`), page(`${id}/second`, `${name}二`)] });
const sections = () => [section("cases", "排查案例"), section("rules", "退款规则"), section("sop", "处理步骤")];
type Edited = ReturnType<typeof sections>;

const work = async (id: string, failing = false) => {
  const r = await getRun(app, id);
  await run(app.db, "update runs set status = 'running' where id = ?", id);
  try {
    const output = await handlers.get(r.kind)!({ app, run: r, signal: new AbortController().signal, event: () => {}, output: () => {} } as never);
    await run(app.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify({ ...(await getRun(app, id)).output, ...(output as object) }), id);
  } catch (e) { if (!failing) throw e; await run(app.db, "update runs set status = 'failed' where id = ?", id); }
  await settleWikiRun(app, await getRun(app, id));
};
const plan = async (opts: object = {}) => (await generateWiki(app, { spaceId: "shop", userId: "manager", ...opts }) as { id: string }).id;
const draft = async () => {
  act = async (_app, _role, _run, tool) => { expect(await tool("submit_outline", { sections: sections(), questions: ["写给谁看？"] })).not.toMatchObject({ isError: true }); };
  await work(await plan());
};
const proposal = async () => (await listVisibleProposals(app, manager, { kind: "wiki-outline", limit: 1 })).entries[0];
const writes = async () => (await listRuns(app, { kind: "wiki-write", limit: 50 } as never)).filter(r => r.status === "queued").reverse();
const writeOne = async () => {
  act = async (app, _role, runId, tool) => {
    const { slug, title, kind } = ((await getRun(app, runId)).input as { brief: { slug: string; title: string; kind: string } }).brief;
    expect(await tool("write_page", { page: slug, title, kind, summary: "多久到账", body: `签收七天内可以自己申请退款，${title}照这条判断。[退款说明](src:${source}#L1-L2)` })).not.toMatchObject({ isError: true });
  };
  await work((await writes())[0].id);
};
const samplesAsk = async () => (await listAsks(app, { status: "pending" })).find(a => a.handler === "wiki-outline-samples")!;
const at = (user = "manager") => outlineProgress(app, "shop", user);
const adopt = async (change?: { sections: Partial<Edited[number]>[] }) => { const p = await proposal(); return decideProposal(app, manager, p.ref, { action: "adopt", version: p.version, change }); };

describe("一个空间的提纲走到哪一步", () => {
  it("新空间从起草到接着写，每一步都看得出来；只能读的人看不到", async () => {
    expect(await at()).toBeNull();
    const id = await plan();
    expect(await at()).toEqual({ step: "drafting", runId: id });
    expect(await at("reader")).toBeNull();
    await run(app.db, "delete from runs where id = ?", id);

    await draft();
    const p = await proposal();
    expect(await at()).toEqual({ step: "proposed", proposalId: p.ref.id });
    // 能写但不管这个空间的人：知道在等人定，看不到那份提议。
    expect(await at("editor")).toEqual({ step: "proposed" });

    await adopt();
    const samples = [["排查案例", "cases/first"], ["退款规则", "rules/first"], ["处理步骤", "sop/first"]].map(([name, slug]) => ({ section: name, slug, title: `${name}一`, written: false }));
    expect(await at()).toEqual({ step: "sampling", proposalId: p.ref.id, samples });
    await writeOne();
    expect(await at()).toMatchObject({ step: "sampling", samples: [{ written: true }, { written: false }, { written: false }] });
    await writeOne(); await writeOne();

    const ask = await samplesAsk();
    const written = samples.map(s => ({ ...s, written: true }));
    expect(await at()).toEqual({ step: "review", proposalId: p.ref.id, askId: ask.id, samples: written });
    // 采纳过的提议，读得到这个空间的人都看得到；提问只给答得了的人。
    expect(await at("editor")).toEqual({ step: "review", proposalId: p.ref.id, samples: written });
    expect(await samplesOfAsk(app, ask.id, "manager")).toEqual({ spaceId: "shop", samples: written });
    await expect(() => samplesOfAsk(app, ask.id, "editor")).rejects.toThrow(/没有这个提问/);

    await answerAsk(app, ask.id, { choice: 1, by: "manager" });
    expect(await at()).toEqual({ step: "held", proposalId: p.ref.id, samples: written });
    await plan();
    expect(await at()).toBeNull();
  });

  it("从模板开始的空间没有提议，样张照样看得出写到哪、等谁看", async () => {
    await applyOutlineSet(app, "shop", "团队项目", "manager");
    const brief = (slug: string, title: string, id?: string) => ({ slug, title, kind: id ? listSections(app, "shop").find(s => s.id === id)!.kind : "index", question: `${title}怎么查`, outline: "照模板", entry_points: [`src:${source}#L1-L2`], section: id, who: "值班的人" });
    act = async (_app, _role, _run, tool) => { expect(await tool("submit_plan", { pages: [brief("index", "首页"), brief("cases/first", "没到账", "cases"), brief("cases/second", "重复退款", "cases"), brief("rules/first", "几天内能退", "rules")] })).not.toMatchObject({ isError: true }); };
    await work(await plan());
    const names = new Map(listSections(app, "shop").map(s => [s.id, s.name]));
    const samples = [{ section: names.get("cases"), slug: "cases/first", title: "没到账", written: false }, { section: names.get("rules"), slug: "rules/first", title: "几天内能退", written: false }];
    expect(await at()).toEqual({ step: "sampling", samples });
    await writeOne(); await writeOne();
    const ask = await samplesAsk(), written = samples.map(s => ({ ...s, written: true }));
    expect(await at()).toEqual({ step: "review", askId: ask.id, samples: written });
    expect(await samplesOfAsk(app, ask.id, "manager")).toEqual({ spaceId: "shop", samples: written });
    await answerAsk(app, ask.id, { choice: 0, by: "manager" });
    expect(await at()).toBeNull();
  });

  it("起草没交出提纲、提议没采纳都说得出来；从模板开始或删光栏目之后没有等着的事", async () => {
    act = async () => {};
    const id = await plan();
    await work(id, true);
    expect(await at()).toEqual({ step: "failed", runId: id });
    await draft();
    const p = await proposal();
    await decideProposal(app, manager, p.ref, { action: "reject", version: p.version });
    expect(await at()).toEqual({ step: "declined", proposalId: p.ref.id });
    await applyOutlineSet(app, "shop", "学习与笔记", "manager");
    expect(await at()).toBeNull();
    for (const s of listSections(app, "shop")) await deleteSection(app, "shop", s.id, "manager");
    expect(await at()).toMatchObject({ step: "declined" });
  });
});

describe("改过再采纳", () => {
  it("去掉的栏目不写进空间，也没有它的样张；改过的字和标题照改过的来", async () => {
    await draft();
    const [cases, rules] = sections();
    const done = await adopt({ sections: [{ ...rules, name: "退款口径", folder: "policy", pages: [{ ...rules.pages[1], slug: "policy/second", title: "超过七天找谁批" }] }, cases] });
    expect(done).toMatchObject({ state: "applied", title: "「示例商城」的目录提纲：退款口径、排查案例", change: { spaceId: "shop", questions: ["写给谁看？"], sections: [{ name: "退款口径" }, { name: "排查案例" }] } });
    expect(listSections(app, "shop").map(s => [s.id, s.name, s.folder, s.order])).toEqual([["rules", "退款口径", "policy", 1], ["cases", "排查案例", "cases", 2]]);
    expect((await writes()).map(r => r.title)).toEqual(["样张：超过七天找谁批", "样张：排查案例一"]);
  });

  it("照样过提纲自己的检查，依据只能是提出时查过的那些；那些材料后来删了不挡着", async () => {
    await draft();
    const [cases, rules] = sections(), p = await proposal();
    await expect(adopt({ sections: [] })).rejects.toMatchObject({ status: 400 });
    await expect(adopt({ sections: [{ ...cases, name: "" }] })).rejects.toMatchObject({ status: 400 });
    await expect(adopt({ sections: [{ ...cases, kind: "nope" }] })).rejects.toThrow(/页面类型没有登记/);
    await expect(adopt({ sections: [{ ...cases, pages: [] }] })).rejects.toThrow(/cases：/);
    await expect(adopt({ sections: [{ ...cases, folder: "other" }] })).rejects.toThrow(/不在栏目的目录 other\/ 下/);
    await expect(adopt({ sections: [{ ...cases, pages: [{ ...cases.pages[0], sources: ["src:nothing#L1"] }] }] })).rejects.toThrow(/读不到的材料/);
    expect((await proposal())).toEqual(p);
    await run(app.db, "update sources set deleted_at = '2026-01-01T00:00:00.000Z' where id = ?", source);
    expect(await adopt({ sections: [cases, rules] })).toMatchObject({ state: "applied" });
  });
});
