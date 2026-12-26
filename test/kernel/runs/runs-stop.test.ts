import { describe, expect, it, vi } from "vitest";
import { createRun, getRun, registerHandler, startWorker, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { rested, testApp } from "../../helpers.ts";

describe("stopping the service", () => {
  it("leaves a run that fails while its sessions close as running, for the next start to queue again", async () => {
    const app = await testApp();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let fail!: (e: Error) => void;
      let started!: () => void;
      const running = new Promise<void>((ok) => (started = ok));
      registerHandler("ask", () => { started(); stopWorker(); return new Promise((_, no) => (fail = no)); });
      registerHandler("brief", async () => {});
      const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "提问", input: { answer: true } });
      const queued = await createRun(app, { userId: "owner", kind: "brief", spaceId: "personal", title: "简报" });
      await startWorker(app);
      await running;
      expect((await getRun(app, queued.id)).status).toBe("queued");
      fail(new Error("ACP connection closed"));
      await rested();
      expect(await getRun(app, r.id)).toMatchObject({ status: "running", error: null });
      // Nothing new starts meanwhile.
      const later = await createRun(app, { userId: "owner", kind: "brief", spaceId: "personal", title: "又一份", input: {} });
      await vi.advanceTimersByTimeAsync(2500);
      await rested();
      expect((await getRun(app, later.id)).status).toBe("queued");
    } finally {
      vi.useRealTimers();
      app.db.close();
    }
  });
});
