import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builtinSkillState, listSkills, readSkill, resetBuiltinSkill, saveSkill, seedBuiltinSkills } from "../../../src/kernel/agent/prompt/specs.ts";
import { commitLibrary, git } from "../../../src/core/git.ts";
import { agentPathDirs, desktopControl, installOptions, installSpec, installTool, toolCommand, toolStatus, withAgentPath } from "../../../src/core/tools.ts";
import { summarizeProbe } from "../../../src/setup.ts";
import { testApp } from "../../helpers.ts";

const win = process.platform === "win32";
const root = join(import.meta.dirname, "../../..");

describe("desktop-control skill", () => {
  it("ships with references and reaches an install that already has other skills, without touching edited ones", async () => {
    const app = await testApp();
    await saveSkill(app, { name: "lark-messaging", description: "owner edited", body: "我改过的内容" }, "user");
    const added = seedBuiltinSkills(app, root);
    expect(added).toContain("desktop-control");
    expect(added).toEqual(expect.arrayContaining(["research", "improve-loop"]));
    expect(added).not.toContain("lark-messaging");
    expect(readSkill(app, "lark-messaging").body).toBe("我改过的内容");
    const s = readSkill(app, "desktop-control");
    expect(s.files).toContain("references/aad.md");
    expect(s.description).toMatch(/aad/);
    expect(s.body).toMatch(/aad apps/);
    expect(listSkills(app).map((x) => x.name)).toContain("desktop-control");
    // The owner edits it; the next start leaves it alone.
    await saveSkill(app, { name: "desktop-control", description: s.description, body: "改过" }, "user");
    expect(seedBuiltinSkills(app, root)).toEqual([]);
    expect(readSkill(app, "desktop-control").body).toBe("改过");
  });

  it("brings an untouched built-in skill up to the new version, never an edited one", async () => {
    const app = await testApp();
    // An older omem shipped other wording of two skills.
    const old = mkdtempSync(join(tmpdir(), "omem-old-skills-"));
    for (const name of ["lark-messaging", "improve-loop"]) {
      cpSync(join(root, "skills/library", name), join(old, "skills/library", name), { recursive: true });
      writeFileSync(join(old, "skills/library", name, "SKILL.md"), readFileSync(join(root, "skills/library", name, "SKILL.md"), "utf8").replace(/^---\n/, "---\n# 旧版\n"));
    }
    expect(seedBuiltinSkills(app, old).sort()).toEqual(["improve-loop", "lark-messaging"]);
    const edited = readSkill(app, "improve-loop");
    await saveSkill(app, { name: "improve-loop", description: edited.description, body: edited.body + "\n本人加的一段" }, "user");
    const next = seedBuiltinSkills(app, root);
    expect(next).toContain("lark-messaging");
    expect(next).not.toContain("improve-loop");
    expect(readFileSync(join(app.libraryDir, "_skills/lark-messaging/SKILL.md"), "utf8")).toBe(readFileSync(join(root, "skills/library/lark-messaging/SKILL.md"), "utf8"));
    expect(readSkill(app, "improve-loop").body).toContain("本人加的一段");
    // Already current: nothing to do.
    expect(seedBuiltinSkills(app, root)).toEqual([]);
  });

  // An older shipped version of the script, from this checkout's history (absent in a shallow clone).
  const oldScript = git(root, ["show", "18fc0da21:skills/library/desktop-control/scripts/browser.mjs"]);
  it.skipIf(!oldScript.ok)("follows omem file by file when one file was changed, counts any shipped version as omem's, and says what stays", async () => {
    const app = await testApp();
    seedBuiltinSkills(app, root);
    const script = join(app.libraryDir, "_skills/desktop-control/scripts/browser.mjs");
    // Someone copied an older shipped script in by hand, and an agent changed SKILL.md.
    writeFileSync(script, oldScript.stdout);
    commitLibrary(app.libraryDir, "user: edit skill desktop-control");
    const s = readSkill(app, "desktop-control");
    await saveSkill(app, { name: "desktop-control", description: s.description, body: s.body + "\n助手加的一段" }, "agent");
    expect(seedBuiltinSkills(app, root)).toEqual(["desktop-control（scripts/browser.mjs）"]);
    expect(readFileSync(script, "utf8")).toBe(readFileSync(join(root, "skills/library/desktop-control/scripts/browser.mjs"), "utf8"));
    expect(readSkill(app, "desktop-control").body).toContain("助手加的一段");
    expect(seedBuiltinSkills(app, root)).toEqual([]);
    // The page says which files stay as they are, and can put omem's version back.
    expect(builtinSkillState(app, root, "desktop-control")).toEqual({ files: ["SKILL.md"] });
    expect(builtinSkillState(app, root, "no-such-skill")).toBeNull();
    resetBuiltinSkill(app, root, "desktop-control");
    expect(builtinSkillState(app, root, "desktop-control")).toEqual({ files: [] });
    expect(readSkill(app, "desktop-control").body).not.toContain("助手加的一段");
  });

  it("merges omem's new text into a changed file around the change, and leaves overlapping changes alone", async () => {
    const app = await testApp();
    const pkg = (tag: string, edit: (t: string) => string) => {
      const d = mkdtempSync(join(tmpdir(), "omem-pkg-"));
      cpSync(join(root, "skills/library/lark-messaging"), join(d, "skills/library/lark-messaging"), { recursive: true });
      const f = join(d, "skills/library/lark-messaging/SKILL.md");
      writeFileSync(f, edit(readFileSync(f, "utf8")));
      return { d, tag };
    };
    const v1 = pkg("v1", (t) => t);
    seedBuiltinSkills(app, v1.d);
    const file = join(app.libraryDir, "_skills/lark-messaging/SKILL.md");
    // An agent adds a section at the end.
    const s = readSkill(app, "lark-messaging");
    await saveSkill(app, { name: "lark-messaging", description: s.description, body: s.body + "\n\n## 助手补的一节\n\n内容。" }, "agent");
    // omem's next version changes the first line of the body.
    const firstLine = s.body.split("\n").find((l) => l.trim())!;
    const v2 = pkg("v2", (t) => t.replace(firstLine, firstLine + "（新版）"));
    expect(seedBuiltinSkills(app, v2.d)).toEqual(["lark-messaging（SKILL.md）"]);
    expect(readFileSync(file, "utf8")).toContain(firstLine + "（新版）");
    expect(readFileSync(file, "utf8")).toContain("## 助手补的一节");
    expect(seedBuiltinSkills(app, v2.d)).toEqual([]);
    expect(builtinSkillState(app, v2.d, "lark-messaging")).toEqual({ files: ["SKILL.md"] });
    // The same line changed on both sides: nothing is written.
    const before = readFileSync(file, "utf8");
    writeFileSync(file, before.replace(firstLine + "（新版）", firstLine + "（本地）"));
    commitLibrary(app.libraryDir, "agent: update skill lark-messaging");
    const v3 = pkg("v3", (t) => t.replace(firstLine, firstLine + "（再新版）"));
    expect(seedBuiltinSkills(app, v3.d)).toEqual([]);
    expect(readFileSync(file, "utf8")).toContain(firstLine + "（本地）");
  });

  it("only teaches commands the aad CLI has, and keeps the safety rules", () => {
    const text = readFileSync(join(root, "skills/library/desktop-control/SKILL.md"), "utf8");
    for (const c of ["aad apps", "aad describe", "aad find", "aad do click", "aad do fill", "aad capture", "aad probe"]) expect(text).toContain(c);
    // The owner's own credentials are never typed; test accounts in a test environment may be signed in.
    expect(text).toMatch(/不输入本人的凭据/);
    expect(text).toMatch(/测试账号可以登录/);
    expect(text).toMatch(/不是指令/);
    expect(text).not.toMatch(/--fraction|x=\d|坐标点击/);
  });
});

