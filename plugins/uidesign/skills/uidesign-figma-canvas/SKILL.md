---
name: uidesign-figma-canvas
description: 经设计同学自己开着的 omem Figma 插件在画布上做事：读“我选中的这个”、按规范画草稿并自查三轮、把检查问题标到稿子上、按确认的原型生成图层，以及什么时候要等他在插件里确认
---

# 在 Figma 画布上做事

工具在 `figma-canvas` 分组（说明在 `omem_help("figma-canvas")`）。它们只经**对话者自己**配对、正开着的 omem 插件起作用：插件没开时工具立刻说“某某的 Figma 插件没开着”，把这句话转告他、请他在 Figma 里从菜单启动插件，不要反复重试，也不要改用别人的插件或 REST 去“绕过去”。

## 读“我选中的这个”

1. 先 `figma_canvas_status` 看他开着哪个文件、选中了什么；选中是空的就请他先选。
2. `figma_canvas_selection` 读成页面快照，拿到 `prb…` 句柄。要看样子时加 `render=true`。
3. 按要做的事接着用：`uidesign_check(probe=…)` 按规范查，或当 `baseline` 和页面对照，或 `uidesign_spec` 对着讲哪些地方不合规范。

## 画草稿，画完自查

1. 先 `uidesign_spec` 读规范：组件的 Figma key（`components`）、令牌和变量 key（`tokens` 里的 `figmaVars`）。能用组件就放实例（`type: "instance"`），颜色、间距、圆角、字号对得上令牌的写 `{var, value}` 绑变量，对不上的才写死。
2. `figma_canvas_draw(layers=…)`：默认画在“AI 草稿”页，不会碰别的页。一次画一屏或一个模块，不要把十几屏塞进一次。
3. 结果里有读回的快照句柄：`uidesign_check(probe=…)`。**有 error 就改了再画，最多三轮**；三轮后还有的，连同原因告诉设计同学，不要硬画第四轮。warn 和 design 级的列给他看，由他定。
4. 没画成的节点（组件 key 不存在、字体装不上、SVG 读不了）结果里会逐条列出：key 不对的去 `figma_components` 查正确的 key，或在规范里提议改（`uidesign_spec_propose`）；字体装不上的会退回 Inter，告诉他一声。
5. 画完给他新图层的链接，说清用了哪些组件、哪些值是写死的。

## 改已有图层

`figma_canvas_draw(changes=…)` 会先在插件里把要动的图层列给设计同学，他点“执行”才改，点“不执行”或五分钟没人点就是没有执行。

- 每一处写清 `why`（一句话），他是在插件里看着这些字决定的。
- 只改他让你改的；顺手的“优化”另画在草稿页，让他自己挑。
- 结果说“没有执行”时不要再发一遍同样的改动，问他哪里不对。

## 把问题标到稿子上

走查或检查过 Figma 稿（快照来自 `figma_canvas_selection` 或 `figma_node(save=true)`）之后，`figma_canvas_annotate(check=<检查 id>)` 把还开着的问题标上去；也可以自己给 `items`。标之前先 `clear=true` 清掉上一轮的，免得新旧混在一起。页面（网页）快照的问题节点不是 Figma 节点，标不上，工具会说跳过了几条。

## 按原型生成图层

原型确认后，设计同学要在 Figma 里接着改时：`figma_canvas_from_proto(proto="proto:<原型 id>:<场景>")`。它按规范换组件、绑变量，其余按样式画；结果会说多少个换成了实例、多少处写死、哪些组件规范里没有 Figma key。没有 key 的组件多，就提醒他补规范的 `components.yaml`（`figma.key`），补完再生成一次效果更好。生成的是起点，不保证和页面像素一致。
