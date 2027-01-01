import "../../../../src/main.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { one, run, tx } from "../../../../src/core/db.ts";
import { movePages, readPage, resolveSlug, writePage } from "../../../../src/context/wiki/store.ts";
import { currentArchivePair } from "../../../../src/context/wiki/pages/merge-paths.ts";
import { isWikiMerge, proposePageMerges } from "../../../../src/context/wiki/proposals/merge.ts";
import { listProposals } from "../../../../src/kernel/proposals/repository.ts";
import { decideProposal, readProposalDetail } from "../../../../src/kernel/proposals/service.ts";
import type { Proposal, ProposalAction } from "../../../../src/kernel/proposals/types.ts";
import { testApp } from "../../../helpers.ts";

const space = "personal", caller = { userId: "owner", runId: null };
let app: Awaited<ReturnType<typeof testApp>>;
const proposals = async () => (await listProposals(app.db, { kind: "wiki.promote", limit: 50 })).entries;
const decide = (p: Proposal, action: ProposalAction) => decideProposal(app, caller, p.ref, { action, version: p.version });
const move = (from: string, to: string) => movePages(app, space, [{ from, to }], { userId: caller.userId });

beforeEach(async () => {
  app = await testApp();
  for (const slug of ["a", "b"]) await writePage(app, space, slug, { meta: { title: "差旅报销流程" },
    body: slug === "a" ? "出差前申请。" : "返程提交凭证。" }, { commit: false });
  await proposePageMerges(app);
});
afterEach(() => { app.db.close(); });

async function pending() {
  const [p] = await proposals();
  if (!isWikiMerge(p?.change)) throw Error("需要一份合并提议");
  return { p, change: p.change, keep: p.change.keep, merge: p.change.merge };
}

it("搬动两页并再次改名后仍用原提议决定，撤销回到整理后的路径，保留书签", async () => {
  const { p, keep, merge, change } = await pending();
  await move(keep, "提交/说明");
  await move(merge, "申请/流程");
  await move("提交/说明", "报销/说明");
  expect(await currentArchivePair(app, p.ref.id, change)).toMatchObject({ keep: "报销/说明", merge: "申请/流程" });
  const info = await readProposalDetail(app, caller, p.ref);
  expect(info.diff[0].after).toContain("[[报销/说明]]");
  expect(info.proposal).toMatchObject({ version: p.version, change: p.change });
  await proposePageMerges(app);
  expect(await proposals()).toHaveLength(1);
  const applied = await decide(p, "adopt");
  expect(applied.resultRefs).toEqual(["page:personal/报销/说明"]);
  expect(await resolveSlug(app, space, merge)).toBe("报销/说明");
  await decide(applied, "undo");
  expect(await resolveSlug(app, space, keep)).toBe("报销/说明");
  expect(await resolveSlug(app, space, merge)).toBe("申请/流程");
  expect((await readPage(app, space, "申请/流程")).body).toContain(merge === "a" ? "出差前" : "返程");
});

it("事务回滚不留下错误去向，拒绝后两页再搬也不重提", async () => {
  const { p, keep, merge, change } = await pending();
  await expect(tx(app.db, async () => { await move(merge, "其他/申请"); throw Error("保持原状"); })).rejects.toThrow("保持原状");
  expect(await currentArchivePair(app, p.ref.id, change)).toEqual(change);
  await decide(p, "reject");
  await movePages(app, space, [{ from: keep, to: "报销/说明" }, { from: merge, to: "申请/流程" }], { userId: caller.userId });
  await proposePageMerges(app);
  expect((await proposals()).map(t => t.state)).toEqual(["rejected"]);
});

it("原先失效的提议不能靠别名恢复，移页后也不能接管别的页面", async () => {
  const { p, merge, change } = await pending();
  await run(app.db, "update pages set created_at=? where id=?", "2000-01-01T00:00:00.000Z", space + "/" + merge);
  await move(merge, "申请/旧页");
  await run(app.db, "update pages set created_at=? where id=?", change.mergeCreatedAt, space + "/申请/旧页");
  expect(await currentArchivePair(app, p.ref.id, change)).toBeNull();
  await expect(decide(p, "adopt")).rejects.toMatchObject({ status: 409 });
});

it("旧地址被改派、页面被替换或转为私密时，原决定都不能归档它", async () => {
  const { p, keep, merge } = await pending();
  await move(keep, "报销/说明");
  const id = space + "/报销/说明";
  const before = (await one<{ created_at: string }>(app.db, "select created_at from pages where id=?", id))!;
  await run(app.db, "update pages set created_at=? where id=?", "2000-01-01T00:00:00.000Z", id);
  await expect(decide(p, "adopt")).rejects.toMatchObject({ status: 409 });
  await run(app.db, "update pages set created_at=?,visibility='private' where id=?", before.created_at, id);
  await expect(decide(p, "adopt")).rejects.toMatchObject({ status: 409 });
  await run(app.db, "update pages set visibility='space' where id=?", id);
  await run(app.db, "update page_aliases set slug=? where space_id=? and alias=?", merge, space, keep);
  await expect(decide(p, "adopt")).rejects.toMatchObject({ status: 409 });
  expect(await resolveSlug(app, space, merge)).toBe(merge);
});
