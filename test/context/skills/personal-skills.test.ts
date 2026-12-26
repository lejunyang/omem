import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { updateRoleMeta } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { deletePersonalSkill, findPersonalSkill, listPersonalSkills, PERSONAL_SKILL_LIMITS, personalSkillLines, personalSkillsDir, readPersonalSkill, readPersonalSkillFile, savePersonalSkill, setPersonalSkillStatus, takeBackSkill } from "../../../src/context/skills/personal-skills.ts";
import { loadSkillGroups, saveSkillGroups } from "../../../src/context/skills/skill-groups.ts";
import { findSkill, listSkills, saveAgentSpec, saveSkill, splitFrontmatter } from "../../../src/kernel/agent/prompt/specs.ts";
import { fileHistory } from "../../../src/core/git.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { createApiToken, createUser, OWNER, personalSpaceId } from "../../../src/core/users.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { BROWSER_STEPS_FILE } from "../../../src/adapters/remote/browser/browser-steps.ts";
import { profilesRoot, renameProfile } from "../../../src/adapters/remote/profiles.ts";
import { testApp } from "../../helpers.ts";

const sample = (name: string) => ({ name, description: "整理周报", body: "先按项目分段" });
const status = (status: number, message: string | RegExp) => ({ status, message: typeof message === "string" ? message : expect.stringMatching(message) });

