# 旧提示词对照基准

生成提交：946a39e42a5ce8c221f48e1f544c7a20562ce66b

生成日期（UTC）：2026-12-23T20:10:18.065Z

重新生成：

```sh
UPDATE_PROMPT_FIXTURES=1 npx vitest run test/kernel/agent/context-prompt-equivalence.test.ts
```

Windows PowerShell：

```powershell
$env:UPDATE_PROMPT_FIXTURES = '1'
npx vitest run test/kernel/agent/context-prompt-equivalence.test.ts
Remove-Item Env:UPDATE_PROMPT_FIXTURES
```

G0 回执记录生成时的旧入口。第 3、5 期合入后，P0 必须先在同一基线提交上重采，再切换注入链。生成器在 context-prompt-helpers.ts，调用 threadTurn / runRole，沿正式入口进入 prepareRun；Agent 边界使用桩。

所有演示数据均为虚构。临时数据目录用 <DATA_DIR> 替换，其子路径分隔符固定为 /；其余文本按 UTF-8 原样比较。日期、id、用户、空间、角色与向量返回固定。每个文件保留该分支所需的全部轮次和 systemSent。
