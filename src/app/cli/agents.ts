import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { listAgentProfiles } from "../../kernel/agent/run/runner.ts";
import type { App } from "../../core/app.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { configPath } from "../../core/config.ts";
import type { CliRuntime } from "./runtime.ts";
import { modelLabel } from "../../kernel/agent/ai/model-names.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

export function roleCommands(program: Command, { open, runJob }: CliRuntime) {
  const roles = program.command("roles").description("内置角色（独立评审、编码、整理…）：自定义、恢复源码版本、合并源码更新");
  roles
    .command("list", { isDefault: true })
    .description("列出内置角色和自定义状态")
    .action(async () => {
      const { listRoleStates } = await import("../../kernel/agent/prompt/builtin-roles.ts");
      for (const r of listRoleStates(await open())) console.log(`${r.customized ? (r.sourceChanged ? "△" : "✎") : " "} ${r.name.padEnd(16)} ${r.description}`);
      console.log("\n✎ 已自定义（知识库 _roles/ 下）；△ 自定义之后源码有更新：omem roles merge <名> 或 omem roles reset <名>");
    });
  roles
    .command("customize <name>")
    .description("把源码版本复制到知识库，之后在网页 Agent 页或该文件里改")
    .action(async (name: string) => {
      const app = await open();
      const { customizeRole } = await import("../../kernel/agent/prompt/builtin-roles.ts");
      customizeRole(app, name);
      console.log(`已复制到 ${app.libraryDir}/_roles/${name}.md`);
    });
  roles
    .command("reset <name>")
    .description("恢复为源码版本（自定义的内容留在知识库 Git 历史里）")
    .action(async (name: string) => {
      const { resetRole } = await import("../../kernel/agent/prompt/builtin-roles.ts");
      resetRole(await open(), name);
      console.log(`${name} 已恢复为源码版本`);
    });
  roles
    .command("merge <name>")
    .description("把源码的更新合并进自定义版本；有冲突时交给模型合并（后台运行）")
    .action(async (name: string) => {
      const { mergeRole } = await import("../../kernel/agent/prompt/builtin-roles.ts");
      const { scheduleRoleMerge } = await import("../../context/profiles/profile-jobs.ts");
      const app = await open();
      const r = mergeRole(app, name);
      if (!r.conflicts) return void console.log(`${name} 已合并，没有冲突`);
      if (!moduleEnabled("profiles")) {
        console.error("档案复盘已关闭，有冲突的合并要打开后再做");
        app.db.close();
        process.exit(1);
      }
      const run = await runJob((app) => scheduleRoleMerge(app, name), { stream: false });
      console.log(`${r.conflicts} 处冲突，模型合并：${run.status}${run.error ? `（${run.error}）` : ""}`);
    });
}

