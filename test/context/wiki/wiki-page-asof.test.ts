import { afterEach, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../src/core/git.ts";
import { pageBase, pageAsOf, writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

const saved = { a: process.env.GIT_AUTHOR_DATE, c: process.env.GIT_COMMITTER_DATE };
afterEach(() => {
  for (const [k, v] of [["GIT_AUTHOR_DATE", saved.a], ["GIT_COMMITTER_DATE", saved.c]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

it("gives a page as it stood at a time from the library history, and nothing before it was written", async () => {
  const app = await testApp();
  if (!existsSync(join(app.libraryDir, ".git"))) git(app.libraryDir, ["init", "-q"]);
  const at = (iso: string) => { process.env.GIT_AUTHOR_DATE = iso; process.env.GIT_COMMITTER_DATE = iso; };
  at("2026-12-01T01:00:00Z");
  await writePage(app, "personal", "cases/button-disabled", { meta: { title: "按钮置灰" }, body: "原因一：没有分配运营人。" }, { commit: true });
  at("2026-12-04T05:48:00Z");
  await writePage(app, "personal", "cases/button-disabled", { meta: { title: "按钮置灰" }, body: "原因一：没有分配运营人。\n原因二：账号被处罚。" }, { base: pageBase(app, "personal", "cases/button-disabled"), commit: true });

  const then = await pageAsOf(app, "personal", "cases/button-disabled", "2026-12-04T04:39:07Z");
  expect(then?.body.trim()).toBe("原因一：没有分配运营人。");
  expect(then?.at).toBe("2026-12-01T01:00:00.000Z");
  expect((await pageAsOf(app, "personal", "cases/button-disabled", "2026-12-04T06:00:00Z"))?.body).toContain("账号被处罚");
  expect(await pageAsOf(app, "personal", "cases/button-disabled", "2026-11-01T00:00:00Z")).toBeNull();
});
