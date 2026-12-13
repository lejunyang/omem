# 提议的统一读取与晋升（proposals）

提议把确认版内容交给有权的人决定。读取和提出走工具，采纳、拒绝、撤回和撤销走网页或提问卡片。

| 工具 | 参数与结果 |
| --- | --- |
| `list_proposals` | 可选 `state`、`space`、`kind`、`cursor`、`limit`（默认 50，1–200）；返回 `entries/next`，下一页把 `next` 传给 `cursor` |
| `read_proposal` | `kind`、`id`；返回提议、diff、当前 `actions`、公开来源，适用时附 `review.askId/version` |
| `propose_promotion` | `kind`、`source`、`to`、`content`、可选 `note`；只负责登记了通用晋升的新表种类 |

- **可见范围**：草稿只给来源主人；待决定提议给提议人和当前决定者；已采纳成果按目标可读范围展示。工具还按本轮的空间范围限定。
- **输入契约**：`source` 是该种类约定的源引用字符串。`to` 是 `{level:"space",spaceId}` 或 `{level:"library"}`。提供方登记的 schema 校验整个 `{source,to,content,note}`，其中 `content` 的字段由种类定义。
- **可信字段**：不传 `from.userId`、`origin`、`approvers` 或源版本。来源人取本轮工具身份，源版本由提供方读取；不把这些字段藏进 `content`。
- **私人来源**：只提交主人确认过的公开内容，提供方负责校验源权限和公开依据。读提议不会授予其他人读取私人原文的权限。
- **现有种类**：技能分享继续 `share_skill`；专项提议继续各自工具。通用晋升种类随模块登记，未知种类和不符合其 schema 的内容会被拒绝。
- **查看种类**：网页接口 `GET /api/proposal-kinds` 返回有效种类、支持的层级与可创建动作；具体内容字段查看该种类的工具说明。没有登记通用晋升时，不用猜参数重试。
- **人工决定**：`actions` 供界面显示。Agent 没有通用决定工具，不能代人调用采纳或拒绝。

本组默认不加入任何内置角色。需要时在档案工具中明确加入 `group:proposals`。
