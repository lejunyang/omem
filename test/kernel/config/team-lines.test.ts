import { expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { inQuietHours } from "../../../src/kernel/asks/notify.ts";
import { testApp } from "../../helpers.ts";

it("只有实例主人能启用团队线提问，助手设置的编辑者可以调整天数和上限", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await createUser(app, { id: "admin", name: "小王", role: "admin" });
    const headers = { authorization: "Bearer " + await createApiToken(app, "admin") };
    const url = "/api/settings";
    const put = (teamLines: object, asOwner = false) => server.inject({
      method: "PUT", url, payload: { work: { teamLines } }, headers: asOwner ? {} : headers,
    });
    const view = async () => (await server.inject({ url: url + "?section=assistant", headers })).json().config.work.teamLines;
    expect(await view()).toEqual({ ask: "off", stallDays: 5, repeatDays: 2, perPersonDay: 3 });
    expect((await put({ ask: "group", repeatDays: 9 })).statusCode).toBe(403);
    expect(app.config.work.teamLines.repeatDays).toBe(2);
    expect((await put({ ask: "group" }, true)).statusCode).toBe(200);
    expect((await put({ ask: "group-and-private" })).statusCode).toBe(403);
    expect((await put({ stallDays: 4, repeatDays: 3, perPersonDay: 1 })).statusCode).toBe(200);
    expect(await view()).toEqual({ ask: "group", stallDays: 4, repeatDays: 3, perPersonDay: 1 });
    expect((await put({ ask: "group-and-private" }, true)).statusCode).toBe(200);
    expect((await put({ ask: "off" })).statusCode).toBe(403);
    for (const payload of [{ work: {} }, { work: { teamLines: {} } }, { workLines: { watchDays: 8 } }]) {
      expect((await server.inject({ url, method: "PUT", headers, payload })).statusCode).toBe(200);
    }
    expect(app.config.work.teamLines).toEqual({ ask: "group-and-private", stallDays: 4, repeatDays: 3, perPersonDay: 1 });
    expect(loadConfig(app.home).work.teamLines).toEqual(app.config.work.teamLines);
    expect((await put({ ask: "private" }, true)).statusCode).toBe(400);
  } finally { await server.close(); app.db.close(); }
});

it("成员能单独设置和清除团队线提问的免打扰时间，其他提醒仍按实例设置", async () => {
  const app = await testApp();
  app.config.timezone = "UTC";
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await createUser(app, { id: "xl", name: "小林" });
    const headers = { authorization: "Bearer " + await createApiToken(app, "xl") };
    const url = "/api/me/assist";
    const put = (payload: object) => server.inject({ url, method: "PUT", headers, payload });
    const at = new Date("2026-12-20T12:00:00Z");
    expect(await inQuietHours(app, at, "xl")).toBe(false);
    expect((await put({ quietStart: 12, quietEnd: 14 })).statusCode).toBe(200);
    expect((await put({ push: false })).json().self).toEqual({ quietStart: 12, quietEnd: 14, push: false });
    expect(await inQuietHours(app, at, "xl")).toBe(true);
    expect(await inQuietHours(app, at)).toBe(false);
    expect((await put({ quietStart: null, quietEnd: null })).json().self).toEqual({ push: false });
    expect(await inQuietHours(app, at, "xl")).toBe(false);
  } finally { await server.close(); app.db.close(); }
});
