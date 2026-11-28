# GitHub（github、github-write、github-ci）

内置的 GitHub 平台包给的日常开发工具，以连接 GitHub 的这个人的身份调接口（成员用自己的连接）；宿主带上令牌，你拿不到令牌。本人或成员在账号页连了 GitHub 才能用。

写法：仓库写 `owner/repo`（也认 `https://github.com/owner/repo`）；PR 和 issue 写 `owner/repo#编号` 或它的链接；Actions 运行写 id 或运行页的链接。返回是整理过的文字，列表末尾写了怎么取下一页（`page`），长内容截断时写了怎么取剩下的。

## 读（github）

- `github_repo`：一个仓库。`what` = `info`（默认分支、可见性、你的权限、是否归档）/ `branches` / `tags` / `releases`（带发布的 id）/ `commits`（`ref`、`path`、`author`、`since`）/ `compare`（`base`、`head`，提交数、文件和增删行）/ `tree`（一个目录）。读文件用 `connect_read`（kind=file）。
- `github_pulls`：列 PR，可按 state、base、head、author、label 过滤。
- `github_pull`：一个 PR 的全貌：能不能合并、每个评审人最新的结论、等谁评审、检查汇总、改动文件。`diff: true` 带补丁，`comments: true` 带行内评论（含评论 id），`max` 调总长。PR 下的普通讨论用 `connect_read`（kind=issue）。
- `github_issues`：列 issue（自动去掉 PR）。读单个 issue 用 `connect_read`。
- `github_search`：`kind` = code / issues / commits / repos，`q` 用 GitHub 的搜索语法，给 `repo` 只搜这个仓库。

## 检查和 Actions（github-ci）

- `github_checks`：一个提交、分支、标签或 PR 的检查。第一行是总结论（通过 / 未通过 / 进行中 / 没有检查），和事项页上 PR 卡片的“检查”是同一个判断。
- `github_runs`：Actions 运行列表；`workflows: true` 列工作流（文件名和 id）。
- `github_run`：一次运行的任务和失败的步骤。`logs: "failed"` 带失败任务的日志，只留失败附近和末尾，总长默认约 12,000 字；`job` 单独取一个任务的日志。
- `github_run_rerun`：默认只重跑失败的任务，`all: true` 全部重跑。
- `github_run_cancel`：取消还在跑的运行。默认做完告诉本人。
- `github_workflow_dispatch`：手动触发一个声明了 workflow_dispatch 的工作流（`workflow`、`ref`、`inputs`）。默认每次先问本人。

## 写（github-write）

- **PR**：`github_pr_create`（head、base、title、body、draft）、`github_pr_update`（标题、正文、目标分支、`draft: false` 转为可评审、标签、指派、里程碑、`reopen`）、`github_pr_reviewers`（请求或撤回评审人、团队）、`github_pr_review`（以这个人的身份批准 / 要求修改 / 评论，可带行内评论）、`github_pr_close`。
- **评论**：`github_comment` 给 issue 或 PR 发评论；`edit` 改自己的评论（`review: true` 时是行内评论）；`reply_to` 回复一条行内评论。
- **issue**：`github_issue_create`、`github_issue_update`、`github_issue_close`（`reason` = completed / not_planned）。
- **分支**：`github_branch_create`（`from` 默认默认分支）、`github_branch_delete`（不删默认分支；受保护的分支 GitHub 会拒绝，照它说的转告）。
- **发布**：`github_release_save` 建或改草稿（不建 tag）、`github_release_publish` 发布草稿或直接发布（tag 不存在时 GitHub 会建）、`github_release_delete`（tag 留着）。
- **合并**：`github_merge_pull_request` 在 `object-actions` 组，和事项页的“合并”按钮是同一个。可带 `title` / `message`（合并提交）、`sha`（头提交还是它才合）、`delete_branch`（合并后删同仓库的头分支）。

提交、推送、强推不在这里：走编码交办，推送有它自己的确认。

## 要不要先问本人

每个工具第一次出现时放在一档，之后以本人在 设置 → 安全 → 工具审批 里改的为准（搜工具名就能把任何一个放到三档里的任一档）：

| 档位 | 默认在这一档的工具 |
| --- | --- |
| 每次问 | 合并、`github_pr_close`、`github_issue_close`、`github_branch_delete`、`github_release_publish`、`github_release_delete`、`github_workflow_dispatch`、`github_pr_review` |
| 做完告诉 | `github_run_cancel` |
| 不用问 | 其余的写工具和全部读工具 |

按参数细分用操作规则（设置 → 安全 → 操作规则，`match.kind: "tool"`，`args` 按 jsonPath 配正则），规则命中时它说了算：

```json
{ "title": "往 main 开 PR 要批准", "action": "approve",
  "match": { "kind": "tool", "name": "github_pr_create", "args": [{ "jsonPath": "$.base", "regex": "^main$" }] } }
```

“某个仓库的评论不用问”就写 `name: "github_comment"`、`args: [{ "jsonPath": "$.target", "regex": "^acme/docs#" }]`、`action: "allow"`。每次写（成功或失败）宿主都记一条审计，不记正文。

## 权限不够时

GitHub 拒绝时，工具会说清是哪种情况、该怎么办：

- **连接缺 scope**（读私有仓库、写、改工作流、请求团队评审）：宿主已经给这个人发了带链接的通知，你把链接也写进回复；他授权回来后这个会话会自动接着做，不用再说一遍。
- **组织限制了 OAuth 应用、要 SAML 单点登录、应用没装到仓库**：通知里是 GitHub 的页面，要在 GitHub 上申请或授权，处理好后让他叫你再试。
- **账号在这个仓库上权限不够**（要写权限或管理权限）：重新授权解决不了，没有发卡片；告诉对方找仓库管理员。
- **限流**：不是权限问题，说什么时候能再试。

这几种都不要换别的办法绕过（比如改用命令行或别的账号）。
