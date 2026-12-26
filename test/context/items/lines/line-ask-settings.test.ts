import { expect, it } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { addPerson, lineAskOn } from "../../../../src/context/items/members/people.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { testApp } from "../../../helpers.ts";

it("线的主人和所在空间的管理员可以关掉提问，管理员不能改线的其他设置", async () => {
  const app = await testApp();
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createSpace(app, { id: "other", name: "项目 B" });
  const headers: Record<string, { authorization: string }> = {};
  for (const [id, name] of [["lead", "小王"], ["peer", "小林"], ["manager", "小周"]]) {
    await createUser(app, { id, name });
    await addMember(app, "proj", id, id === "manager" ? "manager" : "contributor");
    headers[id] = { authorization: "Bearer " + await createApiToken(app, id) };
    await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at)
      values(?,'work.view','space','proj','allow','0','lead','0')`, id);
  }
  await addMember(app, "other", "peer", "manager");
  const line = await upsertItem(app, undefined, { userId: "lead", kind: "line", spaceId: "proj", title: "项目 A" }, "user");
  await addPerson(app, line.id, "peer", {}, "lead");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const url = `/api/lines/${line.id}/settings`;
    const put = (user: string, payload: object) => server.inject({ url, method: "PUT", headers: headers[user], payload });
    const detail = async () => (await server.inject({ url: `/api/work/${line.id}`, headers: headers.lead })).json();
    expect(await detail()).not.toHaveProperty("settings");
    app.config.work.teamLines.ask = "group";
    expect((await detail()).settings.ask).toBe(true);
    expect((await put("peer", { ask: false })).statusCode).toBe(403);
    expect((await put("manager", { ask: false, phase: "done" })).statusCode).toBe(400);
    expect((await server.inject({ method: "PUT", headers: headers.manager, url: `/api/work/${line.id}/phase`, payload: { phase: "done" } })).statusCode).toBe(403);
    expect(await lineAskOn(app, line.id)).toBe(true);
    expect((await put("manager", { ask: false })).json()).toEqual({ ask: false });
    expect((await detail()).settings.ask).toBe(false);
    app.config.work.teamLines.ask = "off";
    expect(await detail()).not.toHaveProperty("settings");
    expect((await put("lead", { ask: true })).json()).toEqual({ ask: true });
    expect(await lineAskOn(app, line.id)).toBe(true);
  } finally { await server.close(); app.db.close(); }
});
