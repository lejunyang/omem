import { seqMap } from "../../../core/seq.ts";
import type { Command } from "commander";
import type { App } from "../../../core/app.ts";
import type { PresetLookup } from "../plugins/scenario-metadata.ts";

export function pluginCommands(program: Command, open: () => App | Promise<App>, presetExists?: PresetLookup) {
  const plugin = program.command("plugin").description("插件：打成场景包、列出、安装（本地目录、npm 包或 GitHub tag，源码先确认再构建）、链接开发目录、更新、删除、启用和停用（docs/v2/plugins.md）");
  plugin
    .command("list")
    .description("列出插件：来源、版本、是否启用、代码是否已信任")
    .action(async () => {
      const { loadPlugins, describePlugin } = await import("../plugins/registry.ts");
      for (const p of await seqMap(await loadPlugins(await open()), describePlugin))
        console.log(`${p.id.padEnd(14)} ${p.enabled ? "启用" : "停用"}  ${p.source === "builtin" ? "内置" : p.linked ? `开发中 ${p.dir}` : p.installed ? p.installed.source : "本地"}${p.version ? ` ${p.version}` : ""}  ${p.trust}
  ${p.name}：${p.description}`);
    });
  plugin
    .command("failed-events <subscription>")
    .description("列出订阅最近 100 条失败事件，供重放")
    .action(async (subscriber) => {
      const { all } = await import("../../../core/db.ts");
      const rows = await all((await open()).db, `select e.id,e.at,d.attempts,d.error from plugin_deliveries d join plugin_events e on e.seq=d.seq
      where d.subscriber=? and d.state='failed' order by d.seq desc limit 100`, subscriber);
      console.table(rows);
    });
  plugin
    .command("replay <subscription> <event>")
    .description("重新投递保留期内已失败的插件事件")
    .action(async (subscription, event) => {
      const { replayPluginEvent } = await import("../plugins/hooks/event-store.ts");
      if (!await replayPluginEvent(await open(), subscription, event)) throw new Error("没有这条失败投递");
      console.log("已重新排队");
    });
  plugin
    .command("pack")
    .description("把空间、档案、技能、规则、流程、MCP、回答方式和收录提纲打成场景包；空间只带结构，不带内容。不导出 MCP 密钥值。扫描文本中的已存密钥和用户目录绝对路径，命中时拒绝写入；用户目录路径可用 --allow <file> 逐文件放行，已存密钥不能放行。带脚本或转发的规则不打包")
    .requiredOption("--id <id>", "插件 id")
    .requiredOption("--name <名字>", "场景包名称")
    .option("--description <说明>", "说明")
    .option("--agents <a,b>", "Agent 档案")
    .option("--skills <x,y>", "技能")
    .option("--rules <r1,r2>", "规则 id")
    .option("--flows <f1,f2>", "流程 id（流程页上的定义）")
    .option("--mcp <m1,m2>", "MCP 服务")
    .option("--answers <a,b>", "回答方式，写 audiences/<id> 或 templates/<id>（只限改过或新增的）")
    .option("--outlines <s1,s2>", "空间 id：把这些空间的收录提纲各打成一套")
    .option("--space <id>", "空间 id，可重复；不含个人或代码仓库空间", (v: string, all: string[]) => [...all, v], [])
    .option("--preset <id>", "引用内置预设（安装不应用）")
    .option("--requires-modules <a,b>", "所需模块 ID；在接收端只提示未启用的依赖")
    .option("--requires-context <x,y>", "所需知识种类 ID；在接收端只提示未启用的依赖")
    .option("--out <dir>", "输出目录，默认 <数据目录>/plugins-out/<id>/；不能写入仓库或正在使用的 plugins/")
    .option("--allow <file>", "允许一个含用户目录路径的包内文件，可重复", (v: string, all: string[]) => [...all, v], [])
    .action(async (o) => {
      const { packPlugin } = await import("../plugins/pack.ts");
      const list = (s?: string) => s?.split(",").map((v) => v.trim()).filter(Boolean) ?? [];
      const { loadPlugins } = await import("../plugins/registry.ts");
      const app = await open();
      await loadPlugins(app);
      const r = await packPlugin(app, { ...o, spaces: o.space, agents: list(o.agents), skills: list(o.skills), rules: list(o.rules), flows: list(o.flows), mcp: list(o.mcp), answers: list(o.answers), outlines: list(o.outlines),
        presetId: o.preset, requireModules: list(o.requiresModules), requireContext: list(o.requiresContext) }, presetExists);
      console.log(`已写入 ${r.dir}`);
      for (const warning of r.warnings) console.log(`提醒：${warning}`);
    });
  plugin
    .command("install <source>")
    .description("安装插件：本地目录、npm:包名[@版本] 或 github:owner/repo#tag；不运行安装脚本，带代码的要在设置 → 插件里信任后才运行。包是源码（有 build 脚本、入口文件还没构建）时先列出要运行的命令，你确认后才装依赖并构建")
    .action(async (source: string) => {
      const { BuildNeeded, installPlugin } = await import("../plugins/install.ts");
      const app = await open();
      let r;
      try {
        r = await installPlugin(app, source, { presetExists });
      } catch (e) {
        if (!(e instanceof BuildNeeded)) throw e;
        const { plan } = e;
        console.log(`${plan.id} 是源码，还没有构建（缺 ${plan.missing.join("、")}）。要在它解开的临时目录里运行：
${plan.commands.map((c) => `  ${c}`).join("\n")}
其中 npm run build 会运行包自己的脚本：
${Object.entries(plan.scripts).map(([k, v]) => `  ${k}: ${v}`).join("\n")}
依赖不运行安装脚本；输出记在 <数据目录>/logs/plugin-builds/${plan.id}.log，最多 10 分钟。`);
        if (!process.stdin.isTTY) throw new Error("没有在终端里确认，不运行包里的任何脚本，也没有安装");
        const { confirm } = await import("@inquirer/prompts");
        if (!(await confirm({ message: "运行这些命令并安装？", default: false }))) return console.log("没有构建，也没有安装");
        r = await installPlugin(app, source, { build: plan.key, presetExists });
      }
      console.log(`已${r.replaced ? "更新" : "安装"} ${r.id}${r.version ? ` ${r.version}` : ""} → ${r.dir}${r.buildLog ? `\n构建的输出：${r.buildLog}` : ""}
运行中的 omem 要重启才看得到；带代码的插件在 设置 → 插件 里看过权限、信任后才运行。`);
      if (r.presetId) console.log(`可选预设：${r.presetId}（未应用）`);
      for (const warning of r.warnings ?? []) console.log(`提醒：${warning}`);
    });
  plugin
    .command("link <dir>")
    .description("开发插件时用：链接这台机器上的插件目录，不复制，改了就重新加载；信任按目录记（之后改代码不用再确认），网页上标“开发中”；只在这台设备上，不随拉取同步")
    .action(async (dir: string) => {
      const { linkPlugin } = await import("../plugins/catalog/links.ts");
      const r = await linkPlugin(await open(), dir);
      console.log(`${r.again ? "已经链接着" : r.replaced ? "改为链接" : "已链接"} ${r.id} → ${r.dir}
运行中的 omem 会自己加载它（没在运行就下次启动时）；带代码的在 设置 → 插件 里信任一次，之后改这个目录不用再确认。去掉：omem plugin unlink ${r.id}`);
    });
  plugin
    .command("unlink <id>")
    .description("去掉 plugin link 的链接（目录本身不动）")
    .action(async (id: string) => {
      const { unlinkPlugin } = await import("../plugins/catalog/links.ts");
      console.log(await unlinkPlugin(await open(), id) ? `已去掉 ${id} 的链接；目录没有动，运行中的 omem 会马上卸下它` : `${id} 不是链接的插件`);
    });
  plugin
    .command("remove <id>")
    .description("删除装进来的插件（自己放进数据目录的不删）；链接的插件只去掉链接")
    .action(async (id: string) => {
      const { removeInstalled } = await import("../plugins/install.ts");
      const { unlinkPlugin } = await import("../plugins/catalog/links.ts");
      const { setTrust } = await import("../plugins/trust.ts");
      const app = await open();
      if (await unlinkPlugin(app, id)) return console.log(`${id} 是链接的插件：已去掉链接，目录没有动`);
      await removeInstalled(app, id);
      setTrust(app, id, null);
      console.log(`已删除 ${id}；运行中的 omem 重启后不再加载它`);
    });
  for (const [name, on] of [["enable", true], ["disable", false]] as const)
    plugin
      .command(`${name} <id>`)
      .description(on ? "启用插件" : "停用插件：代码不加载，档案、页面和侧栏入口都不出现")
      .action(async (id: string) => {
        const { saveConfig } = await import("../../../core/config.ts");
        const app = await open();
        const disabled = new Set(app.config.plugins.disabled);
        if (on) disabled.delete(id);
        else disabled.add(id);
        app.config.plugins = { ...app.config.plugins, disabled: [...disabled] };
        await saveConfig(app.config, app.home);
        console.log(`已${on ? "启用" : "停用"} ${id}；运行中的 omem 重启后生效（设置 → 插件 里切换不用重启）`);
      });
}
