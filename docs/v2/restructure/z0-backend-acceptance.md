# Z0 后端验收：三套预设的隔离启动

这是一轮**后端链路回归**，不替代 U0 网页验收或真实模型验收。三套预设使用同一虚构发布问题、相同的三份证据。脚本通过正式 CLI 预览、按版本应用预设；随后用正式 `serve` 在独立临时库和回环随机端口启动服务，开启后台启动入口。HTTP 核对当前生效的模块、种类、业务定时与重启回执，导入材料和记忆、读到冷启动索引的 Wiki，再发出问题。假 ACP 经过真实 MCP 分别调用 `read_source`、`read_page`、`recall`，并用返回的三项内容做答。脚本校验运行记录中的成功工具事件、回答中的三条引用，以及未启用环节没有出现相应运行。

```sh
node scripts/restructure/context-acceptance.ts
node scripts/restructure/context-acceptance.ts --preset personal-notes
pnpm exec vitest run test/scenarios/context-presets.test.ts
```

- 每套由新建临时根目录启动，结束后删除，不接受现有库目录。不会复用主服务端口、登录 HOME、连接或凭据。三套均在夹具里显式关闭飞书等外部接入；团队研发、值班保留“需另配飞书”的预览提示。默认 ACP 是离线脚本，不消耗模型额度。
- 每行 `Z0` JSON 是该预设的后端回执。`mode: "fake-acp"`、`modelQualityVerified: false`、`browserVerified: false` 不表示模型效果或网页布局已验收。脚本未构建网页，也不验证 U0 的导航、隐藏项或页面跳转。
- 若另有授权，可明确用 `--allow-real-model --agent /absolute/acp-wrapper` 执行。程序必须自行完成授权和 ACP stdio 对接，不得把密钥放在命令参数或预设中。它会收到合成资料与测试工具，并可能花费额度。此模式记录为 `caller-authorized-acp`；脚本仍只验证工具与引用，不替操作者认定模型身份、质量或真实渠道验收。默认测试不运行此模式。
- 真实 ACP 模式下，运行没有完成时脚本会打印运行的失败原因和服务日志，最长等 10 分钟。2026-12-19 在一台 Windows 开发机上用本机的 Codex ACP 适配器和 Claude ACP 适配器各试了一次，都失败在登录：前者报当前账号不能用配置的模型，后者报需要登录。这两个适配器直接当 `--agent` 用不了，需要一个自己恢复登录环境的包装程序。
