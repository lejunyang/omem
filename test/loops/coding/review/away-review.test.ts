import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import { run, dbLater, dbTurn } from "../../../../src/core/db.ts";
import { saveConfig } from "../../../../src/core/config.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { __testHandlers, addRunEvent, getRun, runEvents, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { addPeer, invite, listPeers, savePeers } from "../../../../src/kernel/peers/peers.ts";
import { createBranchReview } from "../../../../src/loops/coding/code.ts";
import { reviewsOf } from "../../../../src/loops/coding/review/review.ts";
import { setReviewRetryDelayForTests } from "../../../../src/loops/coding/review/review-chain.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome } from "../../../helpers.ts";

const servers: { close(): Promise<unknown> }[] = [];
// The machine with the code first: its agent session holds a connection open on the other.
afterAll(async () => { for (const s of servers.reverse()) await s.close(); });
async function node(id: string, config: object) {
  const home = mkdtempSync(join(tmpdir(), `omem-away-${id}-`));
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  const b = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  b.app.config.node = { id };
  b.app.config.token = `owner-${id}`;
  servers.push(b.server);
  return { app: b.app, home };
}

it("reviews with two sessions at once, one here and one on another device that reads this checkout", async () => {
  const fake = (env: object) => ({ id: "fake", name: "fake", transport: "acp" as const, command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env, idleTimeoutMs: 60_000 });
  const device = await node("device", { agents: { profiles: [fake({ FAKE_MODE: "review" })] } });
  const { app, home } = await node("desk", {});
  await addPeer(app, (await invite(device.app, { userId: "owner", url: device.app.baseUrl! })).code);
  app.config.agents.profiles = [fake({ FAKE_MODE: "review", FAKE_PLAN: "reviewer,review-business" }) as never,
    { id: "device-fake", name: "Fake（device）", transport: "acp", command: "omem", args: [], env: { OMEM_HOME: home }, idleTimeoutMs: 60_000, peer: { id: "device", agent: "fake" } } as never];
  app.config.agents.default = "fake";
  app.config.review = { checks: {}, rereviewAllEvery: 2, rotation: [{ profile: "device-fake" }], crossFamily: "off", sessions: "two" };
  await saveConfig(app.config, home);

  const dir = mkdtempSync(join(tmpdir(), "omem-away-repo-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
  git("add", "-A"); git("commit", "-q", "-m", "init");
  git("checkout", "-q", "-b", "feature/refund");
  writeFileSync(join(dir, "refund.ts"), "export const refund = 1;\n");
  git("commit", "-qam", "按行退款");
  git("checkout", "-q", "main");
  await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });

  const review = async () => {
    // Taken here, not by the worker.
    const r = await dbTurn(async () => {
      const r = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/refund", task: "只退未发货的行", fetch: false, othersWork: true }, undefined, "owner");
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      return r;
    });
    await __testHandlers.get("code")!({ app, run: await getRun(app, r.id), signal: new AbortController().signal,
      event: (type, data) => dbLater(() => addRunEvent(app, r.id, type, data)), output: (data) => setRunOutput(app, r.id, data) });
    return r;
  };
  const by = async (id: string) => Object.fromEntries((await reviewsOf(app, [id])).map((x) => [x.check_name, x.profile_id]));
  const r = await review();
  expect(await by(r.id)).toEqual({ reviewer: "fake", "review-business": "device-fake" });
  const said = async (check: string) => (await runEvents(app, r.id)).filter((e) => e.type.startsWith("text") && (e.data as { check?: string }).check === check).map((e) => String((e.data as { text?: string }).text)).join("");
  const away = JSON.parse((await said("review-business")).split("\n").find((l) => l.startsWith("{"))!) as { tools: string[]; away: { file: string; diff: string; write: string } };
  // The branch as it is checked out here, the change, and nothing it could write.
  expect(away.away.file).toContain("export const refund = 1;");
  expect(away.away.diff).toContain("-export const refund = 0;");
  expect(away.away.write).toContain("只能读");
  expect(await said("reviewer")).not.toContain("code_workspace");

  // The device is off (nothing answers at its address; closing the server itself would wait for the connections
  // this process still holds to it): its session's check is done by an AI here.
  setReviewRetryDelayForTests(10);
  savePeers(app, listPeers(app).map((p) => ({ ...p, url: "http://127.0.0.1:9", urls: [] })));
  const alone = await review();
  expect(await by(alone.id)).toEqual({ reviewer: "fake", "review-business": "fake" });
}, 240_000);