export function agentCommands(program: Command, open: () => App | Promise<App>) {
  const agents = program.command("agents").description("Agent 后端：列出、从 ACP 注册表添加");
  agents
    .command("list", { isDefault: true })
    .description("列出 Agent 配置（✓ 已安装）")
    .option("--all", "也列出未安装的")
    .action(async (o) => {
      const app = await open();
      const { catalogEntry, installHint } = await import("../../kernel/agent/backends/catalog.ts");
      const all = await listAgentProfiles(app, (await hostAccount(app)).userId);
      for (const p of all.filter((p) => p.installed))
        // model-id-ok: 配置里写的 ID，名字跟在括号里
        console.log(p.transport === "doubao" ? `✓ ${p.id.padEnd(12)} ${p.transport.padEnd(10)} 豆包 OpenAPI（omem doubao status）` : `✓ ${p.id.padEnd(12)} ${p.transport.padEnd(10)} ${p.command} ${p.args.join(" ")}${p.model ? `  model=${p.model}${await modelLabel(p.model, p.id) !== p.model ? `（${await modelLabel(p.model, p.id)}）` : ""}` : ""}${p.effort ? ` effort=${p.effort}` : ""}`);
      const missing = all.filter((p) => !p.installed);
      if (o.all) for (const p of missing) {
        if (p.transport === "doubao") { console.log(`· ${p.id.padEnd(12)} 豆包 OpenAPI：omem doubao auth 授权后可用`); continue; }
        if (p.install && !catalogEntry(p.id)) { console.log(`· ${p.id.padEnd(12)} ${p.command}  安装：${p.install}`); continue; }
        const e = catalogEntry(p.id);
        console.log(`· ${p.id.padEnd(12)} ${p.command} ${p.args.join(" ")}${e ? `  安装：${installHint(e) || "见官网"}` : ""}`);
      }
      else if (missing.length) console.log(`\n另有 ${missing.length} 个未安装（${missing.map((p) => p.id).join("、")}），--all 查看安装方式；ACP 注册表里更多：omem agents registry`);
      console.log(`\n配置文件：${configPath(app.home)}（agents.default / agents.roles / agents.profiles）`);
    });
  agents
    .command("registry")
    .description("列出官方 ACP 注册表中的 Agent 及本机可用的运行方式")
    .action(async () => {
      const { fetchRegistry, registryOptions, platformKey } = await import("../../kernel/agent/backends/catalog.ts");
      const list = await fetchRegistry();
      for (const a of list) {
        const ways = registryOptions(a).map((o) => `${o.kind}${o.available ? "" : "(缺)"}`).join(" / ") || `无 ${platformKey()} 版本`;
        console.log(`${a.id.padEnd(22)} ${a.name.padEnd(22)} v${a.version.padEnd(12)} ${ways}`);
      }
      console.log("\n添加：omem agents add <id> [--via npx|uvx|binary]");
    });
  agents
    .command("add <id>")
    .description("添加 Agent：内置目录里的 id（npm 全局安装或 npx），或 ACP 注册表里的 id（npx / uvx / 下载二进制）")
    .option("--via <how>", "global | npx | uvx | binary")
    .option("--default", "设为默认 Agent")
    .action(async (id: string, o) => {
      const app = await open();
      const { catalogEntry, catalogProfile, npxProfile, fetchRegistry } = await import("../../kernel/agent/backends/catalog.ts");
      const { addRegistryAgent } = await import("../../setup.ts");
      const { saveConfig } = await import("../../core/config.ts");
      const { commandExists } = await import("../../kernel/agent/host/spawn.ts");
      const { spawnSync } = await import("node:child_process");
      const e = catalogEntry(id);
      let p;
      if (e && commandExists(e.command) && !o.via) p = catalogProfile(e);
      else if (e?.npm && (o.via === "npx" || (!o.via && !commandExists("npm")))) {
        p = npxProfile(e);
        app.config.agents.profiles = [...app.config.agents.profiles.filter((x) => x.id !== p!.id), p];
      } else if (e?.npm && (!o.via || o.via === "global")) {
        if (spawnSync("npm", ["i", "-g", e.npm], { stdio: "inherit", shell: process.platform === "win32" }).status !== 0) throw new Error("npm 安装失败");
        p = catalogProfile(e);
      } else {
        const agent = (await fetchRegistry()).find((a) => a.id === id);
        if (!agent) throw new Error(e ? `${e.name}：${e.install ?? "请按官方说明安装"}` : `内置目录和 ACP 注册表里都没有 ${id}（omem agents registry 查看）`);
        p = await addRegistryAgent(agent, app.config, app.home, o.via);
      }
      if (o.default) app.config.agents.default = p.id;
      await saveConfig(app.config, app.home);
      console.log(`✓ ${p.id} → ${p.command} ${p.args.join(" ")}\n第一次使用前，先在终端直接运行该 Agent 登录一次。`);
    });
}

export function hookCommand(program: Command, open: () => App | Promise<App>) {
  program
    .command("hook <agent> [payload]")
    .description("记录编码 Agent 的会话：claude（Stop 钩子，从标准输入读 JSON）或 codex（notify，JSON 作为参数）")
    .action(async (agent, payload) => {
      const { captureClaudeHook, captureCodexNotify } = await import("../hooks.ts");
      const app = await open();
      try {
        if (agent === "claude") await captureClaudeHook(app, JSON.parse(readFileSync(0, "utf8") || "{}"));
        else if (agent === "codex") await captureCodexNotify(app, JSON.parse(payload ?? "{}"));
        else throw new Error("agent 只能是 claude 或 codex");
      } catch (e) {
        // Hooks must never break the agent that calls them.
        console.error(`[omem hook] ${(e as Error).message}`);
      }
    });
}
