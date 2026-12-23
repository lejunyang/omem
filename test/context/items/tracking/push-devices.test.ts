import { execFileSync } from "node:child_process";
import { createWriteStream, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, expect, it, vi } from "vitest";
import { syncTeamTarget } from "../../../../src/context/items/providers.ts";
import { pushRound } from "../../../../src/context/items/tracking/push/round.ts";
import { sendFromHere } from "../../../../src/context/items/tracking/push/here.ts";
import { pushSettings, pushView } from "../../../../src/context/items/tracking/push/view.ts";
import { saveTracking, trackingOf } from "../../../../src/context/items/tracking/settings.ts";
import { saveSource } from "../../../../src/context/items/tracking/sources.ts";
import type { App } from "../../../../src/core/app.ts";
import { all } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { cleanupFetched, mergeLibrary, snapshotStream, type Fetched } from "../../../../src/kernel/peers/pull.ts";
import { pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { installDemo, removeDemo, setStory, signIn, STORIES } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";

vi.mock("../../../../src/kernel/agent/backends/oneshot.ts", async original => ({ ...await original<typeof import("../../../../src/kernel/agent/backends/oneshot.ts")>(), askModel: async () => null }));
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const apps: App[] = [], undo: (() => void)[] = [];
function device(id: string, sent: string[]) {
  const app = testApp(); apps.push(app);
  app.config.timezone = "Asia/Shanghai"; app.config.node.id = id;
  undo.push(registerChannel(app, {
    id: "lark", provider: "lark", label: "飞书", maxLength: 18000, caps: {}, notice: false,
    send: async (to, text) => { if (to.kind === "group") sent.push(text); return { channel: "lark", chatId: to.chatId, messageId: `om_${id}_${sent.length}` }; },
    direct: userId => ({ channel: "lark", chatId: `ou_${userId}`, kind: "p2p" }), edit: async () => { sent.push("改了原消息"); },
  }));
  return app;
}
async function snapshot(app: App): Promise<Fetched> {
  const dir = mkdtempSync(join(tmpdir(), "omem-push-test-")), archive = join(dir, "snapshot.tar");
  await pipeline(await snapshotStream(app, { parts: ["files"] }), createWriteStream(archive));
  execFileSync("tar", ["-xf", "snapshot.tar"], { cwd: dir }); rmSync(archive);
  return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(join(dir, "files")) };
}
const at = (day: number, hour: number, minute = 4) => vi.setSystemTime(Date.UTC(2026, 11, day, hour - 8, minute));
const card = (app: App) => listAsks(app, { status: "pending" }).find(a => a.handler === "tracking-posts");
const answer = (app: App) => { const a = card(app)!; return answerAsk(app, a.id, { by: "owner", value: Object.fromEntries(a.ui!.fields!.map(f => [f.id, (f as { default?: unknown }).default])) }); };

afterEach(async () => {
  for (const u of undo.splice(0)) u();
  removeDemo(); vi.useRealTimers();
  await new Promise<void>(r => setImmediate(r));
  for (const app of apps.splice(0)) { app.db.close(); closeVault(app.home); }
});

it("设置和发过的都同步到另一台：只有打开它的那台接着拟、接着发；改由另一台发要点一下", async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); at(18, 9);
  const here: string[] = [], there: string[] = [], a = device("desk", here), b = device("laptop", there);
  await installDemo(a); createSpace(a, { id: "team", name: "项目 A", kind: "project" }); signIn(a, "owner");
  setStory(a, "S-1", { title: "导出", stages: [{ id: "fe" }] });
  await syncTeamTarget(a, saveSource(a, "team", "owner", { provider: STORIES, target: "shop", readBy: "owner", enabled: true }).id);
  saveTracking(a, "team", "owner", { report: { chatId: "oc_team" }, push: { status: { on: true, days: ["mon", "tue"] } } });
  at(21, 10); await pollObjects(a, new Date()); await pushRound(a);
  expect(card(a)).toBeDefined();

  const copy = await snapshot(a);
  try { mergeLibrary(b, copy); } finally { cleanupFetched(copy); }
  expect(trackingOf(b, "team").push.status.on).toBe(true);
  expect(all(b.db, "select state,node from team_posts")).toEqual([{ state: "waiting", node: "desk" }]);
  await pushRound(b); at(21, 19, 30); await pushRound(b);
  // 另一台不拟、不发，也不替它作废。
  expect(card(b)).toBeUndefined(); expect(there).toEqual([]);
  expect(all(b.db, "select state,node from team_posts")).toEqual([{ state: "waiting", node: "desk" }]);
  expect(pushSettings(b, "team", "owner").elsewhere).toEqual(["status"]); expect(pushView(b, "team", "owner").asks).toEqual([]);
  at(21, 11); await answer(a);
  expect(here).toHaveLength(1);

  // 另一台接过去：今天已经有一条的不再拟，明天由它发。
  sendFromHere(b, "team", trackingOf(b, "team").push); at(21, 12); await pushRound(b);
  expect(card(b)).toBeUndefined();
  expect(there).toEqual([]);
});
