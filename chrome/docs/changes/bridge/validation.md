# 验证记录

## 2026-11-29

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、70 个单测文件 461 项、构建通过。
- **判定与恢复定向单测**：`pnpm --filter omem-chrome exec vitest run src/shared/bridge-state.test.ts src/shared/bridge-hook.test.ts src/background/bridge-client.test.ts src/background/bridge-judgment.test.ts src/inject/hook-gate.test.ts src/inject/page-bridge.test.ts --maxWorkers=2`：6 文件 18 项通过。
- **新增浏览器集成**：`pnpm --filter omem-chrome run test:e2e -- bridge.e2e.test.ts bridge-real.e2e.test.ts`：2 文件 2 项通过。一个假服务场景覆盖通道、名单、执行、审批、恢复和共存；另一个起真实 omem 验证登记、待审批、批准与原请求复判，固定使用 fake ACP。
- **根目录类型**：`npm run typecheck` 通过。
- **宿主回归**：`npx vitest run test/browser-bridge.test.ts test/browser-bridge-gate.test.ts test/browser-bridge-http.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：实际存在的 8 文件 88 项通过。当前没有独立的 browser-bridge-http.test.ts，HTTP 验证在 browser-bridge.test.ts 中。未运行根目录全量测试。

## 场景与边界

- **纯函数**：在场三项、锁屏和后台页；管理页名单与默认端口、通配主机；定位优先级与歧义；密码 / OTP / 验证码 / 登录主机规则表；watch 范围；allow / deny / pending / 超时 / 断线 / 取消；队列、恢复；UTF-8 截断和遮盖；伪造页面材料剔除额外字段。
- **无头浏览器**：空名单、登记和拒绝名单外目标；正文分页、选择器、截图；受控输入框；元素和请求 expect、失败现场与候选；后台开关页；fetch / XHR 允许、fetch 拒绝和失联、等待后批准与超时；原生表单；同源写请求；无同源页的临时页；登录处理、暂停、继续、停下和取消；worker 重启及去重；Mock 与录制、判定三者同时开启。
- **尚待真机**：浏览器真实锁屏与侧边栏关闭时的在场变化、系统休眠后 alarm 恢复、真实站点的 React / Vue 版本差异、跨域 iframe 和文件选择。测试浏览器覆盖受控输入的原生 setter 语义，没有引入实际 React / Vue 网页依赖。
- **界面**：未实现侧边栏「操作」页；消息、类型和长连接辅助函数已可使用。本轮只给已有提问加 browser 字段。

浏览器首次缺少项目指定的 Chromium，使用项目的 `test:e2e:install-browser` 下载后验证，未装系统依赖。开发中的测试失败已修复：测试按钮误用了 document.write 名字、空页导航检查过早、扩展页面作为标签页时被拒绝、假 poll 未处理断开、Mock 测试的路径占位符写法。一次检查与 e2e 构建同时操作 dist 导致注入文件暂缺，改为串行构建后通过。
