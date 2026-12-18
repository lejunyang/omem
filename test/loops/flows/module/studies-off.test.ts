import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { applyPreset, previewPresetApplication } from "../../../../src/app/preset-apply.ts";
import { setModule } from "../../../../src/app/cli-modules.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { parseFlow, saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { runFlowStage, startFlow } from "../../../../src/loops/flows/engine.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";
import { testApp } from "../../../helpers.ts";

const homes = new Set<string>();
const fixture = () => { const app = testApp(); homes.add(app.home); return app; };
afterEach(() => {
  syncModules({});
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  homes.clear();
});
const root = process.cwd();
const study = readFileSync(join(root, "flows/library/study.yaml"), "utf8");
const actor = { actor: "owner", userId: "owner" };
const realBoot = (home: string, mode: string) => execFileSync(process.execPath,
  ["test/loops/flows/module/studies-off-native.ts", home, mode], { encoding: "utf8", windowsHide: true, timeout: 25_000 });
function applyTeam(app: ReturnType<typeof testApp>) {
  const plan = previewPresetApplication(app, "owner", "team-development");
  expect(applyPreset(app, "owner", "team-development", plan.revision).status).toBe("saved");
}
it("团队研发真实启动不播停用的研究模板，不影响普通模板", () => {
  const app = fixture();
  try { applyTeam(app); } finally { app.db.close(); }
  expect(realBoot(app.home, "fresh")).toContain("真实启动与研究模块边界通过");
}, 40_000);

it("团队研发仍可读旧研究定义但不能启动，普通自定义流程不受影响，重开能用研究", () => {
  const app = fixture();
  try {
    saveFlow(app, study.replace(/^id: study$/m, "id: user-study"), "owner");
    saveFlow(app, "id: user-local\nname: 自定义流程\nstages:\n  - id: wait\n    name: 等待核对\n    by: wait\n", "owner");
    applyTeam(app);
  } finally { app.db.close(); }
  expect(realBoot(app.home, "old")).toContain("真实启动与研究模块边界通过");
  const reopened = testApp(app.home);
  try { setModule(reopened, "studies", true); } finally { reopened.db.close(); }
  expect(realBoot(app.home, "reopened")).toContain("真实启动与研究模块边界通过");
}, 60_000);

it("保持旧 YAML 的工具限制，并阻止已排队的研究阶段改走普通 Agent", async () => {
  const app = fixture();
  try {
    const raw = "id: summary\nname: 归并\nstages:\n  - id: summary\n    name: 归并\n    by: {run: {agent: assistant}}\n    tools: [read_ledger]\n";
    saveFlow(app, raw, "owner");
    const item = upsertItem(app, undefined, { title: "核对计划", kind: "watch", spaceId: "personal" }, "user");
    await startFlow(app, item.id, "summary", actor);
    const stage = getStage(app, item.id, "summary");
    expect(stage.state).toBe("doing");
    const queued = getRun(app, stage.control.runId!);
    expect(queued.status).toBe("queued");
    syncModules({ modules: { disabled: ["studies"] } });
    expect(parseFlow(raw, false).stages[0].tools).toEqual(["read_ledger"]);
    expect(() => parseFlow(raw.replace("read_ledger", "read_source"), false)).toThrow("阶段 tools 只允许 study");
    expect(() => parseFlow(raw.replace("read_ledger", "study_push"), false)).toThrow("study_push 只能由宿主");
    expect(() => parseFlow(raw.replace("{run: {agent: assistant}}", "wait"), false)).toThrow("附加工具只适用于");
    const ctx = { app, run: queued, signal: new AbortController().signal, event() {}, output() {} };
    expect(await runFlowStage(ctx)).toMatchObject({ quiet: true });
    expect(getStage(app, item.id, "summary")).toMatchObject({ state: "blocked", note: expect.stringContaining("研究功能不可用") });
  } finally { app.db.close(); }
});
