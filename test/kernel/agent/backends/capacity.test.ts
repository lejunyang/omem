import * as quota from "../../../../src/kernel/agent/accounts/quota.ts";
import { describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import type { AgentProfile } from "../../../../src/core/config.ts";
import { acquire, backendUsedOf, disabledReason, excluded, excludedReason, hasRoom, holdForRun, limitOf, loadReport, releaseRun, sourceOf, usedOf } from "../../../../src/kernel/agent/backends/capacity.ts";

const fakeApp = (perModel: number, limits: { profile: string; model?: string; max: number }[] = []) =>
  ({ config: { agents: { capacity: { perModel, limits } } }, db: { prepare: () => ({ get: () => undefined }) } }) as unknown as App;
const p = (id: string, model?: string, source?: string): AgentProfile => ({ id, transport: "acp", command: id, args: [], env: {}, idleTimeoutMs: 1000, model, source });

describe("model capacity", () => {
  it("keeps a candidate when its load changes while the alternatives are ranked", async () => {
    const app = fakeApp(1);
    const options = [p("first", "m1"), p("second", "m2")];
    holdForRun(app, options[1], "busy");
    // The first reading puts m1 last. Reading it again for each rank used to drop it entirely.
    const load = vi.spyOn(quota, "loadAvoid").mockResolvedValueOnce("负载高").mockResolvedValue(null);
    try {
      const slot = await acquire(app, options, { runId: null, waitUntil: Date.now() });
      slot.release();
      expect(slot.index).toBe(0);
      expect(load.mock.calls.map(([, profile]) => profile.id)).toEqual(["first", "second"]);
    } finally {
      load.mockRestore();
      releaseRun("busy");
    }
  });

  it("waits for a slot on a full model and takes it when one is released", async () => {
    const app = fakeApp(1);
    const a = await acquire(app, [p("codex", "m1")], { runId: "r1" });
    let waited = "";
    let got = false;
    const second = acquire(app, [p("codex", "m1")], { runId: "r2", onWait: (t) => { waited = t; } }).then((s) => { got = true; return s; });
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toBe(false);
    expect(waited).toMatch(/codex · m1 1\/1/);
    a.release();
    (await second).release();
    expect(got).toBe(true);
    expect(usedOf(app, p("codex", "m1"))).toBe(0);
  });

  it("moves to the first alternative with room, and never to one set to 0", async () => {
    const app = fakeApp(1, [{ profile: "traex", model: "cheap", max: 0 }]);
    const hold = await acquire(app, [p("codex", "m1")], { runId: "r1" });
    const s = await acquire(app, [p("codex", "m1"), p("traex", "cheap"), p("traex", "good")], { runId: "r2" });
    expect(s.index).toBe(2);
    expect(await excluded(app, p("traex", "cheap"))).toBe(true);
    // Pinned to an excluded model only: it runs anyway.
    expect((await acquire(app, [p("traex", "cheap")], { runId: "r3" })).index).toBe(0);
    hold.release();
    s.release();
  });

  it("counts each login's slots apart: a member's own login neither fills nor waits for the owner's", async () => {
    const app = fakeApp(1, [{ profile: "traex", max: 1 }]);
    const owner = p("traex", "m1");
    const own = (userId: string) => ({ ...owner, ownAccount: { userId, backend: "traex", home: "/tmp/none", env: {}, hide: [], ro: [] } }) as AgentProfile;
    const a = await acquire(app, [owner], { runId: "r1" });
    // The owner's login is full; the member's own is another account at the provider.
    expect(await hasRoom(app, owner)).toBe(false);
    expect(await hasRoom(app, own("xiaowang"))).toBe(true);
    const b = await acquire(app, [own("xiaowang")], { runId: "r2" });
    expect([usedOf(app, owner), usedOf(app, own("xiaowang")), usedOf(app, own("xiaolin"))]).toEqual([1, 1, 0]);
    expect([backendUsedOf(app, owner), backendUsedOf(app, own("xiaowang"))]).toEqual([1, 1]);
    // The same member's second run waits on that login, with the same limit.
    let got = false;
    const c = acquire(app, [own("xiaowang")], { runId: "r3" }).then((x) => { got = true; return x; });
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toBe(false);
    // Everyone sees the machine's logins; a member's own shows to that member only.
    expect(loadReport(app)).toEqual([{ source: "traex", model: "m1", used: 1, waiting: 0 }]);
    expect(loadReport(app, "xiaowang")).toContainEqual({ source: "traex", model: "m1", used: 1, waiting: 1, own: true });
    expect(loadReport(app, "xiaolin")).toHaveLength(1);
    a.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toBe(false);
    b.release();
    (await c).release();
    expect(got).toBe(true);
  });

  it("leaves out a backend the owner turned off, its CLI fallback with it, until the time given", async () => {
    const now = Date.parse("2026-11-30T03:00:00Z");
    const app = { db: { prepare: () => ({ get: () => undefined }) }, config: { timezone: "Asia/Shanghai", agents: { capacity: { perModel: 3, limits: [] }, disabled: {
      codex: { until: "2026-12-01T00:00:00+08:00", note: "订阅快到期" },
      "key:old": { until: "2026-11-29T00:00:00Z" },
    } } } } as unknown as App;
    expect(disabledReason(app, p("codex", "gpt-6.2-sol"), now)).toMatch(/本人停用了 codex，12\/01 00:00 恢复（订阅快到期）/);
    expect(disabledReason(app, p("codex-cli"), now)).toMatch(/停用/);
    // An API key's codex is another account: not affected.
    expect(disabledReason(app, p("codex@openai", undefined, "key:openai"), now)).toBeNull();
    expect(disabledReason(app, p("codex@old", undefined, "key:old"), now)).toBeNull();
    expect(await excluded(app, p("codex"))).toBe(Date.now() < Date.parse("2026-12-01T00:00:00+08:00"));
    expect(await excludedReason(app, p("traex"))).toBeNull();
  });

  it("counts an ACP agent and its CLI fallback as one account, and caps a backend across its models", async () => {
    const app = fakeApp(2, [{ profile: "codex", max: 2 }, { profile: "codex", model: "m1", max: 1 }]);
    expect(sourceOf(p("codex-cli"))).toBe("codex");
    expect(limitOf(app, p("codex", "m1"))).toBe(1);
    expect(limitOf(app, p("codex", "m2"))).toBe(2);
    const a = await acquire(app, [p("codex", "m1")], { runId: "r1" });
    holdForRun(app, p("codex-cli", "m2", "codex"), "turn");
    let got = false;
    const third = acquire(app, [p("codex", "m2")], { runId: "r3" }).then((s) => { got = true; return s; });
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toBe(false); // backend total 2 reached (m1 + the CLI turn on m2)
    releaseRun("turn");
    (await third).release();
    a.release();
  });

  it("gives up waiting when the run is cancelled", async () => {
    const app = fakeApp(1);
    const a = await acquire(app, [p("codex", "m1")], { runId: "r1" });
    const ctrl = new AbortController();
    const w = acquire(app, [p("codex", "m1")], { runId: "r2", signal: ctrl.signal });
    ctrl.abort();
    await expect(w).rejects.toThrow("CANCELLED");
    a.release();
  });
});