describe("personal skills", () => {
  it("keeps each person's files out of other personal catalogs and the team catalog", async () => {
    const app = await testApp();
    await createUser(app, { name: "小王", id: "xiaowang", role: "member" });
    await setAssist(app, { defaults: { skills: true } });
    const skill = savePersonalSkill(app, "xiaowang", { ...sample("weekly"), files: { "references/z.md": "乙", "references/checks/a.md": "甲" } }, "user");
    expect(skill).toEqual({ ...sample("weekly"), status: "active", userId: "xiaowang", files: ["references/checks/a.md", "references/z.md"], shadowed: false });
    expect(findPersonalSkill(app, "xiaowang", "weekly")).toEqual(skill);
    expect(readPersonalSkillFile(app, "xiaowang", "weekly", "references/checks/a.md")).toBe("甲");
    expect(listPersonalSkills(app, "xiaolin")).toEqual([]);
    expect(listPersonalSkills(app, OWNER)).toEqual([]);
    expect(listSkills(app)).toEqual([]);
    expect(() => readPersonalSkill(app, "xiaolin", "weekly")).toThrow(expect.objectContaining(status(404, "没有名为 weekly 的技能")));
    expect(await personalSkillLines(app, "xiaowang")).toBe("- weekly：整理周报");
  });

  it("rejects team names on creation without blocking edits or deletion of shadowed skills", async () => {
    const app = await testApp();
    await saveSkill(app, { ...sample("shared"), status: "draft" }, "user");
    saveSkillGroups(app, { groups: { "team-group": { enabled: false } }, skills: { shared: { group: "team-group" } } });
    for (const name of ["shared", "team-group"]) {
      expect(() => savePersonalSkill(app, "xiaowang", sample(name), "user"))
        .toThrow(expect.objectContaining(status(409, `团队里已经有名为 ${name} 的技能，换一个名字`)));
    }
    savePersonalSkill(app, "xiaowang", sample("weekly"), "user");
    await saveSkill(app, sample("weekly"), "user");
    expect(readPersonalSkill(app, "xiaowang", "weekly").shadowed).toBe(true);
    expect(await personalSkillLines(app, "xiaowang")).toBe("");
    expect(savePersonalSkill(app, "xiaowang", { ...sample("weekly"), body: "新正文" }, "user")).toMatchObject({ body: "新正文", shadowed: true });
    deletePersonalSkill(app, "xiaowang", "weekly", "user");
    expect(findSkill(app, "weekly")?.body).toBe(sample("weekly").body);
  });

  it("limits member content and batches before writing any files; the owner is exempt except for browser steps", async () => {
    const app = await testApp();
    const { bodyBytes, referenceBytes } = PERSONAL_SKILL_LIMITS;
    for (const path of ["scripts/run.sh", "notes.md", "references/checklist.txt"]) {
      expect(() => savePersonalSkill(app, "xiaowang", { ...sample("weekly"), files: { [path]: "示例" } }, "user"))
        .toThrow(expect.objectContaining(status(400, /references\/.*\.md/)));
    }
    for (const userId of ["xiaowang", OWNER]) {
      expect(() => savePersonalSkill(app, userId, { ...sample("weekly"), files: { [BROWSER_STEPS_FILE]: "{}" } }, "user"))
        .toThrow(expect.objectContaining(status(400, /只能放在团队层/)));
    }
    expect(() => savePersonalSkill(app, "xiaowang", { ...sample("weekly"), body: "甲".repeat(Math.ceil((bodyBytes + 1) / 3)) }, "user"))
      .toThrow(expect.objectContaining(status(400, /正文不能超过 20 KB/)));
    const draft = sample("weekly");
    const ref = "references/one.md";
    savePersonalSkill(app, "xiaowang", { ...draft, files: { [ref]: "x".repeat(referenceBytes) } }, "user");
    expect(() => savePersonalSkill(app, "xiaowang", { ...draft, body: "改动", files: { "references/two.md": "乙" } }, "user"))
      .toThrow(expect.objectContaining(status(400, /合计不能超过 200 KB/)));
    expect(readPersonalSkill(app, "xiaowang", "weekly")).toMatchObject({ body: draft.body, files: [ref] });
    const changed = savePersonalSkill(app, "xiaowang", { ...draft, files: { [ref]: "x".repeat(referenceBytes - 3), "references/two.md": "乙" } }, "user");
    expect(changed.files).toEqual([ref, "references/two.md"]);
    expect(savePersonalSkill(app, OWNER, { ...draft, body: "x".repeat(bodyBytes + 1), files: { "scripts/run.sh": "示例", [ref]: "x".repeat(referenceBytes + 1) } }, "user").files)
      .toEqual([ref, "scripts/run.sh"]);
  });

  it("counts drafts toward the member limit but neither owner skills nor member edits are blocked", async () => {
    const app = await testApp();
    const { count } = PERSONAL_SKILL_LIMITS;
    for (const userId of ["xiaowang", OWNER]) {
      const dir = personalSkillsDir(app, userId);
      for (let i = 0; i < count; i++) {
        const path = join(dir, `skill-${i}`);
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, "SKILL.md"), "---\ndescription: 示例\nstatus: draft\n---\n正文\n");
      }
    }
    expect(() => savePersonalSkill(app, "xiaowang", sample("weekly"), "agent"))
      .toThrow(expect.objectContaining(status(400, /最多保存 30 个/)));
    expect(savePersonalSkill(app, "xiaowang", sample("skill-0"), "agent").status).toBe("active");
    expect(savePersonalSkill(app, OWNER, sample("weekly"), "user").name).toBe("weekly");
    expect(listPersonalSkills(app, OWNER, { includeDrafts: true })).toHaveLength(count + 1);
  });

  it("preserves unrelated frontmatter and files, strips member requires, and records the actor", async () => {
    const app = await testApp();
    const rel = "_users/xiaowang/skills/weekly/SKILL.md";
    savePersonalSkill(app, "xiaowang", { ...sample("weekly"), files: { "references/guide.md": "参考" } }, "user");
    const entry = join(app.libraryDir, rel);
    writeFileSync(entry, "---\nname: weekly\ndescription: 示例\nrequires: [ai:image]\nextra: kept\n---\n正文\n");
    savePersonalSkill(app, "xiaowang", sample("weekly"), "agent");
    expect(splitFrontmatter(readFileSync(entry, "utf8")).meta).toEqual({ name: "weekly", description: "整理周报", extra: "kept" });
    expect(readPersonalSkillFile(app, "xiaowang", "weekly", "references/guide.md")).toBe("参考");
    expect(fileHistory(app.libraryDir, rel).map(c => c.message)).toEqual([
      "agent: update personal skill weekly for xiaowang",
      "member:xiaowang: create personal skill weekly",
    ]);
    savePersonalSkill(app, OWNER, sample("weekly"), "user");
    expect(fileHistory(app.libraryDir, "_users/owner/skills/weekly/SKILL.md")[0]?.message).toBe("user: create personal skill weekly");
  });

  it("lists drafts on request and removes the directory when deleted", async () => {
    const app = await testApp();
    savePersonalSkill(app, "xiaowang", sample("weekly"), "user");
    expect(setPersonalSkillStatus(app, "xiaowang", "weekly", "draft", "user").status).toBe("draft");
    expect(listPersonalSkills(app, "xiaowang")).toEqual([]);
    expect(listPersonalSkills(app, "xiaowang", { includeDrafts: true })).toMatchObject([{ name: "weekly", status: "draft" }]);
    deletePersonalSkill(app, "xiaowang", "weekly", "user");
    expect(existsSync(join(personalSkillsDir(app, "xiaowang"), "weekly"))).toBe(false);
    expect(findPersonalSkill(app, "xiaowang", "weekly")).toBeNull();
  });

  it("rejects invalid ids, names and paths and does not follow linked directories", async () => {
    const app = await testApp();
    for (const invalid of ["..", "Upper", "nested/name", "a\\b", "a".repeat(49)]) {
      expect(() => personalSkillsDir(app, invalid)).toThrow(expect.objectContaining(status(400, /用户 id不合法/)));
      expect(() => savePersonalSkill(app, "xiaowang", sample(invalid), "user")).toThrow(expect.objectContaining(status(400, /技能名称不合法/)));
    }
    const target = savePersonalSkill(app, "xiaolin", sample("weekly"), "user");
    const root = personalSkillsDir(app, "xiaowang");
    mkdirSync(root, { recursive: true });
    symlinkSync(join(personalSkillsDir(app, "xiaolin"), "weekly"), join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    expect(listPersonalSkills(app, "xiaowang")).toEqual([]);
    expect(() => readPersonalSkill(app, "xiaowang", "linked")).toThrow(expect.objectContaining(status(400, /符号链接/)));
    expect(() => savePersonalSkill(app, "xiaowang", sample("linked"), "user")).toThrow(expect.objectContaining(status(400, /符号链接/)));
    expect(readPersonalSkill(app, "xiaolin", "weekly")).toEqual(target);
    for (const path of ["../xiaolin/skills/weekly/SKILL.md", "references\\a.md", "C:/notes.md", "references/.git/config.md", "skill.md"]) {
      expect(() => savePersonalSkill(app, OWNER, { ...sample("weekly"), files: { [path]: "示例" } }, "user"))
        .toThrow(expect.objectContaining({ status: 400 }));
    }
  });

  it("reports all mounts and moves the whole team skill in a single library commit once detached", async () => {
    const app = await testApp();
    await saveSkill(app, { ...sample("weekly"), files: { "scripts/demo.txt": "样例" } }, "user");
    saveSkillGroups(app, { groups: { writing: { enabled: true } }, skills: { weekly: { group: "writing" } } });
    saveAgentSpec(app, { name: "draft-profile", description: "示例档案", prompt: "照步骤做", skills: ["weekly"], status: "draft" }, "user");
    updateRoleMeta(app, "assistant", meta => ({ ...meta, skills: [...meta.skills, "weekly"] }), "user");
    await createSpace(app, { id: "demo-space", name: "示例空间" });
    await updateSpace(app, "demo-space", { settings: { skills: ["weekly"] } });
    await expect(() => takeBackSkill(app, "weekly", OWNER)).rejects.toThrow(expect.objectContaining(status(409, /Agent 档案「draft-profile」.*内置角色「assistant」.*空间「示例空间」/)));
    expect(findSkill(app, "weekly")).not.toBeNull();
    saveAgentSpec(app, { name: "draft-profile", skills: [] }, "user");
    updateRoleMeta(app, "assistant", meta => ({ ...meta, skills: meta.skills.filter(s => s !== "weekly") }), "user");
    await updateSpace(app, "demo-space", { settings: { skills: [] } });
    const hidden = personalSpaceId((await createUser(app, { name: "成员", id: "private-reader" })).id);
    app.config.members.ownerSeesPersonal = false;
    await updateSpace(app, hidden, { settings: { skills: ["weekly"] } });
    await expect(() => takeBackSkill(app, "weekly", OWNER)).rejects.toThrow("还有不可见的空间在用这个技能，请先让空间主人解除挂载");
    await updateSpace(app, hidden, { settings: { skills: [] } });
    expect(await takeBackSkill(app, "weekly", OWNER)).toMatchObject({ userId: OWNER, name: "weekly", files: ["scripts/demo.txt"], shadowed: false });
    expect(findSkill(app, "weekly")).toBeNull();
    expect(readPersonalSkillFile(app, OWNER, "weekly", "scripts/demo.txt")).toBe("样例");
    expect(loadSkillGroups(app)).toEqual({ groups: {}, skills: {} });
    expect(fileHistory(app.libraryDir, "_users/owner/skills/weekly/SKILL.md")[0]?.message).toBe("user: take back skill weekly as personal");
  });

  it("does not move a team skill with browser steps, an upstream origin, or an existing owner copy", async () => {
    const app = await testApp();
    const steps = await saveSkill(app, sample("browser-skill"), "user");
    mkdirSync(join(steps.dir, "browser"));
    writeFileSync(join(steps.dir, BROWSER_STEPS_FILE), "{}");
    await expect(() => takeBackSkill(app, "browser-skill", OWNER)).rejects.toThrow(expect.objectContaining(status(409, /固定步骤.*团队层/)));
    await saveSkill(app, sample("adopted"), "user");
    saveSkillGroups(app, { groups: {}, skills: { adopted: { origin: "example-agent:adopted" } } });
    await expect(() => takeBackSkill(app, "adopted", OWNER)).rejects.toThrow(expect.objectContaining(status(409, /接管.*不能收回/)));
    savePersonalSkill(app, OWNER, sample("weekly"), "user");
    await saveSkill(app, sample("weekly"), "user");
    await expect(() => takeBackSkill(app, "weekly", OWNER)).rejects.toThrow(expect.objectContaining(status(409, /本人已有/)));
    expect(listSkills(app).map(s => s.name)).toEqual(["adopted", "browser-skill", "weekly"]);
  });
});