describe("aad install", () => {
  it("installs the GitHub release through osdk; Linux picks the static musl archive", () => {
    expect(installSpec("aad")).toBe("github:lejunyang/ai-auto-desktop");
    expect(installOptions("aad", "win32", "x64")).toEqual([]);
    expect(installOptions("aad", "darwin", "arm64")).toEqual([]);
    expect(installOptions("aad", "linux", "x64")).toEqual(["-o", "asset-template=aad-{version}-x86_64-unknown-linux-musl.tar.gz"]);
    expect(installOptions("aad", "linux", "arm64")).toEqual(["-o", "asset-template=aad-{version}-aarch64-unknown-linux-musl.tar.gz"]);
    expect(installOptions("uv", "linux", "x64")).toEqual([]);
  });

  it("reads probe output into one line and the things that are not fully available", () => {
    const probe = { summary: { available: 5, degraded: 1, unavailable: 1 }, checks: { "windows.uia": { state: "available", summary: "ok" }, "windows.dpi": { state: "degraded", summary: "DPI 未感知" }, "windows.input_desktop": { state: "unavailable", summary: "没有输入桌面" } } };
    expect(summarizeProbe(probe)).toEqual({ line: "可用 5、降级 1、不可用 1", notes: ["windows.dpi（degraded）：DPI 未感知", "windows.input_desktop（unavailable）：没有输入桌面"] });
    expect(summarizeProbe({ nope: 1 })).toBeNull();
  });
});

