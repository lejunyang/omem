import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { bringText } from "../../../../src/context/sources/import.ts";
import { recover } from "../../../../src/context/sources/filter/redo.ts";
import { sourceText } from "../../../../src/context/sources/store.ts";
import { materialFilters } from "../../../../src/kernel/identity/capture/filters.ts";
import { MaterialHeld } from "../../../../src/kernel/identity/capture/screen.ts";
import * as sandbox from "../../../../src/kernel/modules/plugins/services/sandbox.ts";
import { forgetPlugin, loadPlugins, trustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { testApp } from "../../../helpers.ts";

/** 示例插件 examples/plugins/guardkit，隔离运行。 */
let app: App;
let server: Awaited<ReturnType<typeof startServer>>;
const KEY = "guardkit:payroll", by = { userId: "owner" };
const ask = async (method: "GET" | "PUT" | "POST", url: string, payload?: unknown) => { const r = await server.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as object }) }); expect(r.statusCode, r.body).toBe(200); return r.json(); };

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  cpSync("examples/plugins/guardkit", join(app.home, "plugins", "guardkit"), { recursive: true });
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  expect(await trustPlugin(app, "guardkit")).toMatchObject({ runMode: "isolated", permissions: { material: { can: ["不采集", "改给谁看", "打码", "贴标签"] } } });
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});
afterEach(async () => { vi.restoreAllMocks(); forgetPlugin("guardkit"); await server.close(); app.db.close(); });

it("信任了还不看任何东西；打开以后才经过它，设置页和自己的账号页都看得到", async () => {
  expect(await sourceText(app, (await bringText(app, "team", { text: "月薪 3.5 万" }, by)).id)).toBe("月薪 3.5 万");
  expect((await ask("GET", "/api/materials/filters")).filters).toMatchObject([{ key: KEY, plugin: "薪酬信息处理", running: true, setting: { on: "off", onError: "hold", before: false }, says: { kinds: expect.arrayContaining(["聊天"]), can: expect.arrayContaining(["打码"]) } }]);
  await ask("PUT", `/api/materials/filters/${encodeURIComponent(KEY)}`, { on: "all" });
  expect(await sourceText(app, (await bringText(app, "team", { text: "月薪 3.5 万，请查收" }, by)).id)).toBe("月薪 ［已隐去：薪资］，请查收");
  await expect(bringText(app, "team", { text: "请勿留存" }, by)).rejects.toThrow("写着请勿留存");
  expect((await ask("GET", "/api/my/material-filters")).filters).toMatchObject([{ key: KEY, on: true, owner: { spaces: null, force: false }, mine: null }]);
  expect((await ask("GET", "/api/my/material-checks")).rows.flatMap((r: { checks: { says: string }[] }) => r.checks.map((c) => c.says)).sort()).toEqual(["不采集", "打码"]);
  const [f] = (await ask("GET", "/api/materials/filters")).filters;
  expect(f).toMatchObject({ count: 2, averageMs: expect.any(Number) });
});

it("进程死了自动重启一次，内容照样处理；重启不起来就停住，回来以后补上", async () => {
  await ask("PUT", `/api/materials/filters/${encodeURIComponent(KEY)}`, { on: "all" });
  const kill = async () => { await materialFilters.get(KEY)!.check(app, { moment: "collect", kind: "note", from: "text", team: false, title: "", items: [{ id: "x", text: "__退出__" }] }, AbortSignal.timeout(5000)).catch(() => {}); };
  const file = join(app.home, "plugins", "guardkit", "server.mjs"), code = readFileSync(file, "utf8");
  // 换成一碰到这句话就退出的同一份代码。
  forgetPlugin("guardkit");
  writeFileSync(file, code.replace("return batch.items.map((item) => {", "return batch.items.map((item) => {\n        if (item.text === \"__退出__\") process.exit(1);"));
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  await trustPlugin(app, "guardkit");
  await kill();
  const started = vi.spyOn(sandbox, "startSandbox");
  expect(await sourceText(app, (await bringText(app, "team", { text: "月薪 3 万" }, by)).id)).toBe("月薪 ［已隐去：薪资］");
  started.mockRestore();
  await kill();
  // 一分钟里只重启一次：马上又死，这一份就停住。
  await expect(bringText(app, "team", { text: "月薪 4 万", uri: "note/late" }, by)).rejects.toBeInstanceOf(MaterialHeld);
  expect(await all(app.db, "select 1 from sources where uri = 'note/late'")).toEqual([]);
  expect((await ask("GET", "/api/materials/filters")).filters[0].hold).toMatchObject({ waits: true, error: expect.stringContaining("退出") });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);
  await recover(app);
  expect((await bringText(app, "team", { text: "月薪 4 万", uri: "note/late" }, by)).status).toBe("created");
  expect((await ask("GET", "/api/materials/filters")).filters[0].hold).toBeUndefined();
}, 120_000);

it("五秒没有结果也算没响应", async () => {
  await ask("PUT", `/api/materials/filters/${encodeURIComponent(KEY)}`, { on: "all" });
  vi.spyOn(materialFilters.get(KEY)!, "check").mockImplementation((_app, _batch, signal) => new Promise((_, fail) => signal.addEventListener("abort", () => fail(signal.reason))));
  await expect(bringText(app, "team", { text: "一句话" }, by)).rejects.toThrow("没有响应");
}, 30_000);

it("卸载以后没人再等它", async () => {
  await ask("PUT", `/api/materials/filters/${encodeURIComponent(KEY)}`, { on: "all" });
  writeFileSync(join(app.home, "plugins", "guardkit", ".omem-install.json"), JSON.stringify({ source: "本机目录", version: "1" }));
  expect((await server.inject({ method: "DELETE", url: "/api/plugins/guardkit" })).statusCode).toBe(200);
  expect(app.config.materials.filters).toEqual({});
  expect((await bringText(app, "team", { text: "月薪 3 万" }, by)).status).toBe("created");
});
