import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { describe, expect, it } from "vitest";
import { retireRoles, roleOverlay } from "../src/agents/builtin-roles.ts";
import { loadRole, prepareRun } from "../src/agents/runner.ts";
import { listRuns } from "../src/agents/runs.ts";
import { run } from "../src/core/db.ts";
import { revokeToolToken } from "../src/agents/tools.ts";
import { agentProfileSchema, currentRoleName, loadConfig, moveOldSettings, roleGroups, roleNames } from "../src/core/config.ts";
import { ITEM_ROLE, itemRoleTools } from "../src/items/item-role.ts";
import { testApp } from "./helpers.ts";

/** 事项收尾 (item-keeper) is part of item-follow now: one role for an item's background upkeep, its parts chosen by the run's kind. */
describe("one role for an item's background upkeep", () => {
  it("is one built-in role, listed once on the Agent page", () => {
    expect(roleNames).toContain(ITEM_ROLE);
    expect(roleNames as readonly string[]).not.toContain("item-keeper");
    expect(roleGroups.flatMap((g) => g.roles).filter((r) => r === ITEM_ROLE)).toHaveLength(1);
    expect(currentRoleName("item-keeper")).toBe("item-follow");
    expect(currentRoleName("heartbeat")).toBe("heartbeat");
    // A flow stage or an older caller that names the old role gets the new one, no error.
    expect(loadRole("item-keeper").name).toBe("item-follow");
  });

  it("moves settings saved under the old name to the new one, the new one's own winning", () => {
    const raw = {
      agents: {
        roles: { "item-keeper": "claude", heartbeat: "codex" },
        roleModels: { "item-keeper": { claude: { model: "small" }, codex: { effort: "low" } }, "item-follow": { codex: { effort: "medium" } } },
        roleGroups: { "item-keeper": "cheap" },
      },
      security: { operationRules: [{ id: "r1", scope: { roles: ["item-keeper", "item-follow", "assistant"] } }, { id: "r2", scope: { roles: ["assistant"] } }] },
    };
    moveOldSettings(raw);
    expect(raw.agents.roles).toEqual({ "item-follow": "claude", heartbeat: "codex" });
    expect(raw.agents.roleModels).toEqual({ "item-follow": { claude: { model: "small" }, codex: { effort: "medium" } } });
    expect(raw.agents.roleGroups).toEqual({ "item-follow": "cheap" });
    expect(raw.security.operationRules[0].scope.roles).toEqual(["item-follow", "assistant"]);
    expect(raw.security.operationRules[1].scope.roles).toEqual(["assistant"]);
    // The AI picked for item-follow itself is kept.
    const both = { agents: { roles: { "item-keeper": "claude", "item-follow": "codex" } } };
    moveOldSettings(both);
    expect(both.agents.roles).toEqual({ "item-follow": "codex" });
  });

  it("loads a config file that still names the old role", () => {
    const home = mkdtempSync(join(tmpdir(), "omem-item-role-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { roles: { "item-keeper": "claude" }, roleModels: { "item-keeper": { claude: { model: "small" } } } } }));
    const config = loadConfig(home);
    expect(config.agents.roles).toEqual({ "item-follow": "claude" });
    expect(config.agents.roleModels).toEqual({ "item-follow": { claude: { model: "small" } } });
  });

  it("carries the owner's overlay over and sets a customized copy aside", () => {
    const app = testApp();
    const dir = join(app.libraryDir, "_roles");
    mkdirSync(join(dir, ".base"), { recursive: true });
    writeFileSync(join(dir, "item-keeper.overlay.yaml"), YAML.stringify({ skills: { add: ["ticket-check"], remove: [] }, tools: { add: ["search"], remove: [] }, mcp: ["tickets"] }));
    writeFileSync(join(dir, "item-follow.overlay.yaml"), YAML.stringify({ skills: { add: ["release-notes"], remove: [] }, tools: { add: [], remove: [] } }));
    writeFileSync(join(dir, "item-keeper.md"), "---\ndescription: 我改过的收尾\ntools: [settle_items]\n---\n\n本人改过的说明");
    writeFileSync(join(dir, ".base", "item-keeper.md"), "旧的源码版本");
    const r = retireRoles(app);
    expect(r).toEqual([{ role: "item-keeper", into: "item-follow", overlay: true, copy: join(dir, ".retired", "item-keeper.md") }]);
    expect(roleOverlay(app, "item-follow")).toMatchObject({ skills: { add: ["release-notes", "ticket-check"] }, tools: { add: ["search"] }, mcp: ["tickets"] });
    expect(existsSync(join(dir, "item-keeper.overlay.yaml"))).toBe(false);
    expect(existsSync(join(dir, "item-keeper.md"))).toBe(false);
    expect(readFileSync(join(dir, ".retired", "item-keeper.md"), "utf8")).toContain("本人改过的说明");
    // The role in use is the source version, with the added skills on top.
    expect(loadRole("item-follow", app).skills).toContain("ticket-check");
    // Nothing left to move: a second start does nothing.
    expect(retireRoles(app)).toEqual([]);
    // Runs recorded under the old name still show when the runs are filtered by the merged role.
    run(app.db, "insert into runs(id,kind,status,title,created_at,roles) values('old_settle','item-settle','done','以前的收尾',?,'|item-keeper|')", new Date().toISOString());
    expect(listRuns(app, { kind: "role:item-follow" }).map((r) => r.id)).toContain("old_settle");
    app.db.close();
  });

  it("gives each kind of run its sections and the tool it hands in with", () => {
    const app = testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles = [agentProfileSchema.parse({ id: "candidate", command: "test", transport: "acp" })];
    const prep = (kind: "item-follow" | "item-settle", input = {}) => {
      const p = prepareRun(app, { actor: { role: ITEM_ROLE }, profileId: "candidate", spaceId: "personal", runId: null, scene: { chat: false, kind }, ...itemRoleTools(kind, input) });
      revokeToolToken(p.token);
      return p;
    };
    const follow = prep("item-follow");
    expect(follow.system).toContain("## 有新动静：说清这件事变了什么");
    expect(follow.system).toContain("## 怎么读材料");
    expect(follow.system).not.toContain("## 收尾");
    expect(follow.system).not.toContain("## 到期前看一眼");
    expect([...follow.tools]).toContain("note_item_change");
    expect([...follow.tools]).not.toContain("settle_items");
    const settle = prep("item-settle");
    expect(settle.system).toContain("## 收尾：这件事办完没有");
    expect(settle.system).toContain("## 到期前看一眼");
    expect(settle.system).not.toContain("## 有新动静");
    expect([...settle.tools]).toContain("settle_items");
    expect([...settle.tools]).toContain("list_items");
    expect([...settle.tools]).not.toContain("note_item_change");
    expect(itemRoleTools("item-settle")).toMatchObject({ requiredTools: ["settle_items"] });
    // 从这件事学习: a proposal, nothing to settle.
    const teach = itemRoleTools("item-settle", { situationTeaching: "i_1" });
    expect(teach).toMatchObject({ addTools: ["propose_situation"], requiredTools: ["propose_situation"] });
    expect(teach.denyTools).toContain("settle_items");
    expect([...prep("item-settle", { situationTeaching: "i_1" }).tools]).toContain("propose_situation");
    app.db.close();
  });
});

/** 写技术方案 was `designer`: now `tech-designer`, the same role, so what the owner set and wrote for it follows the name. */
describe("a built-in role under a new name", () => {
  it("answers to the old name and keeps its settings", () => {
    expect(roleNames).toContain("tech-designer");
    expect(roleNames as readonly string[]).not.toContain("designer");
    expect(loadRole("designer").name).toBe("tech-designer");
    const raw = { agents: { roles: { designer: "claude" }, roleGroups: { designer: "deep" } }, security: { operationRules: [{ id: "r1", scope: { roles: ["designer"] } }] } };
    moveOldSettings(raw);
    expect(raw.agents.roles).toEqual({ "tech-designer": "claude" });
    expect(raw.agents.roleGroups).toEqual({ "tech-designer": "deep" });
    expect(raw.security.operationRules[0].scope.roles).toEqual(["tech-designer"]);
  });

  it("moves the owner's customized text along with its base, not aside", () => {
    const app = testApp();
    const dir = join(app.libraryDir, "_roles");
    mkdirSync(join(dir, ".base"), { recursive: true });
    const mine = readFileSync(join(import.meta.dirname, "..", "roles", "tech-designer.md"), "utf8") + "\n\n本人加的一段：方案里先写回滚办法。\n";
    writeFileSync(join(dir, "designer.md"), mine);
    writeFileSync(join(dir, ".base", "designer.md"), "当时的源码版本");
    expect(retireRoles(app)).toEqual([{ role: "designer", into: "tech-designer", overlay: false, copy: null, renamed: true, moved: true }]);
    expect(existsSync(join(dir, "designer.md"))).toBe(false);
    expect(readFileSync(join(dir, "tech-designer.md"), "utf8")).toBe(mine);
    expect(readFileSync(join(dir, ".base", "tech-designer.md"), "utf8")).toBe("当时的源码版本");
    expect(existsSync(join(dir, ".retired", "designer.md"))).toBe(false);
    expect(loadRole("tech-designer", app).body).toContain("方案里先写回滚办法");
    expect(retireRoles(app)).toEqual([]);
    // Runs recorded under the old name still show when filtered by the new one.
    run(app.db, "insert into runs(id,kind,status,title,created_at,roles) values('old_design','design','done','以前的方案',?,'|designer|')", new Date().toISOString());
    expect(listRuns(app, { kind: "role:tech-designer" }).map((r) => r.id)).toContain("old_design");
    app.db.close();
  });
});
