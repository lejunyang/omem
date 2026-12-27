import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deleteSkillFile, listSkillFiles, readAgentSpec, readSkill, readSkillFile, saveAgentSpec, saveSkill, saveSkillFile } from "../../../src/kernel/agent/prompt/specs.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

describe("skill directory editor", () => {
  it("reads and edits nested files, preserves the entry and records file deletion", async () => {
    const app = await testApp();
    await saveSkill(app, { name: "sample-skill", description: "示例步骤", body: "查看附属文件", files: { "references/checks/one.md": "第一版" } }, "user");
    expect(readSkill(app, "sample-skill").files).toEqual(["references/checks/one.md"]);
    expect(listSkillFiles(app, "sample-skill")).toContainEqual({ path: "references/checks", type: "directory" });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const url = "/api/skills/sample-skill/file";
      expect((await server.inject({ method: "PUT", url, payload: { path: "references/checks/one.md", raw: "第二版" } })).statusCode).toBe(200);
      expect((await server.inject({ method: "GET", url: url + "?path=references%2Fchecks%2Fone.md" })).json()).toEqual({ raw: "第二版" });
      expect((await server.inject({ method: "PUT", url, payload: { path: "references/empty.md", raw: "", create: true } })).statusCode).toBe(200);
      expect((await server.inject({ method: "PUT", url, payload: { path: "references/empty.md", raw: "覆盖", create: true } })).statusCode).toBe(409);
      expect((await server.inject({ method: "PUT", url, payload: { path: "SKILL.md", raw: "无效入口" } })).statusCode).toBe(400);
      expect((await server.inject({ method: "DELETE", url: url + "?path=SKILL.md" })).statusCode).toBe(400);
      await deleteSkillFile(app, "sample-skill", "references/checks/one.md");
      expect(readSkill(app, "sample-skill").files).toEqual(["references/empty.md"]);
      expect(readSkill(app, "sample-skill").body).toBe("查看附属文件");
    } finally { await server.close(); }
  });

  it("先检查整批附件和挂载目标，出错时保留旧正文和已有附件", async () => {
    const app = await testApp();
    const name = "sample-skill";
    const ctx = { app, userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: new Set(["save_skill"]), actor: "agent" as const };
    const save = (extra: Record<string, unknown>) => callTool(ctx, "save_skill", { name, description: "修改", body: "新正文", ...extra });
    try {
      const original = await saveSkill(app, { name, description: "核对材料", body: "原文", files: { "references/one.md": "原附件" } }, "user");
      syncModules({ modules: { disabled: ["learn"] } });
      for (const invalid of [
        { agent: "no-such-profile" }, { agent: "tutor" },
        { files: { "references/one.md": "改动", "references/check..list.md": "说明" } },
        { files: { "notes": "甲", "notes/check.md": "乙" } },
        { files: { "notes/check.md": "乙", "notes": "甲" } },
        { files: { "references": "覆盖目录" } },
        { files: { "references/one.md/more.md": "把文件当目录" } },
      ]) {
        expect((await save(invalid)).isError, JSON.stringify(invalid)).toBe(true);
        expect(readSkill(app, name)).toEqual(original);
        expect(readSkillFile(app, name, "references/one.md")).toBe("原附件");
      }
      expect((await save({ name: "new-skill", files: { "SKILL.md/more.md": "附件" } })).isError).toBe(true);
      expect(existsSync(join(app.libraryDir, "_skills", "new-skill"))).toBe(false);
      expect((await save({ agent: "no-such-profile", attach: false, files: { "references/one.md": "改动" } })).isError).toBe(false);
      expect(readSkillFile(app, name, "references/one.md")).toBe("改动");
    } finally { syncModules({}); app.db.close(); }
  });

  it("给本人写的长档案挂技能时保留正文，助手仍不能改成长篇说明", async ({ onTestFinished }) => {
    const app = await testApp();
    onTestFinished(() => app.db.close());
    const ctx = { app, userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: new Set(["save_skill"]), actor: "agent" as const };
    const name = "sample-reader";
    const original = saveAgentSpec(app, { name, description: "核对材料", prompt: "核对原文。".repeat(801), fullAccess: true, status: "draft" }, "user");
    const result = await callTool(ctx, "save_skill", { name: "sample-skill", description: "列出出处", body: "写清材料名和行号", agent: name });
    expect(result.isError, result.text).toBe(false);
    expect(readSkill(app, "sample-skill").body).toBe("写清材料名和行号");
    expect(() => saveAgentSpec(app, { name, prompt: original.prompt + "再核对一次。" }, "agent")).toThrow("档案正文");
    expect(readAgentSpec(app, name)).toEqual({ ...original, skills: ["sample-skill"] });
  });

  it("rejects traversal, links, non-text and large files without changing external files", async () => {
    const app = await testApp();
    await saveSkill(app, { name: "sample-skill", description: "示例", body: "正文" }, "user");
    const root = join(app.libraryDir, "_skills", "sample-skill");
    const external = join(app.home, "external"); mkdirSync(external); writeFileSync(join(external, "secret.md"), "不改");
    symlinkSync(external, join(root, "linked"));
    symlinkSync(join(external, "missing"), join(root, "dangling"));
    writeFileSync(join(root, "binary.dat"), Buffer.from([0, 255, 12]));
    writeFileSync(join(root, "large.txt"), "x".repeat(2 * 1024 * 1024 + 1));
    for (const path of ["../external/secret.md", "/tmp/file", "a/../../file", "a\\file", "C:/file", "linked/secret.md", "dangling/new.md", ".git/config"]) {
      expect(() => readSkillFile(app, "sample-skill", path)).toThrow();
      await expect(() => saveSkillFile(app, "sample-skill", path, "覆盖", true)).rejects.toThrow();
    }
    for (const path of ["binary.dat", "large.txt"]) expect(() => readSkillFile(app, "sample-skill", path)).toThrow();
    expect(readFileSync(join(external, "secret.md"), "utf8")).toBe("不改");
    expect(listSkillFiles(app, "sample-skill").some((f) => f.path.startsWith("linked"))).toBe(false);
    await expect(() => saveSkill(app, { name: "sample-skill", description: "修改", body: "改", files: { "linked/secret.md": "覆盖" } })).rejects.toThrow();
    expect(readSkill(app, "sample-skill").description).toBe("示例");
  });
});
