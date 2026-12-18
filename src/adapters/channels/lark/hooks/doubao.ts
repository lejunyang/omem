// 飞书给豆包适配和远程适配登记的处理者。
// 扩展点声明在 adapters/backends/doubao/send-points.ts、app-points.ts 和 adapters/remote/demo-points.ts：
// 适配之间不直接引入，这里不引入它们，声明经整份程序（tsconfig 的 src/**）对 ExtensionPoints 生效。
import { larkConfig } from "../module/config.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import { doubaoSelfTest } from "../messages/doubao-send.ts";
import { groupName } from "../messages/lark-watch.ts";

// `omem doubao send-test`：本人给自己发一条测试私聊。只有这一个方法，不提供发给别人。
extend("lark", "doubaoSenders", {
  channel: "lark",
  selfTest: (app) => doubaoSelfTest(app),
});

// 豆包经哪些飞书应用授权：成员的飞书连接是在主机器人应用下授的，只在它下面给豆包用；
// 能发起授权的是 omem 有 App Secret 的应用，主机器人在前，其余按密钥文件的顺序。
extend("lark", "doubaoAppSources", {
  channel: "lark",
  connectionApp: (app) => larkConfig(app).appId ?? null,
  async apps(app) {
    const { readLarkSecrets, larkAppSecret } = await import("../lark-setup.ts");
    const out: { appId: string; secret: string; name?: string }[] = [];
    const bot = larkConfig(app).appId;
    const botSecret = larkAppSecret(app.home, bot, larkConfig(app).appSecretEnv);
    const secrets = readLarkSecrets(app.home);
    if (bot && botSecret) out.push({ appId: bot, secret: botSecret, name: secrets[bot]?.name });
    for (const [appId, v] of Object.entries(secrets)) if (appId !== bot && v.appSecret) out.push({ appId, secret: v.appSecret, name: v.name });
    return out;
  },
});

// 演示时间线上的群名：采集记下的群名，其次材料标题，都没有就是群 id。
extend("lark", "demoChatNames", {
  channel: "lark",
  name: (app, chatId) => groupName(app, chatId),
});
