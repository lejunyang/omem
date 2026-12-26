import { afterAll, expect, it, vi } from "vitest";
import "../../../../../src/main.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../../../src/agents/tools.ts";
import { agentProfileSchema } from "../../../../../src/core/config.ts";
import { all } from "../../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../../src/core/spaces.ts";
import { now } from "../../../../../src/core/util.ts";
import { upsertSource } from "../../../../../src/context/sources/store.ts";
import { writePage } from "../../../../../src/context/wiki/store.ts";
import * as runner from "../../../../../src/kernel/agent/run/runner.ts";
import { getRun, runUser, startWorker, stopWorker, waitForRun } from "../../../../../src/kernel/agent/run/runs.ts";
import type { World } from "../../../../../src/loops/improve/worlds/inside.ts";
import { wikiExam, type ExamParams } from "../../../../../src/loops/improve/worlds/jobs/wiki-exam.ts";
import { wikiZero, type ZeroParams } from "../../../../../src/loops/improve/worlds/jobs/wiki-zero.ts";
import { testApp } from "../../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
type Tool = (name: string, args: unknown) => Promise<unknown>;
/** 假的角色：每个空间各演各的，都经真实的工具层提交。 */
const acts = new Map<string, (input: runner.RoleRunInput, tool: Tool) => Promise<void>>();
vi.spyOn(runner, "runRole").mockImplementation(async (at, input) => {
  const token = issueToolToken({ userId: await runUser(at, input.runId), runId: input.runId, actor: "agent", role: input.role, spaceId: input.spaceId!, spaces: [input.spaceId!], tools: null, agentProfile: "strong", model: "model-x" });
  try {
    await acts.get(input.spaceId!)!(input, async (name, args) => {
      const r = await callTool((await toolContextForToken(at, token))!, name, args as Record<string, unknown>);
      if (r.isError) throw new Error(r.text);
    });
  } finally { await revokeToolToken(token); }
  return { text: "做完了", profileId: "fake", agent: "fake", ai: { profile: "fake" } } as never;
});

const app = await testApp();
app.baseUrl = "http://127.0.0.1:1";
app.config.agents.profiles = [agentProfileSchema.parse({ id: "strong", transport: "acp", command: process.execPath, model: "model-x" })];
app.config.agents.default = "strong";
await startWorker(app);
afterAll(async () => { stopWorker(); await new Promise(ok => setTimeout(ok, 300)); app.db.close(); });

async function space(id: string) {
  await createSpace(app, { id, name: `空间 ${id}` });
  await updateSpace(app, id, { settings: { wikiVerify: false } });
  return (await upsertSource(app, { spaceId: id, kind: "doc", title: "退款说明", uri: `test:${id}`, text: "退款申请提交后由渠道处理。\n签收七天内可以自己申请退款。\n" } as never)).id;
}
const NAMES = ["排查案例", "退款规则", "处理步骤"], TEXT = ["渠道处理退款申请，查进度先看渠道。", "签收七天内的退款自己申请就行。", "提交申请，再等渠道把钱退回来。"];
const outline = () => ({ sections: NAMES.map((name, i) => ({ id: `s${i}`, name, answers: `${name}怎么查`, collect: "", skip: "", readers: ["客服"], when: name, kind: "guide", folder: `s${i}`, body: "（开头）",
  pages: ["一", "二"].map((n, k) => ({ slug: `s${i}/${k}`, title: `${name}${n}`, who: `想知道${name}${n}`, sources: [] })) })) });
/** 按给它的计划写；页面的路径和标题都来自简要。目录名是英文的，会问到整理目录的角色，它不动。 */
const write = (source: string) => async (input: runner.RoleRunInput, tool: Tool) => {
  if (input.role === "wiki-organizer") return void await tool("stay_quiet", { reason: "不用动" });
  const { slug, title } = ((await getRun(app, input.runId!)).input as { brief: { slug: string; title: string } }).brief;
  await tool("write_page", { page: slug, title, kind: "guide", summary: title, body: `${TEXT[Number(slug[1])]}${title}。[退款说明](src:${source}#L1-L2)` });
};
function run(spaceId: string, params: Partial<ZeroParams> = {}, soon = new AbortController().signal) {
  const world: World = { app, since: now(), signal: new AbortController().signal, soon, async done({ id }) {
    const r = await waitForRun(app, id);
    if (r.status !== "done") throw new Error(`「${r.title}」没有跑完：${r.error ?? r.status}`);
    return r;
  } };
  return wikiZero(world, { spaceId, userId: "owner", ...params });
}
const plans = async (spaceId: string) => (await all(app.db, "select id from runs where kind = 'wiki-plan' and space_id = ?", spaceId)).length;

