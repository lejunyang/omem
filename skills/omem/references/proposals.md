# 提议的统一读取与晋升（proposals）

提议把确认版内容交给有权的人决定。读取和提出走工具，采纳、拒绝、撤回和撤销走网页或提问卡片。

| 工具 | 参数与结果 |
| --- | --- |
| `list_proposals` | 可选 `state`、`space`、`kind`、`cursor`、`limit`（默认 50，1–200）；返回 `entries/next`，下一页把 `next` 传给 `cursor` |
| `read_proposal` | `kind`、`id`；返回提议、diff、当前 `actions`、公开来源，适用时附 `review.askId/version` |
| `propose_promotion` | `kind`、`source`、`to`、`content`、可选 `note`；只负责登记了通用晋升的新表种类 |

- **可见范围**：草稿只给来源主人；待决定提议给提议人和当前决定者；已采纳成果按目标可读范围展示。工具还按本轮的空间范围限定。
- **技能候选**：自己的技能近期用得多时，宿主留下 `skill.hint` 草稿，只记录技能名字和发现时的版本。沿用用量通知的去重键；多人相近或与团队技能相近仍只发通知。
- **提交草稿**：主人先用 `read_proposal` 读取当前 `version`，再由主人登录的网页请求 `POST /api/proposals/:kind/:id/submit`，提交 `{version,to:{level:"space",spaceId}}`。同一个 id 转为待决定后才通知目标管理者；Agent 没有提交草稿的工具。
- **提交校验**：技能正文或附件改过返回 409，须由主人重新确认。正文或附件引用了目标空间读不到的材料、记忆时返回 400，主人修改引用或选择合适的目标后再提交；失败时保留草稿，不给管理者发卡。
- **草稿到期**：没有选择目标的草稿由清扫删除，从主人的列表中收起；已有目标的草稿记为已过期。草稿到期都不发布技能。
- **输入契约**：`source` 是该种类约定的源引用字符串。`to` 是 `{level:"space",spaceId}` 或 `{level:"library"}`。提供方登记的 schema 校验整个 `{source,to,content,note}`，其中 `content` 的字段由种类定义。
- **可信字段**：不传 `from.userId`、`origin`、`approvers` 或源版本。来源人取本轮工具身份，源版本由提供方读取；不把这些字段藏进 `content`。
- **私人来源**：只提交主人确认过的公开内容，提供方负责校验源权限和公开依据。读提议不会授予其他人读取私人原文的权限。
- **现有种类**：技能分享继续 `share_skill`；专项提议继续各自工具。通用晋升种类随模块登记，未知种类和不符合其 schema 的内容会被拒绝。
- **查看种类**：网页接口 `GET /api/proposal-kinds` 返回有效种类、支持的层级与可创建动作；具体内容字段查看该种类的工具说明。没有登记通用晋升时，不用猜参数重试。
- **人工决定**：`actions` 供界面显示。Agent 没有通用决定工具，不能代人调用采纳或拒绝。

## 记忆晋升

`kind: "memory.promote"` 把自己的个人记忆提成团队版，由目标空间管理者采纳。源记忆保留，采纳后在目标空间写新 id；目标已有同主题共享记忆时，更正目标那条并保留版本链。

| 参数 | 写法 |
| --- | --- |
| `source` | `mem:<源记忆id>`；源须在提议人的个人空间且当前有效 |
| `to` | `{ "level": "space", "spaceId": "project-a" }`；本期只支持个人到团队空间 |
| `content.kind` | `fact`、`agreement`、`experience`、`person`、`decision`；个人偏好须改成 `agreement` 或 `experience`，其他源记忆保持原种类；不符合时提议返回 422 |
| `content.subject` / `content.content` | 确认公开的主题和团队版正文，正文走原记忆质量检查 |
| `content.sourceRefs` | 可选，最多 20 个；使用目标空间的公开 `src:` 或共享 `mem:` 依据，不填私人来源；源记忆的 `mem:` 来源链由提供方自动添加 |
| `content.excerpt` | `{ "start": 0, "end": 12 }`；源正文的 UTF-16 字符范围，起点含、终点不含。提供方逐字截取，不接收调用方编写的摘录文字或版本 |
| `content.draft` | 可选，默认 `false`；`true` 先留本人可见的草稿，由本人确认后提交 |

源正文为“答复先写结论，再列依据。”时，可以提交下面的团队版。先核对实际源记忆 id 和正文范围，再调用工具：

```json
{
  "kind": "memory.promote",
  "source": "mem:m_example",
  "to": { "level": "space", "spaceId": "project-a" },
  "content": {
    "kind": "agreement",
    "subject": "评审答复",
    "content": "团队评审答复先写结论，再列依据。",
    "sourceRefs": [],
    "excerpt": { "start": 0, "end": 12 }
  }
}
```

- **公开来源**：详情的 `evidence.published` 带源 ref、版本和本人确认的逐字摘录。管理者看到团队版和摘录；私人源正文的直接读取仍按原权限判断。
- **版本冲突**：源或目标同主题记忆的正文、主题、种类、有效期或更正/撤回状态变化时，采纳返回 409，重新核对后再提。只补提问、改标签或挪目录仍可采纳。
- **公开依据**：受限材料、私人记忆、消息和 Wiki 链接不能作为本期的团队版依据。
- **撤销成果**：采纳后七天内，原决定名单里仍有管理权的人可撤销。只撤回这次的新记忆，源和目标旧版本保留；新成果已经被更正或撤回时，撤销返回 409。

本组默认不加入任何内置角色。需要时在档案工具中明确加入 `group:proposals`。
