import type { FastifyInstance } from "fastify";
import type { App } from "../../../core/app.ts";

// 事项页的接口要读流程摘要和情境（组装层的 src/app/http/items.ts），本模块不能直接引入：
// 实现经 src/app/module-code.ts 加载时绑定。
export const bound: {
  registerItemRoutes?: (server: FastifyInstance, app: App) => void;
} = {};
