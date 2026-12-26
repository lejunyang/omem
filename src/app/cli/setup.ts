import type { Command } from "commander";
import type { CliRuntime } from "./runtime.ts";

export function setupCommand(program: Command, { home, open }: CliRuntime) {
  program
    .command("setup [component]")
    .description("设置向导：Agent、向量模型、重排模型、文档解析、渠道、会话、定时任务。也可直接 setup embeddings | rerank | documents | desktop | device | emulator | ffmpeg | guard | shell-gate")
    .option("--model <id-or-dir>", "embeddings：模型 id、本地目录，或 bge-small-zh / bge-base-zh / bge-m3（经 osdk 下载）；rerank：模型 id 或本地目录（默认经 osdk 下载 bge-reranker-v2-m3）；guard：2b（默认）或 08b")
    .option("--confirm-rebuild <token>", "embeddings：确认上一次预览的索引重建")
    .option("--no-osdk", "不经 osdk，直接从 Hugging Face 下载")
    .option("--threads <n>", "rerank：每个进程的 onnxruntime 线程数，0 = 按进程数平分，最多 16")
    .option("--off", "rerank：关闭重排")
    .option("--concurrency <n>", "ffmpeg：同时压缩几个文件")
    .option("--auto <mode>", "ffmpeg：新下载的附件自动压缩，lossy | lossless | off")
    .option("--from <dir>", "emulator 从本机已有的 WasmDroid 发布目录导入页面和系统镜像")
    .option("--check", "shell-gate 检查启动文件，database 检查驱动、连接和表结构版本，emulator 校验已安装的镜像")
    .option("--install-driver", "database：安装/更新 PostgreSQL 或 MySQL 可选驱动依赖，不提问")
    .option("--backend <backend>", "database：sqlite | postgres | mysql")
    .option("--init", "database：在空的 PostgreSQL 或 MySQL 库里装 omem 的表（基线），记下结构版本")
    .option("--migrate", "database：把 PostgreSQL 或 MySQL 库的表结构升级到这一版 omem 需要的版本")
    .option("--import-sqlite [file]", "database：把 SQLite 库（默认数据目录的 omem.db）搬进刚 --init 的 PostgreSQL 库或空 MySQL 库并核对；中断后再运行接着搬")
    .option("--restart", "database：和 --import-sqlite 一起用，清掉上次没搬完的内容从头搬")
    .option("--switch", "database：和 --import-sqlite 一起用，核对通过后把 database.backend 改成目标后端")
    .option("--remove", "shell-gate：从启动文件里删掉 omem 写的那段")
    .action(async (component: string | undefined, o) => {
      if (component === "emulator") {
        const { setupEmulator } = await import("../../adapters/remote/emulator/release.ts");
        return setupEmulator(home(), o);
      }
      const { saveConfig, loadConfig } = await import("../../core/config.ts");
      const setup = await import("../../setup.ts");
      if (component === "database") {
        // Without opening the service's database: it may be the PostgreSQL database this sets up.
        const dir = home(), config = loadConfig(dir);
        const ready = await setup.setupDatabaseSection(config, dir, o);
        if (!o.check || o.installDriver || o.backend) await saveConfig(config, dir);
        if (!ready && (o.check || o.init || o.migrate)) process.exitCode = 1;
        return;
      }
      const app = await open();
      if (!component) {
        try {
          await setup.setupInteractive(app);
        } catch (e) {
          if ((e as Error).name === "ExitPromptError") return console.error("\n已退出，未保存的部分没有改动。");
          throw e;
        }
        return;
      }
      if (component === "embeddings") {
        const { embedPending, embedPendingMemories, embedPendingAsks, embedPendingFindings, embedPendingPages, embedPendingUses } = await import("../../context/search/vectors/embeddings.ts");
        const named = setup.EMBEDDINGS.find((e) => e.id === (o.model ?? "bge-small-zh"));
        let model = o.model ?? named!.repo;
        if (named) model = o.osdk !== false && setup.osdkAvailable() ? setup.osdkEmbedding(named) : named.repo;
        const embeddings = { ...app.config.embeddings, provider: "local" as const, model, family: named?.id === "bge-m3" ? "bge-m3" as const : named ? "bge-zh" as const : undefined };
        const { modelChange, replaceIndex } = await import("../../context/search/vectors/embedding-index.ts");
        const change = await modelChange(app, { ...app.config, embeddings });
        if (change && o.confirmRebuild !== change.token)
          return console.log(`将清除 ${change.clear} 个向量、重算 ${change.rebuild} 条。确认后用相同参数加 --confirm-rebuild ${change.token} 再运行。`);
        if (change) await replaceIndex(app, change.to);
        app.config.embeddings = embeddings;
        let n = 0;
        for (let k = await embedPending(app, 64); k; k = await embedPending(app, 64)) {
          n += k;
          process.stderr.write(`\r已生成 ${n} 个片段的向量…`);
        }
        while (await embedPendingMemories(app, 64)) {}
        while (await embedPendingAsks(app, 64)) {}
        while (await embedPendingPages(app)) {}
        while (await embedPendingUses(app, 64)) {}
        while (await embedPendingFindings(app, 64)) {}
        await saveConfig(app.config, app.home);
        // model-id-ok: 向量模型名，不是 Agent 的模型
        console.log(`\n向量检索已开启（${model}）。之后新增的材料由服务在后台补齐向量。`);
        return;
      }
      if (component === "rerank") {
        // Non-interactive: --off turns it off; otherwise the model comes from osdk (or --model / the hub) and reranking is on.
        if (o.off) {
          app.config.rerank.enabled = false;
          await saveConfig(app.config, app.home);
          return console.log("重排已关闭。");
        }
        const model = o.model ?? (o.osdk !== false && setup.osdkAvailable() ? setup.osdkReranker() : setup.RERANKER.repo);
        if (o.threads !== undefined) {
          const n = Number(o.threads);
          if (!Number.isInteger(n) || n < 0 || n > 256) throw new Error("--threads 要是 0 到 256 的整数（0 = 按进程数平分，最多 16）");
          app.config.rerank.threads = n;
        }
        app.config.rerank = { ...app.config.rerank, enabled: true, model };
        await saveConfig(app.config, app.home);
        // model-id-ok: 重排模型名，不是 Agent 的模型
        console.log(`重排已开启（${model}${app.config.rerank.threads ? `，${app.config.rerank.threads} 线程` : ""}）。下一次检索生效，不用重启服务。`);
        return;
      }
      if (component === "guard") {
        // The local decision model, installed without questions. Which model looks stays as set (设置 → 安全).
        app.config.guard = { ...app.config.guard, modelDir: setup.installJudge(o.model ?? "2b") };
        await saveConfig(app.config, app.home);
        if (!(await setup.tryJudge(app, app.config))) process.exitCode = 1;
        return console.log("本机模型装好了。要让检查用它：设置 → 安全 → 访客和外来内容检查，模型选“只用本机模型”。");
      }
      if (component === "documents" || component === "document-models") {
        if (!setup.osdkAvailable()) throw new Error("需要 osdk 来下载 Docling 模型；或运行 omem setup 选择 pdftotext / pandoc。");
        app.config.documents.doclingArtifacts = setup.prepareDoclingModels(app.home);
        app.config.documents.engines = ["docling", "pdftotext", "pandoc"];
        await saveConfig(app.config, app.home);
        console.log(`Docling 模型已就绪：${app.config.documents.doclingArtifacts}`);
        return;
      }
      if (component === "desktop" || component === "device") {
        const tool = component === "desktop" ? "aad" : "aactl";
        if (!setup.installRemoteControl(tool)) throw new Error(`没有装好 ${tool}`);
        console.log(setup.remoteControlStateLine(tool));
        const probe = component === "desktop" ? setup.probeDesktop() : null;
        if (probe) console.log([`环境检查：${probe.line}`, ...probe.notes.map((n) => `  · ${n}`)].join("\n"));
        return;
      }
      if (component === "shell-gate") {
        // Agent shells (bash -lc / zsh -lc …) re-read the owner's startup files; keep omem's command wrappers first there.
        if (process.platform === "win32") return console.log("Windows 不需要：命令垫片按 PATH 生效，没有登录 shell 的启动文件。");
        const { applyShellGate, gateFiles, probeShellGate } = await import("../../kernel/agent/commands/shell-gate.ts");
        const { gatePaths } = await import("../../kernel/agent/commands/command-gate.ts");
        const { homedir } = await import("node:os");
        const files = gateFiles(homedir());
        if (!files.length) return console.log("这台机器上没有找到 bash 或 zsh。");
        const word = { added: "已加上", updated: "已更新", unchanged: "已经有了", removed: "已删掉", absent: "没有这段" } as const;
        if (!o.check) for (const c of applyShellGate(homedir(), !o.remove, files)) console.log(`${word[c.action]}  ${c.file.replace(homedir(), "~")}（${c.why}）`);
        if (o.remove) return;
        const probes = probeShellGate(gatePaths(app.home).guarded, files);
        for (const p of probes) console.log(`${p.ok ? "✓" : "✗"} ${p.shell} ${p.mode}：PATH 第一项 ${p.first ? p.first.replace(homedir(), "~") : "（没读到）"}`);
        if (probes.some((p) => !p.ok)) {
          process.exitCode = 1;
          console.log(o.check ? "有 shell 会绕过 omem 的命令规则和录像。运行 omem setup shell-gate 写入启动文件。" : "写入后仍有 shell 没把 omem 的命令垫片放在最前：检查对应启动文件末尾是否还有别的 PATH 改动。");
        } else console.log("Agent 起的 bash、zsh 都会先找到 omem 的命令垫片。普通终端不受影响。");
        return;
      }
      if (component === "ffmpeg") {
        // Non-interactive: install ffmpeg through osdk for compressing stored media (settings → 占用).
        if (!setup.installFfmpeg()) throw new Error("没有装好 ffmpeg");
        console.log(setup.ffmpegStateLine());
        const media = app.config.media;
        if (o.concurrency) {
          const n = Number(o.concurrency);
          if (!Number.isInteger(n) || n < 1 || n > 64) throw new Error("--concurrency 要是 1 到 64 的整数");
          media.concurrency = n;
        }
        if (o.auto) {
          if (!["lossy", "lossless", "off"].includes(o.auto)) throw new Error("--auto 只能是 lossy、lossless 或 off");
          media.auto.enabled = o.auto !== "off";
          if (o.auto !== "off") media.auto.mode = o.auto;
        }
        if (o.concurrency || o.auto) await saveConfig(app.config, app.home);
        console.log(`同时压缩 ${media.concurrency} 个；新下载的附件${media.auto.enabled ? `自动${media.auto.mode === "lossy" ? "有损" : "无损"}压缩（${media.auto.deleteOriginals ? "删除" : "保留"}原文件）` : "不自动压缩"}`);
        return;
      }
      throw new Error("用法：omem setup（交互式）| omem setup embeddings [--model …] | omem setup rerank [--model …] [--threads n] [--off] | omem setup guard [--model 2b|08b] | omem setup documents | omem setup desktop | omem setup device | omem setup emulator [--from <dir> | --check] | omem setup ffmpeg | omem setup shell-gate [--check] [--remove]");
    });
}
