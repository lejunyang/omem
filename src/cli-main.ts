import { Command } from "commander";
import "./kernel/agent/jobs.ts";
import { packageVersion } from "./core/version.ts";
import { decisionCommands } from "./app/cli/decision.ts";
import { contextCommands } from "./app/cli-context.ts";
import { presetsCommands } from "./app/cli-presets.ts";
import { presets } from "./app/presets.ts";
import { modulesCommands } from "./app/cli-modules.ts";
import { modules } from "./kernel/modules/host.ts";
import { moduleEnabled } from "./kernel/modules/switch.ts";
import { asksBackfillCommand } from "./app/cli/asks.ts";
import { memoriesCommand } from "./app/cli/memories.ts";
import { cliRuntime } from "./app/cli/runtime.ts";
import { webCommand, serviceCommands, cloudToolsCommand } from "./app/cli/service.ts";
import { peerCommands } from "./kernel/peers/cli/peers.ts";
import { doubaoCommands } from "./adapters/backends/doubao/cli/doubao.ts";
import { sourceCommands, syncCommand } from "./app/cli/sources.ts";
import { pluginCommands } from "./kernel/modules/cli/plugins.ts";
import { userCommands } from "./kernel/identity/cli/users.ts";
import { wikiCommands } from "./app/cli/wiki.ts";
import { workCommands, runCommand } from "./app/cli/work.ts";
import { roleCommands, agentCommands, hookCommand } from "./app/cli/agents.ts";
import { skillCommands } from "./context/skills/cli/skills.ts";
import { eraseHistoryCommand } from "./context/erasure/history/cli.ts";
import { evaluationCommands } from "./app/cli/evaluation.ts";
import { toolCommands } from "./app/cli/tools.ts";
import { setupCommand } from "./app/cli/setup.ts";

const program = new Command();
program.name("omem").description("个人记忆与助理：理解材料、带依据地回答、跟进事项、交办 Agent。").version(packageVersion());
program.option("--home <dir>", "数据目录（默认 ~/.omem，或环境变量 OMEM_HOME）");

const runtime = cliRuntime(program);
const { open, runJob } = runtime;

decisionCommands(program, open);
modulesCommands(program, runtime.home);
contextCommands(program, runtime.home);
presetsCommands(program, open);
for (const m of modules()) {
  m.cli?.(program, async () => {
    const app = await open();
    if (!moduleEnabled(m.id)) {
      console.error(`模块 ${m.id} 已关闭`);
      app.db.close();
      process.exit(1);
    }
    return app;
  });
}

webCommand(program, open);
asksBackfillCommand(program.command("asks").description("页面和记忆的检索问法").command("backfill"), open, runJob);
serviceCommands(program, runtime);
peerCommands(program, open, runtime.runningServer);
eraseHistoryCommand(program, runtime.openAt, runtime.runningServer);
cloudToolsCommand(program, runtime);
doubaoCommands(program, open);
// Register space share with the user commands, on the same space subtree.
const space = sourceCommands(program, runtime);
pluginCommands(program, open, id => presets.some(p => p.id === id));
userCommands(program, open, space);
wikiCommands(program, runtime);
workCommands(program, runtime);
roleCommands(program, runtime);
skillCommands(program, open);
evaluationCommands(program, runtime);
agentCommands(program, open);
toolCommands(program, open);
syncCommand(program, runtime);
hookCommand(program, open);
setupCommand(program, runtime);

program.addCommand(memoriesCommand);
runCommand(program, open);

program.parseAsync().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
