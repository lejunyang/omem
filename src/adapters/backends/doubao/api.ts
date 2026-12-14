// 豆包适配给别的模块用的入口（docs/v2/restructure.md 第 3 节：别的模块只引入它的 api.ts）。
// 现在只有飞书经豆包发私聊（adapters/channels/lark/messages/doubao-send.ts）用到：找带令牌的应用、
// 查应用的豆包权限、取令牌，以及发送结果的类型。飞书侧不直接引入 doubao.ts、doubao-cli.ts 等。
export { checkDoubaoApp, doubaoAccessToken, doubaoAppFor, doubaoApps, readDoubaoTokens, type DoubaoApp } from "./doubao.ts";
export type { DoubaoOutcome, DoubaoSent } from "./send-points.ts";
