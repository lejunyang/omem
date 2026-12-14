// 飞书给豆包适配和远程适配登记的两个处理者。
// 两个扩展点分别声明在 adapters/backends/doubao/send-points.ts 和 adapters/remote/demo-points.ts：
// 适配之间不直接引入，这里不引入它们，声明经整份程序（tsconfig 的 src/**）对 ExtensionPoints 生效。
import { extend } from "../../../../kernel/modules/extension-points.ts";
import { doubaoSelfTest } from "../messages/doubao-send.ts";
import { groupName } from "../messages/lark-watch.ts";

// `omem doubao send-test`：本人给自己发一条测试私聊。只有这一个方法，不提供发给别人。
extend("lark", "doubaoSenders", {
  channel: "lark",
  selfTest: (app) => doubaoSelfTest(app),
});

// 演示时间线上的群名：采集记下的群名，其次材料标题，都没有就是群 id。
extend("lark", "demoChatNames", {
  channel: "lark",
  name: (app, chatId) => groupName(app, chatId),
});
