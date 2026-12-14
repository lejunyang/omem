# 文档

v2（2026-10 重写）的文档：

- [architecture.md](v2/architecture.md)：设计取舍、核心概念、存储、检索、Agent 运行时、主流程。
- [status.md](v2/status.md)：**实现状态表**（每项能力做到哪一步、入口文件；很长，按关键词搜对应的行）。
- [acceptance.md](v2/acceptance.md)：逐项验收步骤和当前状态（云端已验 / 待你验）。
- [evaluation.md](v2/evaluation.md)：检索（T2Retrieval nDCG@10）、记忆（LongMemEval 抽样）、规模（17 万片段）评测。
- [judge-models.md](v2/context/judge-models.md)：注入标记与 StartLux-Decision 判官模型评测。

使用说明在根目录 [README.md](../README.md)，开发约定在 [AGENTS.md](../AGENTS.md)（做法细节在 [dev-conventions.md](v2/dev-conventions.md)，文档写法在 [writing-guide.md](v2/writing-guide.md)，渠道里以谁的身份读写在 [channel-identity.md](v2/adapters/channel-identity.md)），给外部 Agent 的使用说明在 [skills/omem](../skills/omem/SKILL.md)，本仓库 Wiki 在 [.repo-review/wiki](../.repo-review/wiki/index.md)。

[archive/](archive/) 是 v1 的方案、进度和旧 README，其中的“当前”只对应当时。