it("stops after the sample pages when they are all it may write, and still looks at the folders", async () => {
  const source = await space("few");
  acts.set("few", (input, tool) => input.role === "wiki-planner" ? tool("submit_outline", outline()).then(() => {}) : write(source)(input, tool));
  const out = await run("few", { pages: 2 });
  expect(out).toMatchObject({ stopped: { step: "samples", by: "pages", why: "写到 2 页的上限" }, plan: null, left: ["s2/0"], pages: [{ slug: "s0/0", sample: true, published: true }, { slug: "s1/0" }, { slug: "s2/0", status: "cancelled", published: false }] });
  expect(out.wiki.pages.map(p => [p.slug, p.cites])).toEqual(["s0/0", "s1/0"].map(slug => [slug, [{ source, from: 1, to: 2 }]]));
  expect(out.wiki.sections.map(s => s.name)).toEqual(NAMES);
  // 样张之后没有再规划，目录整理照样排了一次。
  expect(await plans("few")).toBe(1);
  expect(await all(app.db, "select status from runs where kind = 'wiki-organize' and space_id = 'few'")).toEqual([{ status: "done" }]);
});

it("hands in what there is when the time is up or a step goes wrong, and says which step", async () => {
  const source = await space("slow"), time = new AbortController();
  // 样张写好，接着规划其余的页时到了时间。
  acts.set("slow", async (input, tool) => {
    if (input.role !== "wiki-planner") return write(source)(input, tool);
    if (input.addTools?.includes("submit_outline")) return void await tool("submit_outline", outline());
    time.abort();
    await new Promise(ok => setTimeout(ok, 200));
  });
  const late = await run("slow", {}, time.signal);
  expect(late).toMatchObject({ stopped: { step: "plan", by: "time", why: "到时间了" }, plan: null, outline: { sections: [{ id: "s0" }, {}, {}] }, pages: [{ published: true }, { published: true }, { published: true }] });
  expect(late.wiki.pages).toHaveLength(3);

  await space("broken");
  acts.set("broken", async () => { throw new Error("后端没有额度了"); });
  expect(await run("broken")).toMatchObject({ outline: null, pages: [], stopped: { step: "outline", by: "error", why: expect.stringContaining("后端没有额度了") } });

  // 里面已经有页面的库，做不了从 0 到 1。
  await space("used");
  await writePage(app, "used", "old", { meta: { title: "原来的一页" }, body: "正文" });
  await expect(run("used")).rejects.toThrow("这个空间已经有栏目或者页面，不是从头开始");
});

it("examines what it was handed only where no other Wiki is, and says which questions it did not get to", async () => {
  await expect(exam("few", {})).rejects.toThrow("eval-judge");
  app.config.agents.roles["eval-judge"] = "strong";
  await expect(exam("few", { wiki: { spaceId: "few", sections: [], pages: [] } })).rejects.toThrow("放进另一份会混在一起");
  const late = await exam("few", { points: [{ id: "p1", claim: "签收七天内自己申请退款", cites: [], want: "must", confirmed: true }] });
  expect(late).toMatchObject({ answers: [{ id: "q1", answer: null, error: "没轮到，时间到了", marked: null }], found: [{ id: "q1", picked: null, right: ["s0/0", "s1/0"] }], points: [{ id: "p1", pages: [], unsure: ["s0/0", "s1/0"] }] });
});
/** 时间已经到了的一场考试。 */
async function exam(spaceId: string, params: Partial<ExamParams>) {
  const source = (await all<{ id: string }>(app.db, "select id from sources where space_id = ?", spaceId))[0].id;
  return wikiExam({ app, soon: AbortSignal.abort() } as World, { spaceId, reads: "wiki", ai: { profile: "strong" }, questions: [{ id: "q1", question: "几天内能退？", answer: "七天", cites: [`src:${source}#L2-L2`], from: "asked" }], ...params });
}
