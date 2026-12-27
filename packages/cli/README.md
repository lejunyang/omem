# @omem-ai/cli

在自己的电脑上用一台远程的 omem：在终端里调它的工具，或者把它作为 MCP 服务接给 Claude Code、Codex 这类 Agent。工具以你自己的身份运行，只能用你看得到的空间。

这个包只有一个文件，不带依赖，不含服务端（向量、飞书、Agent 运行、网页）。要在本机运行 omem 服务、用本机的库，请装完整版 `@omem-ai/app`。两个包的命令都叫 `omem`，同一台机器上装一个就行：完整版也有下面这些命令。

```bash
npm install -g @omem-ai/cli        # Node 20 以上
```

```bash
omem login https://omem.example.com --remote work --default  # 在浏览器里核对确认码并登录
omem tool list_spaces                                # 调用工具；omem tool help [工具名|分组] 看说明
omem tool search query=退款 space=proj-a
claude mcp add omem -- omem mcp                       # 给 Claude Code 接上（默认远程地址；也可 --remote <名字> / --url <地址>）
omem open /wiki                                      # 在浏览器里打开远程 omem，直接登录
omem remote list                                     # 星号标出默认地址
omem remote default work                             # 切换默认地址，写 none 取消默认
omem login --remote work                             # 重新登录已保存的地址
omem remote rm work                                  # 删除本机记录，服务端令牌在账号页撤销
```

`tool`、`mcp` 和 `open` 先看 `--url`，再看 `--remote`、`OMEM_URL` 和默认地址。只设 `OMEM_TOKEN` 时会连接本机的 `http://127.0.0.1:4317`。要连远程服务，记得同时设置 `OMEM_URL`。

- **按名字或默认地址连接**时，优先用 `~/.omem/client.json` 里给这个名字保存的凭据。用 `omem remote add work <新地址>` 换地址后，运行 `omem login --remote work` 重新登录。
- **直接给地址**时，先用 `OMEM_TOKEN` 或 `OMEM_AUTH_CMD`，没有才查同一地址保存的凭据。`OMEM_AUTH_CMD` 是一条输出凭据的命令，使用组织登录体系的 JWT 时，服务端要装相应的鉴权插件。

`--space`、`--spaces`、`--read-only` 限定默认空间、可用空间和只读；`--session`、`--agent`、`--model`、`--effort` 登记到对方运行页上的会话和 Agent 信息。

设计见仓库里的 docs/v2/app/remote-clients.md。
