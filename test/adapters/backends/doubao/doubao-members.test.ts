import { afterEach, expect, it } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { createUser } from "../../../../src/core/users.ts";
import { all } from "../../../../src/core/db.ts";
import { closeVault, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { DOUBAO_SCOPES } from "../../../../src/adapters/backends/doubao/doubao.ts";
import { askDoubaoMembers, doubaoMembers } from "../../../../src/adapters/backends/doubao/doubao-members.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) { closeVault(app.home); app.db.close(); } });

async function setup() {
  const app = await testApp(); apps.push(app);
  testLarkConfig(app).appId = "demo";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "doubao-openapi" })];
  await createUser(app, { id: "user-a", name: "用户 A" });
  await createUser(app, { id: "user-b", name: "用户 B" });
  await createUser(app, { id: "user-c", name: "用户 C" });
  const connect = (userId: string, scopes: string[]) => storeConnection(app, { userId, provider: "lark", accountId: userId, accountName: userId, scopes, accessToken: "token-" + userId, expiresIn: 7200 });
  await connect("user-a", DOUBAO_SCOPES);
  await connect("user-b", ["offline_access"]);
  return app;
}

it("lists who has authorized Doubao and asks the rest once a week, through the bot's notice", async () => {
  const app = await setup();
  expect((await doubaoMembers(app)).map(m => [m.userId, m.connected, m.authorized])).toEqual([["user-a", true, true], ["user-b", true, false], ["user-c", false, false]]);
  const at = Date.now();
  const first = await askDoubaoMembers(app, "owner", undefined, at);
  // user-c only ever talked to the bot: the link is omem's Feishu sign-in, so they are asked too.
  expect(first.asked).toEqual(["user-b", "user-c"]);
  expect(first.skipped.map(s => [s.userId, s.reason])).toEqual([["user-a", "已经授权"]]);
  const sent = await all<{ user_id: string; link: string; body: string }>(app.db, "select user_id, link, body from notifications where title = '豆包云端 AI：请授权一次' order by user_id");
  expect(sent.map(s => s.user_id)).toEqual(["user-b", "user-c"]);
  expect(sent[0].link).toContain("features=doubao");
  expect(sent[0].body).toContain("你不用自己探测");
  expect(await all(app.db, "select actor from audit_events where action = 'doubao.ask-members'")).toEqual([{ actor: "owner" }]);
  // Pressing the button again the same week asks nobody; a week later the one still missing is asked again.
  expect(await askDoubaoMembers(app, "owner", undefined, at + 3600_000)).toMatchObject({ asked: [], skipped: expect.arrayContaining([{ userId: "user-b", name: "用户 B", reason: "一周内问过" }]) });
  expect((await askDoubaoMembers(app, "owner", ["user-b"], at + 8 * 86400_000)).asked).toEqual(["user-b"]);
  expect((await askDoubaoMembers(app, "owner", ["user-a"], at + 16 * 86400_000)).asked).toEqual([]);
});
