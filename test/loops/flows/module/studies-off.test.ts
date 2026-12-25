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
import { startFlow } from "../../../../src/loops/flows/engine.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";
import { testApp } from "../../../helpers.ts";

const homes = new Set<string>();
const fixture = async () => { const app = await testApp(); homes.add(app.home); return app; };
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
async function applyTeam(app: Awaited<ReturnType<typeof testApp>>) {
  const plan = await previewPresetApplication(app, "owner", "team-development");
  expect((await applyPreset(app, "owner", "team-development", plan.revision)).status).toBe("saved");
}
it("团队研发真实启动不播停用的研究模板，不影响普通模板", async () => {
  const app = await fixture();
  try { await applyTeam(app); } finally { app.db.close(); }
  expect(realBoot(app.home, "fresh")).toContain("真实启动与研究模块边界通过");
}, 40_000);

it("团队研发仍可读、可改旧研究定义，普通自定义流程不受影响，重开能用研究", async () => {
  const app = await fixture();
  try {
    await saveFlow(app, study.replace(/^id: study$/m, "id: user-study"), "owner");
    await saveFlow(app, "id: user-local\nname: 自定义流程\nstages:\n  - id: wait\n    name: 等待核对\n    by: wait\n", "owner");
    await applyTeam(app);
  } finally { app.db.close(); }
  expect(realBoot(app.home, "old")).toContain("真实启动与研究模块边界通过");
  const reopened = await testApp(app.home);
  try { await setModule(reopened, "studies", true); } finally { reopened.db.close(); }
  expect(realBoot(app.home, "reopened")).toContain("真实启动与研究模块边界通过");
}, 60_000);

it("研究关着时旧 YAML 仍按原来的工具限制解析", async () => {
  const app = await fixture();
  try {
    const raw = "id: summary\nname: 归并\nstages:\n  - id: summary\n    name: 归并\n    by: {run: {agent: assistant}}\n    tools: [read_ledger]\n";
    await saveFlow(app, raw, "owner");
    const item = await upsertItem(app, undefined, { title: "核对计划", kind: "watch", spaceId: "personal" }, "user");
    await startFlow(app, item.id, "summary", actor);
    const stage = await getStage(app, item.id, "summary");
    expect(stage.state).toBe("doing");
    const queued = await getRun(app, stage.control.runId!);
    expect(queued.status).toBe("queued");
    syncModules({ modules: { disabled: ["studies"] } });
    expect(parseFlow(raw, false).stages[0].tools).toEqual(["read_ledger"]);
    expect(() => parseFlow(raw.replace("read_ledger", "read_source"), false)).toThrow("阶段 tools 只允许 study");
    expect(() => parseFlow(raw.replace("read_ledger", "study_push"), false)).toThrow("study_push 只能由宿主");
    expect(() => parseFlow(raw.replace("{run: {agent: assistant}}", "wait"), false)).toThrow("附加工具只适用于");
  } finally { app.db.close(); }
});
