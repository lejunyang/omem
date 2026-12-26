import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { all } from "../../../../src/core/db.ts";
import { boot } from "../../../../src/main.ts";
import { excluded, outOfQuotaList } from "../../../../src/kernel/agent/backends/capacity.ts";
import { isTraeModelRestriction, modelRestriction, modelRestrictionNotices, noteModelRestriction, traeRestrictionEnd } from "../../../../src/kernel/agent/backends/model-restriction.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { readyHome, testApp } from "../../../helpers.ts";

const fake = (id: string, model: string, env: Record<string, string> = {}) => ({
  id, name: id, transport: "acp" as const, model, command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], idleTimeoutMs: 60000, env: { FAKE_MODE: "thread", ...env },
});
const affected = { ...fake("primary", "m1", { FAKE_MODEL_RESTRICTION: "yes" }), source: "traex" };
const spare = fake("spare", "m2");
const notices = (app: Awaited<ReturnType<typeof testApp>>) => all<{ title: string; body: string; user_id: string }>(app.db, "select title,body,user_id from notifications where title like '%（983）'");

describe("TraeX model restriction", () => {
  it("matches only restriction 983, keeps the hold model/account-specific, and expires at the next Beijing day's 08:00", async () => {
    const app = await testApp();
    const at = Date.parse("2026-12-17T14:31:00Z");
    expect(traeRestrictionEnd(at)).toBe("2026-12-18T00:00:00.000Z");
    expect(traeRestrictionEnd(Date.parse("2026-12-17T16:00:00Z"))).toBe("2026-12-19T00:00:00.000Z");
    expect(isTraeModelRestriction(new Error("This request was blocked. (983)"))).toBe(false);
    expect(isTraeModelRestriction(new Error("Internal error: access to this model has been temporarily restricted; try again after 8:00 AM Beijing Time the following day (9830)"))).toBe(false);
    await noteModelRestriction(app, affected, true, at);
    const alias = { ...affected, id: "alias", model: "M1" };
    expect((await modelRestriction(app, alias, at))?.canRetry).toBe(true);
    expect(await modelRestriction(app, affected, Date.parse("2026-12-18T00:00:00Z"))).toBeNull();
    expect(await modelRestriction(app, { ...affected, model: "m2" }, at)).toBeNull();
    const own = { ...affected, ownAccount: { userId: "member" } };
    expect(await modelRestriction(app, own, at)).toBeNull();
    expect(await outOfQuotaList(app)).toEqual([]);
  });

  it("deduplicates private notices across run collectors without changing restricted model state", async () => {
    const app = await testApp();
    const error = await noteModelRestriction(app, affected, true);
    for (let i = 0; i < 3; i++) {
      const notice = modelRestrictionNotices(app, "owner");
      notice.note(error);
      await notice.finish(spare);
    }
    expect(await notices(app)).toMatchObject([{ user_id: "owner", body: expect.stringMatching(/北京时间.*已改用.*spare/s) }]);
    expect(await excluded(app, affected)).toBe(true);
  });

  it("falls back from the actual ACP error during a background role without retrying the restricted model", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    const same = fake("same", "m1");
    app.config.agents.profiles.push(affected, same, spare);
    app.config.agents.default = affected.id;
    app.config.agents.fallback = [{ profile: same.id }, { profile: spare.id }];
    const start = () => runRole(app, { role: "summarizer", userId: "owner", spaceId: "personal", runId: null, task: "总结合成测试材料" });
    expect((await start()).profileId).toBe(spare.id);
    expect((await start()).profileId).not.toBe(affected.id);
    expect(await notices(app)).toMatchObject([{ user_id: "owner", body: expect.stringMatching(/北京时间.*已改用.*spare/s) }]);
    expect(await excluded(app, affected)).toBe(true);
  }, 60_000);

  it("does not override a pinned background run when its policy forbids fallback", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles.push(affected, spare);
    app.config.agents.default = affected.id;
    app.config.agents.fallback = [{ profile: spare.id }];
    app.config.agents.routing.pinnedFallback = "never";
    const start = () => runRole(app, { role: "summarizer", userId: "owner", execution: { profile: affected.id, source: "user", reason: "测试明确指定" }, spaceId: "personal", runId: null, task: "合成材料" });
    await expect(start()).rejects.toThrow("暂时受限");
    expect(await notices(app)).toMatchObject([{ user_id: "owner", body: expect.stringContaining("没有完成自动切换") }]);
  }, 60_000);

  it.each(["yes", "after-tool"])("honors side-effect safety and notifies privately on a real conversation path (%s)", async (signal) => {
    const home = mkdtempSync(join(tmpdir(), "omem-restriction-"));
    const originalLog = join(home, "original.log"), alternateLog = join(home, "alternate.log");
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: affected.id, fallback: [{ profile: spare.id }], profiles: [
      { ...affected, env: { ...affected.env, FAKE_MODEL_RESTRICTION: signal, FAKE_PROMPT_LOG: originalLog } },
      { ...spare, env: { ...spare.env, FAKE_PROMPT_LOG: alternateLog } },
    ] } }));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      const turn = async (chatId: string) => {
        const { runId } = await receive(app, { userId: "owner", channel: "web", chatId, text: "用虚构材料测试", mergeMs: 0 });
        return waitForRun(app, runId!);
      };
      const first = await turn("first");
      if (signal === "yes") {
        expect(first.error).toBeNull();
        expect(first.ai?.profile).toBe(spare.id);
        expect((await turn("second")).ai?.profile).toBe(spare.id);
        expect(await notices(app)).toMatchObject([{ user_id: "owner", body: expect.stringMatching(/已改用.*spare/) }]);
        expect(readFileSync(originalLog, "utf8").trim().split("\n")).toHaveLength(1);
      } else {
        expect(first.error).toMatch(/暂时受限/);
        expect(existsSync(alternateLog)).toBe(false);
        expect(await notices(app)).toMatchObject([{ user_id: "owner", body: expect.stringContaining("本次没有完成自动切换") }]);
      }
      expect(await excluded(app, affected)).toBe(true);
      expect(await outOfQuotaList(app)).toEqual([]);
    } finally {
      await releaseAll();
      await server.close();
    }
  }, 60_000);
});
