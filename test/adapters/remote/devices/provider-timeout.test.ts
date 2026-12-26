import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { acquireDevice, listDeviceProviders } from "../../../../src/adapters/remote/devices/leases.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { forgetPlugin, loadPlugins, trustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { testApp, until, rested } from "../../../helpers.ts";

it("returns only a newly acquired device when an isolated provider reports success after timeout", async () => {
  const app = await testApp();
  const root = join(app.home, "plugins");
  const dir = join(root, "latepool");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: latepool\nname: 示例设备池\npermissions: { deviceProvider: true }\n");
  writeFileSync(join(dir, "server.mjs"), `
    const released = [];
    export default api => api.deviceProvider({
      id: "pool", label: "示例设备池",
      async list() { return released; },
      async acquire(ctx, { key }) {
        // The reservation went through before the provider noticed cancellation.
        await new Promise(done => ctx.signal.addEventListener("abort", done, { once: true }));
        return { key, held: key === "held", label: "示例手机", adb: "demo-usb" };
      },
      async release(ctx, { key }) {
        ctx.signal.throwIfAborted();
        released.push({ key, label: ctx.userId });
      },
    });
  `);
  try {
    await loadPlugins(app, [{ dir: root, source: "data" }]);
    await trustPlugin(app, "latepool", "isolated");
    const checked: string[] = [];
    for (const key of ["held", "existing", "new"]) {
      const deadline = new AbortController();
      const clock = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
      try {
        const opening = acquireDevice(app, "owner", "latepool:pool", { key }, returned => {
          checked.push(returned);
          return returned === "existing";
        });
        // The provider is at it by then.
        await until(() => clock.mock.calls.length);
        await rested();
        deadline.abort(new DOMException("Timed out", "TimeoutError"));
        await expect(opening).rejects.toMatchObject({ status: 504 });
      } finally { clock.mockRestore(); }
    }
    await expect.poll(() => checked.length, { timeout: 5_000 }).toBe(3);
    await expect.poll(async () => (await auditLog(app)).filter(e => e.action === "remote.device.release"), { timeout: 5_000 }).toMatchObject([
      { target: "latepool:pool", detail: { key: "new", ok: true } },
    ]);
    const providers = await listDeviceProviders(app, "owner");
    expect(providers.find(p => p.id === "latepool:pool")?.offers).toEqual([{ key: "new", label: "owner" }]);
  } finally {
    forgetPlugin("latepool");
    app.db.close();
  }
}, 60_000);
