# omem 的 Figma 插件

让助手经设计同学自己的 Figma 窗口做三件 REST 做不了的事：读当前选中的图层、在画布上按图层描述画图、把检查问题标到稿子上。设计同学在 Figma 里从菜单启动插件，开着的时候才接任务；插件轮询 omem 取任务、交回结果，omem 不主动连它。设计见 `docs/v2/loops/ui-design.md` 9.3。

## 1. 构建

omem 的地址每个部署不同，是构建参数，仓库里不写：

```bash
OMEM_URL=https://omem.example.com pnpm --filter omem-figma-plugin run build
```

| 变量 | 作用 |
| --- | --- |
| `OMEM_URL` | 必填。只接受 https；本机调试可以写 `http://localhost:<端口>`（进 `devAllowedDomains`） |
| `OMEM_DEV_URL` | 可选，另加一个本机地址给开发时用（`http://localhost:4327`） |
| `OMEM_FIGMA_PLUGIN_ID` | 发布到组织时 Figma 给的插件 id；不给时是占位的 `omem-figma-plugin-dev`，只能本地导入 |

产物在 `dist/`：`manifest.json`、`code.js`（主线程，在 Figma 的沙箱里跑，只能碰图层）、`ui.html`（界面，脚本和样式内联，在 iframe 里跑，只能发请求）。`networkAccess.allowedDomains` 只有这一个 omem 地址，别的域名的请求会被 Figma 拦掉。

构建用仓库根已有的 vite，不加依赖。测试：`pnpm --filter omem-figma-plugin run test`（跑仓库里的 `test/loops/uidesign/figma-plugin-*.test.ts`）。

## 2. 在 Figma 里用起来

| 方式 | 谁能用 | 怎么做 |
| --- | --- | --- |
| 本地导入（开发） | 只有导入的人 | Figma 桌面端 → 菜单 Plugins → Development → Import plugin from manifest…，选 `dist/manifest.json`。只有桌面端能导 |
| 发布到组织内（我们用这种） | 组织里的人（组织版、企业版） | 桌面端 Plugins → Manage plugins → 找到它 → Publish，发布对象选组织。不经 Figma 审核。第一次发布时 Figma 给一个 id，用 `OMEM_FIGMA_PLUGIN_ID` 重新构建再发 |
| 公开发布到社区 | 所有人 | 要过 Figma 审核，我们不用 |

manifest 里开了 `enablePrivatePluginApi`，组织内发布的插件才拿得到文件 key（`figma.fileKey`）；本地导入时拿不到也能用，只是快照的地址认不出是哪个文件。

## 3. 配对

1. 在 omem 的账号页“已连接的应用”下面的“Figma 插件”里点“生成配对码”（十分钟内有效，只能用一次）。
2. 在 Figma 里启动插件，把配对码粘进去，点“配对”。插件拿到自己的令牌，存在 Figma 的 `clientStorage` 里，下次启动直接连。
3. 账号页能看到已配对的插件、最近一次连上的时间和开着的文件，不用的点“作废”，令牌当场失效。插件里的“断开”只清掉这台电脑上的令牌。

令牌只代表配对的那个人：助手只把这个人自己对话里的任务交给他的插件，成员和本人各配各的，不能共享。

## 4. 插件做什么

| 任务 | 做什么 |
| --- | --- |
| 读选中 | 选中的图层导出成和 REST 同形的 JSON（`exportAsync({ format: "JSON_REST_V1" })`），加绑定变量的名字，可选导出 PNG |
| 画 | 按图层描述（`src/loops/uidesign/canvas-layers.ts`）建节点：frame、文字、矩形、椭圆、按 key 放组件实例、SVG；颜色和数值写死或按 key 绑变量。默认画在“AI 草稿”页，一次是一步撤销；画不成的节点记原因、其余照画 |
| 改已有图层 | 先在插件里列出会动哪些图层（名字、所在页面、改什么），点“执行”才改；点“不执行”或超时就什么都不改 |
| 标注 | 优先用 Figma 的标注（annotations），节点不支持时画成带编号的小标签，放在“omem 标注”分组里；“清掉 omem 的标注”一键清 |

不执行下发的脚本，不建变量、不改变量的值。

## 5. 没在真实 Figma 里跑过的

这些都是按官方文档写、只对着假的 `figma` 对象测过的，第一次在真实 Figma 里用时留意：

- `exportAsync({ format: "JSON_REST_V1" })` 返回的对象形状（按文档示例读 `document`，也兼容直接是节点）。
- `node.annotations` 只写 `labelMarkdown` 的写法、哪些节点类型支持；写不进时退回标签。
- `figma.variables.setBoundVariableForPaint` 和 `setBoundVariable("itemSpacing" / "paddingTop" / "topLeftRadius" / "fontSize" / "width")` 这些字段名。
- 组件集按 `defaultVariant.createInstance()` 再 `setProperties(变体)`；组件属性名带 `#id` 后缀时按前缀对上。
- `documentAccess: "dynamic-page"` 下先 `page.loadAsync()` 再往别的页面画、`setCurrentPageAsync` 切过去。
- `themeColors: true` 时 Figma 在 `<html>` 上加 `figma-dark` 的类名。
- 界面 iframe 的来源是 `null`：omem 的通道接口回 `Access-Control-Allow-Origin: *`，请求不带 cookie。
