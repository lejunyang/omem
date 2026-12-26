// Run the first service in its own process. The worker and the plugin registry live for a process.
import { boot } from "../../src/main.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { getAsk } from "../../src/kernel/asks/asks.ts";
import { createRun, stopWorker, waitForRun } from "../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../src/kernel/agent/session/sessions.ts";
import { saveAgentSpec } from "../../src/kernel/agent/prompt/specs.ts";
import { setModule } from "../../src/app/cli-modules.ts";
import { createSpace, updateSpace } from "../../src/core/spaces.ts";
import { findPlugin } from "../../src/kernel/modules/plugins/registry.ts";
import { briefArgs, listBriefs, submitBrief } from "../../src/loops/uidesign/briefs.ts";
import { listProtos, protoVersions, startProto, versionOptions } from "../../src/loops/uidesign/protos/index.ts";

const home = process.argv[2];
assert(home);
const { app, server } = await boot(home, { port: 0, host: "127.0.0.1", quiet: true, background: false });
try {
  const design = findPlugin("uidesign");
  assert(design?.enabled && design.source === "builtin");
  assert.equal(design.specs.length, 3);
  assert.equal(design.manifest.skills.length, 5);
  for (const skill of design.manifest.skills) assert(existsSync(join(app.libraryDir, "_skills", skill, "SKILL.md")), skill);
  assert.equal((await server.inject("/api/uidesign/briefs")).statusCode, 200);
  const spec = saveAgentSpec(app, { name: "uidesign-assistant", prompt: "先问清楚退款在哪一步。" }, "user");
  assert.equal(spec.plugin, "uidesign");

  const repo = mkdtempSync(join(home, "shop-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "示例商城");
  await createSpace(app, { id: "shop", kind: "repo", name: "示例商城", rootPath: repo });
  // Only the choice and submitted version matter here. The preview command starts no live dev server.
  await updateSpace(app, "shop", { settings: {
    setupCommand: "none", previewCommands: `原型: "${process.execPath}" --version`,
    uidesign: { repoProto: { command: "原型", paths: ["src/**"] } },
  } });
  const round = await createRun(app, { kind: "agent", spaceId: "shop", userId: "owner", title: "简报",
    input: { spec: spec.name, task: "比较两种确认方式" } });
  const done = await waitForRun(app, round.id);
  assert.equal(done.status, "done", done.error ?? "");
  const scenes = [{ name: "drawer", path: "/refund?a", option: "抽屉" }, { name: "modal", path: "/refund?b", option: "弹窗" }];
  const steps = [
    { write: "src/confirm.css", text: ".confirm { padding: 8px }\n" },
    { call: "uidesign_proto_snapshot", args: { note: "并排展示两种做法", scenes } },
  ];
  const result = await submitBrief({ app, runId: round.id, requester: "owner", designer: "owner", spaceId: "shop", protoRepo: "shop" },
    briefArgs.parse({ title: "撤回退款申请", askedBy: "小王", flow: "点撤回后确认", covered: "choice", decide: "用哪种确认方式",
      background: `退款详情页 PROTO_SCRIPT:${Buffer.from(JSON.stringify(steps)).toString("base64")}`,
      options: scenes.map(s => ({ label: s.option })), prototype_in: "shop" }));
  assert.match(result, /几种做法的原型已经发起/);
  const [proto] = await listProtos(app, "owner");
  const turn = await waitForRun(app, proto.runId!);
  assert.equal(turn.status, "done", turn.error ?? "");
  const [version] = await protoVersions(app, proto.id);
  assert(version, String(turn.output.answer));
  assert.deepEqual(versionOptions(version), ["抽屉", "弹窗"]);
  const [brief] = await listBriefs(app, "owner");
  assert.equal(proto.briefId, brief.id);
  assert.equal((await getAsk(app, brief.askId!)).status, "pending");

  // An unrelated prototype is still queued when the service shuts down.
  stopWorker();
  await startProto(app, { userId: "owner", repoSpace: "shop", title: "退款进度" });
  await setModule(app, "uidesign", false);
} finally {
  stopWorker();
  await releaseAll();
  await server.close();
  app.db.close();
}
// The child owns a complete service, including periodic timers. Simulate a process restart.
process.exit(0);
