// 豆包不再读 Config.lark（docs/v2/restructure/channels-config.md 1.2 第 1、3 项，L1b-5）：可授权的应用和成员连接所在的应用
// 由飞书模块经扩展点给出（adapters/backends/doubao/app-points.ts）。开着时和改前逐项相同；关着时没有飞书应用，也不选飞书连接。
import { afterEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { createUser, OWNER } from "../../../../src/core/users.ts";
import { larkAppSecret, readLarkSecrets, saveLarkSecret } from "../../../../src/adapters/channels/lark/lark-setup.ts";
import { DOUBAO_SCOPES, doubaoApps, saveDoubaoToken, setDoubaoFetchForTests } from "../../../../src/adapters/backends/doubao/doubao.ts";
import { doubaoRunCredential, doubaoTokenSource } from "../../../../src/adapters/backends/doubao/doubao-auth.ts";
import { doubaoAppSource } from "../../../../src/adapters/backends/doubao/app-points.ts";
import { closeVault, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { setDisabledModules } from "../../../../src/kernel/modules/switch.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

const cloud = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "doubao-openapi" });
const apps: App[] = [];
afterEach(() => {
  setDisabledModules([]);
  vi.unstubAllEnvs();
  setDoubaoFetchForTests(null);
  for (const app of apps.splice(0)) { closeVault(app.home); app.db.close(); }
});
const setup = async () => { const app = await testApp(); apps.push(app); app.config.agents.doubao.project = ""; return app; };

/** 改前 doubao.ts 的 doubaoApps（直接读 config.lark），原样抄来做对照。 */
function before(home: string, config: Pick<App, "config">) {
  const out: { appId: string; secret: string; name?: string }[] = [];
  const bot = testLarkConfig(config).appId;
  const botSecret = larkAppSecret(home, bot, testLarkConfig(config).appSecretEnv);
  const secrets = readLarkSecrets(home);
  if (bot && botSecret) out.push({ appId: bot, secret: botSecret, name: secrets[bot]?.name });
  for (const [appId, v] of Object.entries(secrets)) if (appId !== bot && v.appSecret) out.push({ appId, secret: v.appSecret, name: v.name });
  return out;
}

it("飞书模块开着：可授权的应用和改前逐项相同，主机器人在前", async () => {
  const app = await setup();
  const same = async () => expect(await doubaoApps(app)).toEqual(before(app.home, app));
  await same();
  saveLarkSecret(app.home, { appId: "cli_extra", appSecret: "extra-secret", name: "项目 A 助手" });
  await same();
  testLarkConfig(app).appId = "cli_main";
  await same(); // 主机器人没有凭据：只列密钥文件里的
  saveLarkSecret(app.home, { appId: "cli_main", appSecret: "file-secret", name: "主机器人" });
  await same();
  testLarkConfig(app).appSecretEnv = "DEMO_LARK_APPKEY";
  vi.stubEnv("DEMO_LARK_APPKEY", "env-secret");
  await same();
  expect((await doubaoApps(app)).map(a => [a.appId, a.secret])).toEqual([["cli_main", "env-secret"], ["cli_extra", "extra-secret"]]);
  expect(doubaoAppSource()?.connectionApp(app)).toBe("cli_main");
  testLarkConfig(app).appId = undefined;
  expect(doubaoAppSource()?.connectionApp(app)).toBeNull();
});

it("飞书模块关着：没有可授权的应用，成员的飞书连接不给豆包用；本人单独授权的有效令牌照用", async () => {
  const app = await setup();
  testLarkConfig(app).appId = "demo";
  saveLarkSecret(app.home, { appId: "demo", appSecret: "file-secret" });
  const member = await createUser(app, { id: "member-a", name: "小王" });
  await storeConnection(app, { userId: member.id, provider: "lark", accountId: member.id, accountName: "小王", scopes: DOUBAO_SCOPES, accessToken: "member-token", expiresIn: 7200 });
  saveDoubaoToken(app.home, { appId: "demo", accessToken: "owner-token", expiresAt: new Date(Date.now() + 7200_000).toISOString(), savedAt: "" });
  expect(await doubaoApps(app)).toHaveLength(1);
  expect(await doubaoTokenSource(app, member.id, cloud)).toMatchObject({ kind: "connection", appId: "demo" });

  setDisabledModules(["lark"]);
  expect(doubaoAppSource()).toBeNull();
  expect(await doubaoApps(app)).toEqual([]);
  expect(await doubaoTokenSource(app, member.id, cloud)).toBeNull();
  expect(await doubaoRunCredential(app, member.id, cloud)).toBeNull();
  // 本人的令牌不经飞书配置：还没过期就照用，也不会落到成员身上。
  expect(await doubaoRunCredential(app, OWNER, cloud)).toMatchObject({ token: "owner-token", appId: "demo", userId: OWNER });
  // 过期了要用应用凭据续期：模块关着拿不到，也没有飞书连接可退，就没有令牌。
  saveDoubaoToken(app.home, { appId: "demo", accessToken: "old", expiresAt: new Date(0).toISOString(), refreshToken: "refresh", savedAt: "" });
  const fetched = vi.fn(async () => new Response("{}"));
  setDoubaoFetchForTests(fetched);
  expect(await doubaoRunCredential(app, OWNER, cloud)).toBeNull();
  expect(fetched).not.toHaveBeenCalled();
});
