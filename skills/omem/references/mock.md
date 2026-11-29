# 浏览器 Mock 集

先用 `list_mock_sets` 按站点或空间找集。列表只给场景概要，每页最多 100 个，以末项 id 传 `after` 翻页。`read_mock_set` 可指定 `interface` 或 `scene` 读一项；保存提议时带上读到的 `baseRevision`。

## 从页面到规则

1. 打开本轮消息里的采样原件。核对方法、路径、状态码、Content-Type、截断标志和已遮盖的请求与响应。截断的响应只能作字段线索。
2. 有仓库对应关系时，再读接口类型、调用处和页面判断状态的代码。遇到陌生站点，可以核对路由、脚本名、接口路径，再用 `link_site` 给本人看空间、仓库、主机和判断依据。本人确认后才会记住归属。仓库对不上时只用样本。
3. 仓库已有 Mock 时，读它的说明、技能和数据文件，按实际内容转写。来源用 `{kind:"repo-mock",repo,path,commit}`。代码用 `{kind:"code",ref:"src:文件原件id#L3-L8"}`，样本用 `{kind:"sample",at,pageUrl}`，手工指定用 `{kind:"manual"}`。
4. 字段和状态以样本或代码为据。用户需要虚构演示值时，在理由中标明哪些值是编的。一次改动尽量小，已有接口加一个变体即可时，直接提交变体。

## 内容模型

字段和长度见同目录的 [Mock 内容 JSON Schema](./mock-content.schema.json)。取值引用属于各自的接口或维度，宿主在保存前校验整份内容。

| 内容 | 用法 |
| --- | --- |
| 接口和变体 | 用方法、路径、可选主机、查询、请求体或 GraphQL 操作名匹配。每个变体描述一种响应，可以替换、透传、合并补丁、延迟或断网。脚本按文本保存。 |
| 维度和开关 | 一个维度只选一个值。开关可同时开多个。各项用接口 id 对应到该接口的变体 id。 |
| 流程 | 从初始状态出发，接口返回指定变体时跳到另一状态或记住请求中的值。 |
| 场景 | 合并常用的维度取值和开关，可写入口、说明和登录态档案名。 |

## 提一份改动

`propose_mock_change` 的 `changes` 是按顺序应用的数组，每项都写 `from` 和 `reason`。有集时传 `setId`，新建时传目标 `space`，第一项写 `{kind:"create",name,sites,repo?,from,reason}`。站点格式是 `{host,pathPrefix?}`。

- `interface`、`dimension`、`switch`、`flow`、`scene` 的 `value` 是对应的完整条目，按 id 添加或替换。
- `variant` 用 `interface` 指定父接口，`dimensionValue` 用 `dimension` 指定维度，二者都用 `value` 提交子项。
- `sites` 用 `sites` 替换站点列表。接口、变体、维度取值及场景会记下该项的来源。

工具返回提议 id 和集 id。告诉用户提议会改变什么，用户可先在标签页试用，再保存或放弃。保存前若目标又被改过，重读集和提议，核对后重新起草。
