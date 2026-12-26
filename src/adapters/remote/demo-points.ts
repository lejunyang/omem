// 演示时间线上群的名字从哪来（demos.ts 的“我在飞书「…」里发了”）。远程适配不引入渠道：
// 渠道模块登记一个处理者（飞书：adapters/channels/lark/hooks/doubao.ts，先查采集记下的群名，再查材料标题）。
// 没有处理者（渠道模块关着）时用群 id，和三样都查不到时一样。
import type { App } from "../../core/app.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";

export type DemoChatNames = {
  channel: string;
  name(app: App, chatId: string): string | Promise<string>;
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { demoChatNames: DemoChatNames }
}

/** 某个渠道里一个群的名字；没有开着的处理者时就是群 id。 */
export async function demoChatName(app: App, channel: string, chatId: string): Promise<string> {
  const names = extensions("demoChatNames").find((h) => h.channel === channel);
  return names ? await names.name(app, chatId) : chatId;
}
