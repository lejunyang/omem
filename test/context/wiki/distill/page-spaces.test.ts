import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace, relateSpaces, setSpaceParent } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { prepareWikiReading } from "../../../../src/context/wiki/reader.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { nominate, runDistill, scheduleDistill, settleNominations, type NominationRow } from "../../../../src/context/wiki/distill.ts";
import { pageSpaces } from "../../../../src/context/wiki/distill/tasks.ts";
import { createRun, getRun, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";

let app: Awaited<ReturnType<typeof testApp>>, repo: string;
const put = async (space: string, name: string, kind: "doc" | "code") =>
  (await upsertSource(app, { spaceId: space, kind, title: name, uri: `${space}/${name}`, text: "第一行\n第二行\n" })).id;
const context = (r: Run) => ({ app, run: r, signal: new AbortController().signal, event() {}, output() {} });

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
  repo = mkdtempSync(join(tmpdir(), "omem-shop-web-"));
  await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repo });
  await setSpaceParent(app, "shop-web", "shop");
  await createSpace(app, { id: "rules", name: "平台规则", kind: "project" });
  await createSpace(app, { id: "other", name: "别的业务", kind: "project" });
  await createSpace(app, { id: "branch", name: "临时分支", kind: "worktree" });
  await createUser(app, { id: "ann", name: "小安" });
  await writePage(app, "shop", "about", { meta: { title: "关于", summary: "" }, body: "示例空间的说明。" }, { actor: "user" });
});
afterEach(() => { vi.restoreAllMocks(); app.db.close(); rmSync(repo, { recursive: true, force: true }); });

/** 页面 cases/refund 引用了仓库代码、平台规则，还有两处不该因此打开的：别人的个人空间、临时分支。 */
async function citing() {
  const ids = [await put("shop-web", "refund.ts", "code"), await put("rules", "退款规则", "doc"), await put("personal-ann", "小安的笔记", "doc"), await put("branch", "refund.ts", "code")];
  await writePage(app, "shop", "cases/refund", { meta: { title: "退款失败", summary: "", kind: "case" } as never, body: ids.map((id, i) => `第 ${i + 1} 处 [依据](src:${id}#L1-L1)。`).join("\n\n") }, { actor: "user" });
}

it("相关空间和页面已经引用的空间都能读，个人空间和临时分支不因此打开", async () => {
  expect(await pageSpaces(app, "shop")).toEqual(["shop-web"]);
  await citing();
  expect((await pageSpaces(app, "shop", "cases/refund")).sort()).toEqual(["rules", "shop-web"]);
  await relateSpaces(app, "shop", "other", { origin: "owner" });
  expect((await pageSpaces(app, "shop", "cases/none")).sort()).toEqual(["other", "shop-web"]);
});

it("按提名改一页：写作能读页面原来引用的代码；顺带能读的空间后来读不到，不影响这次写", async () => {
  await citing();
  const evidence = await createRun(app, { kind: "ask", userId: "owner", spaceId: "shop", title: "核对退款" });
  const { id } = await nominate(app, { userId: "owner", runId: evidence.id, origin: "run", kind: "case", space: "shop", conclusion: "退款失败先看风控拦截" });
  const [job] = await scheduleDistill(app, Date.now() + 3 * 86400_000);
  const planner = vi.spyOn(runner, "runRole").mockImplementation(async () => {
    await settleNominations(app, job.id, [{ id, decision: "page", page: "cases/refund", note: "" }]);
    return { text: "已规划", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  await runDistill(context(job));
  expect(planner.mock.calls[0][1]).toMatchObject({ role: "wiki-planner", readScope: ["shop", "shop-web"] });
  const write = await getRun(app, (await one<NominationRow>(app.db, "select * from distill_nominations where id = ?", id))!.write_run!);
  expect(write.input).toMatchObject({ evidenceSpaces: ["shop"], distillEvidence: true });
  expect((write.input.readSpaces as string[]).sort()).toEqual(["rules", "shop", "shop-web"]);
  expect(JSON.parse((await one<{ scope: string }>(app.db, "select scope from runs where id = ?", write.id))!.scope).sort()).toEqual(["rules", "shop", "shop-web"]);
  // 顺带能读的少了一个，照写；提名自己的材料读不到了，才停下。
  const asked = write.input.readSpaces as string[];
  await run(app.db, "update runs set scope = ? where id = ?", JSON.stringify(["shop", "shop-web"]), write.id);
  expect((await prepareWikiReading(context(write), asked)).readSpaces.sort()).toEqual(["shop", "shop-web"]);
  await expect(prepareWikiReading(context({ ...write, input: { ...write.input, evidenceSpaces: ["shop", "rules"] } }), asked)).rejects.toThrow("提名的原始材料已不可读");
});

it("写作账号读不到的相关空间不带上", async () => {
  await addMember(app, "shop", "ann", "editor");
  await run(app.db, "update spaces set owner_id = 'ann' where id = 'shop'");
  await relateSpaces(app, "shop", "other", { origin: "owner" });
  const asked = await createRun(app, { kind: "ask", userId: "ann", spaceId: "shop", title: "核对进度" });
  await nominate(app, { userId: "ann", runId: asked.id, origin: "run", kind: "experience", space: "shop", conclusion: "先核对批次" });
  const jobs = await scheduleDistill(app, Date.now() + 3 * 86400_000);
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "已核对" } as Awaited<ReturnType<typeof runner.runRole>>);
  for (const job of jobs) await runDistill(context(job));
  for (const [, input] of model.mock.calls) expect(input.readScope).not.toContain("other");
});