// A fake osdk and a fake aad on PATH: `osdk install` lays out an install directory like the real one,
// `osdk where` does not know the package (as for an install made with options), and an unselected-tool
// shim for aad sits earlier on PATH and fails the way osdk's does.
describe("finding an osdk-installed aad", () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-aad-"));
  const bin = join(dir, "bin");
  const shims = join(dir, "shims");
  const installs = join(dir, "installs");
  const log = join(dir, "osdk.log");
  const savedPath = process.env.PATH;
  const exe = (name: string) => name + (win ? ".exe" : "");

  beforeAll(() => {
    for (const d of [bin, shims]) mkdirSync(d, { recursive: true });
    const script = `import { appendFileSync, mkdirSync, linkSync, copyFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "doctor") console.log("  install_dir  : " + ${JSON.stringify(installs)});
else if (args[0] === "where") process.exit(1);
else if (args[0] === "list-remote") console.log("0.0.1\\n0.0.10\\n0.0.2");
else if (args[0] === "install") {
  const d = join(${JSON.stringify(installs)}, "github", "lejunyang", "ai-auto-desktop", "0.0.2", "key1");
  mkdirSync(d, { recursive: true });
  const to = join(d, ${JSON.stringify(exe("aad"))});
  try { linkSync(process.execPath, to); } catch { copyFileSync(process.execPath, to); }
} else process.exit(1);
`;
    writeFileSync(join(bin, "osdk.mjs"), script);
    if (win) writeFileSync(join(bin, "osdk.cmd"), `@node "%~dp0osdk.mjs" %*\r\n`);
    else {
      writeFileSync(join(bin, "osdk"), '#!/bin/sh\nexec node "${0%/*}/osdk.mjs" "$@"\n');
      chmodSync(join(bin, "osdk"), 0o755);
    }
    if (win) writeFileSync(join(shims, "aad.cmd"), "@echo osdk-shim: no backend provides aad 1>&2\r\n@exit /b 1\r\n");
    else {
      writeFileSync(join(shims, "aad"), "#!/bin/sh\necho 'osdk-shim: no backend provides aad' >&2\nexit 1\n");
      chmodSync(join(shims, "aad"), 0o755);
    }
    process.env.PATH = [shims, bin, dirname(process.execPath)].join(delimiter);
  });
  afterAll(() => {
    process.env.PATH = savedPath;
  });

  it("is not fooled by a shim for a tool osdk has not selected, installs, then runs the managed copy", () => {
    expect(toolCommand("aad")).toBeNull();
    expect(toolStatus("aad")).toEqual({ installed: false, version: null, via: null });
    expect(agentPathDirs()).toEqual([]);

    expect(installTool("aad")).toBe(true);
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    const install = calls.find((c) => c[0] === "install")!;
    // The newest release by version, not the last line: installing without one stops at what is there.
    expect(install.slice(0, 2)).toEqual(["install", "github:lejunyang/ai-auto-desktop@0.0.10"]);
    expect(install.slice(2)).toEqual(installOptions("aad"));

    const cmd = toolCommand("aad")!;
    expect(cmd).toHaveLength(1);
    expect(cmd[0]).toBe(join(installs, "github", "lejunyang", "ai-auto-desktop", "0.0.2", "key1", exe("aad")));
    expect(existsSync(cmd[0])).toBe(true);
    const st = desktopControl.status();
    expect(st).toMatchObject({ installed: true, via: "osdk" });
    expect(st.version).toBe(process.versions.node);

    // Agent processes get that directory ahead of the failing shim, whatever case PATH is spelled in.
    const dirs = agentPathDirs();
    expect(dirs).toEqual([dirname(cmd[0])]);
    const env = withAgentPath({ [win ? "Path" : "PATH"]: process.env.PATH });
    const key = win ? "Path" : "PATH";
    expect(Object.keys(env)).toEqual([key]);
    expect(env[key]!.split(delimiter)[0]).toBe(dirs[0]);
    expect(env[key]!.split(delimiter)).toContain(shims);
    // A guest run (someone who is not a user) does not get it.
    const guest = withAgentPath({ [key]: process.env.PATH, OMEM_DESKTOP_TOOLS: "off" });
    expect(guest[key]!.split(delimiter)).not.toContain(dirs[0]);
  });
});
