# 原型工作区（示例模板）

团队放独立页面原型的仓库。omem 的原型处理者在 `protos/<原型 id>/` 下建一个页面，数据写死在页面里，每个状态用地址参数 `state` 切换。

这是 omem 仓库自带的示例，团队照它建自己的：换成自己的组件库和页面模式的样板，删掉用不上的。

## 结构

| 位置 | 内容 |
| --- | --- |
| `protos/_example/` | 样板页面：一个列表页，`?state=` 切空、加载、出错、超长四个状态 |
| `src/use-state.js` | 读地址里的 `state` 参数 |
| `vite.config.js` | 多页面：`protos/*/index.html` 各是一个入口；基础路径取 `OMEM_PREVIEW_BASE` |
| `index.html` | 首页，列出所有原型 |

## 起开发服务

```sh
pnpm install
pnpm dev
```

在 omem 里把它登记成仓库空间，预览命令写 `原型: pnpm dev`；业务空间的设置里加 `uidesign.playground`：

```json
{ "uidesign": { "playground": { "space": "proto-ws", "command": "原型", "stateParam": "state", "quickCheck": "pnpm build" } } }
```

## 约定

- 一个原型一个目录，只改自己的目录。
- 数据写死，写成看得出是示例的（示例商城、订单 1001）。
- 每个状态一个地址参数值；没带参数时显示最常见的那个状态。