it("finds profile references in the caller's nested skill files without exposing other members' paths", async () => {
  const app = await testApp();
  const name = "demo-browser";
  for (const userId of ["xiaowang", "xiaolin", OWNER]) {
    savePersonalSkill(app, userId, { ...sample("weekly"), files: { "references/checks/profile.md": name } }, "user");
    mkdirSync(join(profilesRoot(app, userId), name), { recursive: true });
  }
  for (const userId of ["xiaowang", OWNER]) {
    const renamed = await renameProfile(app, userId, name, "renamed-browser", new Set());
    expect(renamed.mentions.files).toEqual([`_users/${userId}/skills/weekly/references/checks/profile.md`]);
  }
});

it("isolates personal skill HTTP reads and keeps writes and take-back owner-only until capability integration", async () => {
  const { startServer } = await import("../../../src/app/http/server.ts");
  const app = await testApp();
  await createUser(app, { id: "xiaowang", name: "小王" });
  await createUser(app, { id: "xiaolin", name: "小林", role: "admin" });
  const headers = async (userId: string) => ({ authorization: `Bearer ${await createApiToken(app, userId, "test")}` });
  const wang = await headers("xiaowang"), lin = await headers("xiaolin");
  const { name, ...fields } = sample("weekly");
  savePersonalSkill(app, "xiaowang", { ...sample("weekly"), status: "draft", files: { "references/check.md": "清单" } }, "user");
  savePersonalSkill(app, "xiaolin", sample("checklist"), "user");
  await saveSkill(app, sample("team-skill"), "user");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const url = `/api/my/skills/${name}`;
    expect((await server.inject({ url: "/api/my/skills?userId=xiaolin", headers: wang })).json()).toEqual({
      skills: [{ name, description: fields.description, status: "draft", files: ["references/check.md"], shadowed: false }], limits: PERSONAL_SKILL_LIMITS, allowed: false,
    });
    expect((await server.inject({ url: "/api/my/skills", headers: lin })).json().skills.map((s: { name: string }) => s.name)).toEqual(["checklist"]);
    expect((await server.inject({ url, headers: lin })).statusCode).toBe(404);
    expect((await server.inject({ url: `${url}/file?path=references%2Fcheck.md`, headers: wang })).json()).toEqual({ raw: "清单" });
    expect((await server.inject({ method: "PUT", url, headers: wang, payload: fields })).statusCode).toBe(403);
    expect((await server.inject({ method: "PUT", url: `${url}/status`, headers: wang, payload: { status: "active" } })).statusCode).toBe(403);
    expect((await server.inject({ method: "DELETE", url, headers: wang })).statusCode).toBe(403);
    const viewer = "/api/members/xiaowang/skills";
    expect((await server.inject({ url: viewer, headers: lin })).statusCode).toBe(403);
    expect((await server.inject({ url: viewer })).json().skills).toMatchObject([{ name, status: "draft" }]);
    expect((await server.inject({ url: `${viewer}/${name}` })).json()).toMatchObject({ name, body: fields.body });
    const takeBack = "/api/skills/team-skill/take-back";
    const manager = await createUser(app, { id: "team-manager", name: "管理员", role: "admin" });
    await expect(() => takeBackSkill(app, "team-skill", manager.id)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    expect((await server.inject({ method: "POST", url: takeBack, headers: { authorization: "Bearer " + await createApiToken(app, manager.id) }, payload: { userId: OWNER } })).statusCode).toBe(403);
    for (const headers of [wang, lin]) expect((await server.inject({ method: "POST", url: takeBack, headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: takeBack })).json()).toMatchObject({ name: "team-skill", userId: OWNER });
    expect((await server.inject({ method: "PUT", url, payload: fields })).json()).toMatchObject({ name, userId: OWNER });
    expect((await server.inject({ method: "PUT", url: `${url}/status`, payload: { status: "draft" } })).json()).toMatchObject({ status: "draft" });
    expect((await server.inject({ method: "DELETE", url })).json()).toEqual({ ok: true });
    expect((await server.inject({ url, headers: wang })).json()).toMatchObject({ name, body: fields.body, status: "draft" });
  } finally { await server.close(); }
});
