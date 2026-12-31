import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { codeRepos, homeSpace } from "../../../src/loops/coding/code.ts";
import { createRun, listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { can, spacesWith } from "../../../src/kernel/identity/permissions.ts";
import { repoSuggestions } from "../../../src/kernel/identity/space-repos.ts";
import { deleteSpace, knowledgeFamily, relatedIds, businessOf, createSpace, getSpace, relatedSpaces, relateSpaces, setSpaceParent, spaceFamily } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { spacesFor } from "../../../src/kernel/tools/turn.ts";
import { testApp } from "../../helpers.ts";

const repoDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-repo-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, "package.json"), "{}\n");
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init"], { cwd: dir });
  return dir;
};

describe("repositories under a business space", () => {
  it("puts a repository under a business space in place of their relation, and rejects a repository as parent", async () => {
    const app = await testApp();
    try {
      await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
      const web = await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repoDir() });
      const api = await createSpace(app, { id: "shop-api", name: "商城后端", kind: "repo", rootPath: repoDir(), parentId: "shop" });
      await relateSpaces(app, "shop", "shop-web", { note: "前端仓库", origin: "agent" });
      await setSpaceParent(app, web.id, "shop");
      expect((await getSpace(app, "shop-web")).parentId).toBe("shop");
      // Repositories come by name.
      expect(await spaceFamily(app, "shop")).toEqual(["shop", "shop-web", "shop-api"]);
      expect(await businessOf(app, api.id)).toBe("shop");
      // The relation they had is gone: the parent stands in for it, and reads as related both ways.
      expect((await relatedSpaces(app, "shop")).map((r) => [r.space, r.via])).toEqual([["shop-web", "child"], ["shop-api", "child"]]);
      expect(await relatedSpaces(app, "shop-web")).toMatchObject([{ space: "shop", via: "parent" }]);
      await expect(() => setSpaceParent(app, "shop", "shop-web")).rejects.toThrow(/不能挂在代码仓库/);
      await expect(() => setSpaceParent(app, "shop-web", "shop-api")).rejects.toThrow(/不是业务空间/);
      await setSpaceParent(app, "shop-web", null);
      expect(await spaceFamily(app, "shop")).toEqual(["shop", "shop-api"]);
    } finally { app.db.close(); }
  });

  it("files work under the business space, and lets its members and searches reach the repositories", async () => {
    const app = await testApp();
    try {
      await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
      await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repoDir(), parentId: "shop" });
      expect(await homeSpace(app, undefined, undefined, ["shop-web"])).toBe("shop");
      expect(await homeSpace(app, "shop-web", undefined, ["shop-web"])).toBe("shop");
      // A business space with one repository stands for it; with two, which one has to be said.
      expect((await codeRepos(app, "", ["shop"])).map((r) => r.id)).toEqual(["shop-web"]);
      await createSpace(app, { id: "shop-api", name: "商城后端", kind: "repo", rootPath: repoDir(), parentId: "shop" });
      await expect(() => codeRepos(app, "", ["shop"])).rejects.toThrow(/2 个仓库/);
      // The business space's run list includes work filed in its repositories before they moved under it.
      await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "旧交办", input: {} });
      expect((await listRuns(app, { spaceIds: await spaceFamily(app, "shop") })).map((r) => r.title)).toEqual(["旧交办"]);
      // A member of the business space may read its repository too.
      await createUser(app, { name: "小王", id: "u-wang" });
      await addMember(app, "shop", "u-wang", "reader");
      expect(await spacesWith(app, "u-wang", "space.read")).toEqual(expect.arrayContaining(["shop", "shop-web"]));
      expect(await can(app, "u-wang", "space.read", "shop-web")).toBe(true);
      // list_spaces shows the repository under its business.
      const ctx: ToolContext = { app, userId: "owner", spaceId: "shop", runId: null, spaces: null, tools: null, actor: "user" };
      const listed = (await callTool(ctx, "list_spaces", {})).text;
      expect(listed).toMatch(/- shop（示例商城[^\n]*\n(  [^\n]*\n)*  - shop-web（商城前端/);
    } finally { app.db.close(); }
  });

  it("业务树向上查公共知识，向下查各业务和仓库，不穿过上级查兄弟，也不继承上级的权限", async () => {
    const app = await testApp();
    try {
      await createSpace(app, { id: "team", name: "业务组" });
      await createSpace(app, { id: "shop", name: "商城" });
      await createSpace(app, { id: "pay", name: "支付", parentId: "shop" });
      await createSpace(app, { id: "web", name: "支付前端", kind: "repo", rootPath: app.home, parentId: "pay" });
      await createSpace(app, { id: "news", name: "资讯", parentId: "team" });
      await setSpaceParent(app, "shop", "team");
      expect(await knowledgeFamily(app, "team")).toEqual(expect.arrayContaining(["team", "shop", "pay", "web", "news"]));
      expect(await relatedIds(app, "pay")).toEqual(["shop", "team", "web"]);
      expect(await relatedIds(app, "web")).toEqual(["pay", "shop", "team"]);
      expect(await spaceFamily(app, "team")).toEqual(["team"]);
      expect(await businessOf(app, "web")).toBe("pay");
      expect(await businessOf(app, "pay")).toBe("pay");
      await createUser(app, { name: "小林", id: "lin" });
      await addMember(app, "team", "lin", "manager");
      expect(await can(app, "lin", "space.read", "pay")).toBe(false);
      expect(await can(app, "lin", "space.read", "web")).toBe(false);
      const ctx: ToolContext = { app, userId: "owner", spaceId: "pay", runId: null, spaces: null, tools: null, actor: "user" };
      expect(await spacesFor(ctx)).toEqual(["pay", "shop", "team", "web"]);
      expect(await spacesFor(ctx, "pay")).toEqual(["pay", "web"]);
      expect(await spacesFor({ ...ctx, spaces: ["team", "pay"] }, "team")).toEqual(["team", "pay"]);
      expect((await callTool(ctx, "list_spaces", {})).text).toContain("\n      - web（");
      await expect(setSpaceParent(app, "team", "pay")).rejects.toThrow(/循环/);
      await expect(setSpaceParent(app, "shop", "shop")).rejects.toThrow(/自己/);
      await expect(setSpaceParent(app, "shop", "personal")).rejects.toThrow(/个人空间/);
      await expect(deleteSpace(app, "shop")).rejects.toThrow(/子空间/);
      expect((await callTool({ ...ctx, writable: ["shop", "news"] }, "create_space",
        { id: "shop", name: "商城", parent: "news" })).isError).toBe(true);
      expect((await getSpace(app, "shop")).businessParentId).toBe("team");
      expect((await callTool(ctx, "create_space", { id: "shop", name: "商城", parent: "news" })).isError).toBe(false);
      expect(await relatedIds(app, "pay")).toEqual(["shop", "news", "team", "web"]);
      await setSpaceParent(app, "shop", null);
      expect(await relatedIds(app, "pay")).toEqual(["shop", "web"]);
    } finally { app.db.close(); }
  });

  it("suggests the repositories a business space already works with", async () => {
    const app = await testApp();
    try {
      await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
      await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repoDir() });
      await createSpace(app, { id: "shop-api", name: "商城后端", kind: "repo", rootPath: repoDir() });
      await createSpace(app, { id: "tools", name: "工具", kind: "repo", rootPath: repoDir() });
      await relateSpaces(app, "shop", "shop-api", { note: "是它的代码仓库", origin: "owner" });
      await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "退款", input: { task: "退款", repos: ["shop-web"] } });
      expect((await repoSuggestions(app, "shop")).map((s) => [s.space, s.reasons])).toEqual([
        ["shop-api", ["你关联过：是它的代码仓库"]],
        ["shop-web", ["1 次交办记在这里"]],
      ]);
      await setSpaceParent(app, "shop-api", "shop");
      expect((await repoSuggestions(app, "shop")).map((s) => s.space)).toEqual(["shop-web"]);
    } finally { app.db.close(); }
  });
});
