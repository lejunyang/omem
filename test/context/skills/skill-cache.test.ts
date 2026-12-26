import { describe, expect, it } from "vitest";
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forgetSkillCache, listSkills, readSkill, saveSkill, setSkillStatus } from "../../../src/kernel/agent/prompt/specs.ts";
import { testApp } from "../../helpers.ts";

/** A skill read within a couple of seconds of its last change is not kept; these tests date the files back so it is. */
const T0 = Date.now();
const past = (seconds: number) => new Date(T0 - seconds * 1000);
function age(paths: string[], seconds = 60) {
  for (const p of paths) utimesSync(p, past(seconds), past(seconds));
}

describe("skill read cache", () => {
  it("keeps a skill while its stat stays the same and reads it again when the file changes", async () => {
    const app = await testApp();
    const s = await saveSkill(app, { name: "cache-demo", description: "示例", body: "第一版正文" }, "user");
    const file = join(s.dir, "SKILL.md");
    age([file, s.dir, join(app.libraryDir, "_skills")]);
    expect(readSkill(app, "cache-demo").body).toBe("第一版正文");
    // Same size, same mtime and inode: the kept copy is served (proves the cache is used).
    const raw = "---\nname: cache-demo\ndescription: 示例\n---\n\n第二版正文\n";
    writeFileSync(file, raw);
    const kept = statSync(file);
    utimesSync(file, past(60), past(60));
    expect(statSync(file).size).toBe(kept.size);
    expect(readSkill(app, "cache-demo").body).toBe("第一版正文");
    // An edit outside omem moves the mtime: read again.
    utimesSync(file, past(30), past(30));
    expect(readSkill(app, "cache-demo").body).toBe("第二版正文");
    // A change of size is seen even with the old mtime.
    writeFileSync(file, raw.replace("第二版正文", "第三版，长一些的正文"));
    utimesSync(file, past(30), past(30));
    expect(readSkill(app, "cache-demo").body).toBe("第三版，长一些的正文");
  });

  it("forgetSkillCache drops what was kept; omem's own writers call it", async () => {
    const app = await testApp();
    const s = await saveSkill(app, { name: "cache-forget", description: "示例", body: "原来的正文" }, "user");
    const file = join(s.dir, "SKILL.md");
    age([file, s.dir]);
    expect(readSkill(app, "cache-forget").body).toBe("原来的正文");
    writeFileSync(file, "---\nname: cache-forget\ndescription: 示例\n---\n\n改过的正文\n");
    age([file]);
    expect(readSkill(app, "cache-forget").body).toBe("原来的正文");
    forgetSkillCache();
    expect(readSkill(app, "cache-forget").body).toBe("改过的正文");
    age([file, s.dir]);
    readSkill(app, "cache-forget");
    expect(setSkillStatus(app, "cache-forget", "draft").status).toBe("draft");
    expect(listSkills(app).map((x) => x.name)).not.toContain("cache-forget");
    expect(listSkills(app, { includeDrafts: true }).find((x) => x.name === "cache-forget")?.status).toBe("draft");
  });

  it("sees skill folders added and removed, and files added inside a skill", async () => {
    const app = await testApp();
    const root = join(app.libraryDir, "_skills");
    const a = await saveSkill(app, { name: "cache-a", description: "甲", body: "甲的正文", files: { "references/one.md": "一" } }, "user");
    age([join(a.dir, "SKILL.md"), a.dir, join(a.dir, "references"), root]);
    expect(listSkills(app).map((x) => x.name)).toEqual(["cache-a"]);
    expect(readSkill(app, "cache-a").files).toEqual(["references/one.md"]);

    // Written straight into the folder (a git pull, an edit by hand), not through omem.
    mkdirSync(join(root, "cache-b"));
    writeFileSync(join(root, "cache-b", "SKILL.md"), "---\nname: cache-b\ndescription: 乙\n---\n\n乙的正文\n");
    expect(listSkills(app).map((x) => x.name)).toEqual(["cache-a", "cache-b"]);
    age([root, join(root, "cache-b"), join(root, "cache-b", "SKILL.md")], 50);
    expect(listSkills(app).map((x) => x.name)).toEqual(["cache-a", "cache-b"]);

    writeFileSync(join(a.dir, "references", "two.md"), "二");
    expect(readSkill(app, "cache-a").files).toEqual(["references/one.md", "references/two.md"]);

    rmSync(join(root, "cache-b"), { recursive: true });
    expect(listSkills(app).map((x) => x.name)).toEqual(["cache-a"]);
    expect(() => readSkill(app, "cache-b")).toThrow(/没有名为 cache-b 的技能/);

    // A folder without SKILL.md is not a skill.
    mkdirSync(join(root, "not-a-skill"));
    expect(listSkills(app).map((x) => x.name)).toEqual(["cache-a"]);
  });

  it("hands out copies: a caller changing the result does not change the kept skill", async () => {
    const app = await testApp();
    const s = await saveSkill(app, { name: "cache-copy", description: "示例", body: "正文", files: { "notes.md": "注" } }, "user");
    age([join(s.dir, "SKILL.md"), s.dir]);
    readSkill(app, "cache-copy").files.push("invented.md");
    expect(readSkill(app, "cache-copy").files).toEqual(["notes.md"]);
  });
});
