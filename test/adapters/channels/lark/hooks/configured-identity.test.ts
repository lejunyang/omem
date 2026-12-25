import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { extensions, registeredExtensions } from "../../../../../src/kernel/modules/extension-points.ts";
import { setDisabledModules } from "../../../../../src/kernel/modules/switch.ts";
import { channelDirectId, configuredChannelIdentityOf } from "../../../../../src/kernel/identity/channel-ids/channel-points.ts";
import { larkOpenIdOf } from "../../../../../src/adapters/channels/lark/identity/open-id.ts";
import "../../../../../src/adapters/channels/lark/hooks/identity.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

let app: App;
beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).ownerOpenId = "ou_boss";
  testLarkConfig(app).appId = "cli_main";
});
afterEach(() => {
  setDisabledModules([]);
  app.db.close();
});
const section = () => app.config as unknown as Record<string, unknown>;

it("飞书登记了配置身份处理者；模块关着时启用模块的扩展里没有它，按渠道仍经 registeredExtensions 找到", () => {
  const entry = registeredExtensions("configuredChannelIdentity").filter((r) => r.module === "lark");
  expect(entry).toHaveLength(1);
  expect(entry[0].handler.channel).toBe("lark");
  expect(configuredChannelIdentityOf("lark")).toBe(entry[0].handler);
  expect(extensions("configuredChannelIdentity")).toContain(entry[0].handler);
  setDisabledModules(["lark"]);
  expect(extensions("configuredChannelIdentity")).not.toContain(entry[0].handler);
  expect(configuredChannelIdentityOf("lark")).toBe(entry[0].handler);
  expect(configuredChannelIdentityOf("lark")!.resolve(app, "ou_boss", "owner")).toEqual({ userId: "owner", appId: "cli_main", kind: "alias" });
  expect(configuredChannelIdentityOf("telegram")).toBeNull();
});

it("只认主应用 ownerOpenId 本身，返回调用方给的主人账号；别的 id、额外机器人的主体都不认", () => {
  const handler = configuredChannelIdentityOf("lark")!;
  expect(handler.resolve(app, "ou_boss", "someone")).toEqual({ userId: "someone", appId: "cli_main", kind: "alias" });
  for (const id of ["ou_other", " ou_boss", "OU_BOSS", "ou_bos", ""]) expect(handler.resolve(app, id, "owner")).toBeNull();
  testLarkConfig(app).bots = [{ id: "helper", appId: "cli_helper", agent: "assistant", enabled: true, ownerOpenId: "ou_boss_in_helper" }];
  expect(handler.resolve(app, "ou_boss_in_helper", "owner")).toBeNull();
});

it("原始配置段的字段逐个校验：缺、空、类型不对都当没配", () => {
  const handler = configuredChannelIdentityOf("lark")!;
  const lark = section().lark as Record<string, unknown>;
  lark.ownerOpenId = "";
  expect(handler.resolve(app, "", "owner")).toBeNull();
  lark.ownerOpenId = 42;
  expect(handler.resolve(app, "42", "owner")).toBeNull();
  lark.ownerOpenId = "ou_boss";
  lark.appId = 7;
  expect(handler.resolve(app, "ou_boss", "owner")).toEqual({ userId: "owner", appId: null, kind: "alias" });
  section().lark = null;
  expect(handler.resolve(app, "ou_boss", "owner")).toBeNull();
  section().lark = "ou_boss";
  expect(handler.resolve(app, "ou_boss", "owner")).toBeNull();
  delete section().lark;
  expect(handler.resolve(app, "ou_boss", "owner")).toBeNull();
});

it("主机器人认人用的 open_id：经扩展点和飞书内部的 larkOpenIdOf 相同，只取主应用或没写应用的别名，模块关着也一样", async () => {
  const wang = (await createUser(app, { name: "小王", id: "wang" })).id;
  const lin = (await createUser(app, { name: "小林", id: "lin" })).id;
  const zhou = (await createUser(app, { name: "小周", id: "zhou" })).id;
  await linkIdentity(app, wang, "lark", "ou_wang", { kind: "alias" });
  await linkIdentity(app, lin, "lark", "ou_lin_other_app", { kind: "alias", appId: "cli_other" });
  await linkIdentity(app, lin, "lark", "on_lin", { kind: "login" });
  await linkIdentity(app, zhou, "lark", "ou_zhou_main", { kind: "alias", appId: "cli_main" });
  const expected = { wang: "ou_wang", lin: undefined, zhou: "ou_zhou_main", nobody: undefined };
  for (const off of [false, true]) {
    setDisabledModules(off ? ["lark"] : []);
    for (const [user, id] of Object.entries(expected)) {
      expect(await channelDirectId(app, "lark", user)).toBe(id);
      expect(await larkOpenIdOf(app, user)).toBe(id);
    }
  }
  expect(await channelDirectId(app, "telegram", wang)).toBeUndefined();
});
