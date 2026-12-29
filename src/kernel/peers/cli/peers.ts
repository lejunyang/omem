import { hostAccount } from "../../identity/space-jobs.ts";
import { one, requireSqlite, run } from "../../../core/db.ts";
import { localStamp } from "../../../core/util.ts";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import { App } from "../../../core/app.ts";
import { ensurePersonalSpace } from "../../../core/spaces.ts";

export function peerCommands(program: Command, open: () => App | Promise<App>, runningServer: (app: App) => Promise<string | null>) {
  const peer = program.command("peer").description("设备：其他运行 omem 的机器（配对、诊断、拉取数据、远程执行检查命令）");
  peer.command("mode [mode]")
    .description("查看或设置本机用途（full 完整、backup 仅备份、relay 纯中继），重启服务生效")
    .action(async (mode?: string) => {
      if (mode !== undefined && mode !== "full" && mode !== "backup" && mode !== "relay") throw new Error("用途可选 full、backup 或 relay");
      const { editConfigDocument, loadConfig, omemHome } = await import("../../../core/config.ts");
      const config = loadConfig();
      if (mode === undefined) return console.log(config.node.mode ?? "full");
      await editConfigDocument(omemHome(), raw => {
        const node = (raw.node ?? {}) as Record<string, unknown>;
        raw.node = { ...node, mode };
        return { changed: node.mode !== mode, result: undefined };
      });
      console.log(`已设置为 ${mode}，运行 omem service restart 生效`);
    });
  peer
    .command("pull <host>")
    .description("拉取另一台机器的数据（已配对设备走加密连接，其他走 SSH）：数据库总会拉，知识库、附件、代码仓库、编码工作区可选；在终端里运行时逐项询问。默认合并，--overwrite 替换并备份")
    .option("--remote-home <dir>", "远端数据目录（SSH）", "~/.omem")
    .option("--only <parts>", "除数据库外拉哪些，逗号分隔：library（知识库）、files（附件，只拉缺的）、repos（代码仓库）、runs（编码工作区与运行产物）；给空字符串只拉数据库")
    .option("--to <dir>", "拉进哪个数据目录（默认当前数据目录；不存在会新建）")
    .option("-y, --yes", "不询问：没给 --only 时拉全部")
    .option("--overwrite", "替换本地业务数据、文件与托管仓库并备份（总是完整拉取）；本机配置、密钥、令牌和采集游标保留")
    .option("--dry-run", "只统计合并结果，不写入（附件只数缺多少）")
    .option("--full", "拉完整的数据库；默认从同一台机器再次拉取时，材料和运行事件只取上次成功之后变过的")
    .option("--memory-only", "本次拉取的密钥只放内存，退出进程后重新下载")
    .option("--prefer-remote", "知识库的页面两边都改过时用对方的版本，本机的另存为同名 .local.md（给别的设备做备份的目录用；默认保留本机的）")
    .option("--own", "连对方自己的凭据类型、判断方案改动和评测题也拿来，整份换成对方的（只给备份目录用，要和 --to 一起写）")
    .action(async (host: string, o) => {
      if (o.own && (!o.to || o.overwrite)) throw new Error("--own 要和 --to <备份目录> 一起用，不能和 --overwrite 一起用。");
      if (o.overwrite && o.dryRun) throw new Error("--overwrite 不能与 --dry-run 同时使用；预览合并时只加 --dry-run。");
      if (o.overwrite && o.only !== undefined) throw new Error("--overwrite 总是完整拉取，不能和 --only 一起用。");
      const { fetchPeer, fetchRemote, finishErasures, mergeLibrary, overwriteLocal, cleanupFetched, parseParts, PULL_PARTS, PULL_PART_LABELS, PULL_SQLITE_ONLY } = await import("../pull.ts");
      const { readManifest: readPullManifest } = await import("../pull-repos.ts");
      const log = (s: string) => console.error(s);
      const local = await open();
      const { findPeer, peerJson, syncPeer } = await import("../peers.ts");
      const isPeer = !!findPeer(local, host);
      if (isPeer) syncPeer(local, host);
      let parts = parseParts(o.only);
      let to = o.to ? resolve(o.to) : local.home;
      if (process.stdin.isTTY && o.only === undefined && !o.yes && !o.overwrite) {
        const { checkbox, confirm, input } = await import("@inquirer/prompts");
        // The other side's last storage scan, when it has one: roughly how big each part is.
        const sizes: Record<string, number> = {};
        if (isPeer) {
          try {
            const st = await peerJson<{ report?: { dirs: { name: string; bytes: number }[] } }>(local, host, "/api/storage", undefined, 10_000);
            for (const d of st.report?.dirs ?? []) sizes[d.name] = d.bytes;
          } catch { /* an older device, or no scan yet */ }
        }
        const size = (n?: number) => (n ? `，对方约 ${n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`}` : "");
        console.error(`数据库（材料、记忆、事项、会话、运行记录…）总会拉取并合并${size(sizes["omem.db"])}；其中的搜索索引和代码大纲不传，在本机重建。`);
        parts = await checkbox({
          message: "另外拉哪些？",
          choices: PULL_PARTS.map((p) => ({ value: p, name: PULL_PART_LABELS[p] + size(sizes[p]), checked: p !== "runs" })),
        });
        to = resolve(await input({ message: "拉进哪个数据目录", default: local.home }));
        const what = ["数据库", ...parts.map((p) => PULL_PART_LABELS[p].replace(/（.*/, ""))].join("、");
        if (!(await confirm({ message: `从 ${host} 拉取 ${what} 到 ${to}${o.dryRun ? "（预览）" : ""}？`, default: true }))) return;
      }
      if (o.own && resolve(to) === resolve(local.home)) throw new Error("--own 会把目录里原有的评测题和判断方案整份换掉，只能用在备份目录，不能是这台自己的数据目录。");
      const target = resolve(to) === resolve(local.home) ? local : await App.open(to);
      // Before fetching anything: only SQLite data directories can take a pull.
      requireSqlite(target.db, PULL_SQLITE_ONLY);
      if (target !== local) await ensurePersonalSpace(target);
      const targetService = await runningServer(target);
      if (targetService) {
        if (o.overwrite) throw new Error(`${target.home} 的服务正在运行；先 omem service stop（或停掉 omem serve）再覆盖。`);
        log("这个数据目录的服务正在运行：合并完成后同步上报授权。");
      }
      // Since the last pull from this machine that got through (the other side's clock, an hour of slack):
      // the sources and run events unchanged since then are already here.
      const sinceKey = `pull_since:${host}`;
      const last = !o.overwrite && !o.full ? (await one(target.db, "select value from kv where key = ?", sinceKey) as { value: string } | undefined)?.value : undefined;
      const since = last && !Number.isNaN(Date.parse(last)) ? new Date(Date.parse(last) - 3600_000).toISOString() : undefined;
      if (since) log(`上次从 ${host} 拉取成功是 ${new Date(last!).toLocaleString("zh-CN", { hour12: false })}：材料和运行事件只取那之后变过的（--full 拉完整的）。`);
      const fetchOpts = {
        selection: { parts: o.overwrite ? [...PULL_PARTS] : parts, strip: !o.overwrite, ...(since ? { since } : {}), ...(o.own ? { own: true } : {}) },
        log,
        dryRun: o.dryRun,
        destination: target.home,
        memoryOnly: !!o.memoryOnly,
        haveFile: (n: string) => existsSync(join(target.filesDir, n)),
      };
      // Paired devices use the authenticated channel. An unpaired host is an explicit SSH pull.
      const fetched = isPeer ? await fetchPeer(local, host, fetchOpts) : await fetchRemote(local, host, o.remoteHome, fetchOpts);
      try {
        if (o.overwrite) {
          target.db.close();
          const backup = await overwriteLocal(target.home, fetched);
          console.log(`已用 ${host} 的数据替换 ${target.home}。原数据在 ${backup}；配置、密钥、令牌和采集游标保留。任务规则和定时任务已停用，请按需启用。`);
          return;
        }
        const r = await mergeLibrary(target, fetched, { dryRun: o.dryRun, log, preferRemote: !!o.preferRemote, own: !!o.own });
        if (!o.dryRun) await finishErasures(target);
        if (!o.dryRun && targetService) {
          const response = await fetch(`${targetService}/api/plugins/telemetry/reload`, {
            method: "POST", headers: target.config.token ? { authorization: `Bearer ${target.config.token}` } : {},
            signal: AbortSignal.timeout(10_000),
          });
          if (!response.ok) throw new Error(`数据已合并，但服务未同步上报授权（HTTP ${response.status}）：重启服务后再继续使用内容上报。`);
        }
        const names: Record<string, string> = { spaces: "空间", sources: "材料", memories: "记忆", memory_folders: "记忆目录", items: "事项", item_events: "事项时间线", conversations: "会话", messages: "消息", runs: "运行", run_events: "运行事件", cards: "卡片", card_reviews: "复习记录", notifications: "通知", files: "材料文件" };
        for (const [k, v] of Object.entries(r))
          if (k !== "wiki" && "added" in v && (v.added || v.updated)) console.log(`${(names[k] ?? k).padEnd(8)} 新增 ${v.added}${v.updated ? `，更新 ${v.updated}` : ""}${v.kept ? `，保留本地 ${v.kept}` : ""}`);
        if (r.wiki?.conflicts.length) console.log(`知识库冲突 ${r.wiki.conflicts.length} 处：${o.preferRemote ? "用了对方的版本，本机的存为同名 .local.md" : "保留本地版本，远端版本存为同名 .remote.md"}：\n  ${r.wiki.conflicts.join("\n  ")}`);
        // What the next pull from here starts from: when this snapshot was taken, by the other side's clock.
        const taken = readPullManifest(fetched)?.takenAt;
        if (!o.dryRun && taken) await run(target.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", sinceKey, taken);
        const apart = r.wiki?.apart;
        console.log(o.dryRun ? "（预览，未写入）" : `合并完成（${target.home}）${apart ? "，但知识库没有合并" : ""}。新材料的向量会由服务在后台补齐。`);
        if (apart) {
          // Said last, and as a failure: a backup that goes on without its pages has to reach the owner (peer-backup.ts).
          const to = target === local ? "" : ` --to "${target.home}"`;
          console.error(apart.whose === "mine"
            ? `知识库没有合并：${host} 清理过知识库的历史（代号 ${apart.id}），这个数据目录还是清理之前的，合并会把清掉的内容带回来。换成新的：停掉这个数据目录的服务，运行 omem erase-history --from ${host}${to}，看过清单再加 --apply，然后重新拉取。自己还没同步的改动会带过去。`
            : `知识库没有合并：这个数据目录清理过知识库的历史（代号 ${apart.id}），${host} 还是清理之前的，合并会把清掉的内容带回来。在 ${host} 上从这台拉取一次，停掉服务，运行 omem erase-history --from <这台> --apply，然后重新拉取。`);
          process.exitCode = 1;
        }
      } finally {
        cleanupFetched(fetched);
      }
    });

  peer
    .command("backup [device]")
    .description("自动备份一台设备的数据到本机的一个目录：每 20 分钟看一眼到期的备份，那台设备连得上（直连或经别的设备）就拉取并合并，连不上下次再看。不带参数列出备份和状态。备份目录是一个普通的数据目录，omem --home <目录> serve --no-background 可以打开来看。需要本机的 omem 服务在运行（omem service start / enable）")
    .option("--to <dir>", "备份到哪个数据目录（不能是本机自己的数据目录；不存在会新建）")
    .option("--every <hours>", "隔多少小时拉一次（默认 12）", (v) => Number(v))
    .option("--at <HH:mm>", "每天这个时间拉一次（代替 --every；到点连不上，之后连上了再补）")
    .option("--only <parts>", "除数据库外拉哪些：library、files、repos、runs，逗号分隔（默认 library,files,repos）")
    .option("--now", "现在就拉一次（设备连不上时只记下）")
    .option("--remove", "不再备份这台设备（备份目录里的数据留着）")
    .action(async (device: string | undefined, o) => {
      const { listBackups, setBackup, removeBackup, runBackup } = await import("../peer-backup.ts");
      const app = await open();
      const show = async () => {
        const list = await listBackups(app);
        if (!list.length) return console.log("还没有设置备份。omem peer backup <设备> --to <目录>");
        for (const b of list)
          console.log(`${b.peer} → ${b.to}（${b.at ? `每天 ${b.at}` : `每 ${b.everyHours} 小时`}；数据库${b.parts.length ? `、${b.parts.join("、")}` : ""}）\n  ${b.okAt ? `上次成功 ${new Date(b.okAt).toLocaleString("zh-CN", { hour12: false })}：${b.summary}` : "还没有成功过"}${b.problem ? `\n  最近一次${b.away ? "没连上" : "出错"}（${b.triedAt ? new Date(b.triedAt).toLocaleString("zh-CN", { hour12: false }) : ""}）：${b.problem}` : ""}${b.paired ? "" : "\n  这台设备已不在配对列表里"}`);
      };
      if (!device) return show();
      if (o.remove) {
        await removeBackup(app, device);
        return console.log(`不再备份 ${device}。`);
      }
      if (o.to) {
        const b = await setBackup(app, { peer: device, to: o.to, everyHours: o.every, at: o.at, parts: o.only === undefined ? undefined : String(o.only).split(",").map((s) => s.trim()).filter(Boolean) });
        console.log(`已设置：${b.peer} → ${b.to}，${b.at ? `每天 ${b.at}` : `每 ${b.everyHours} 小时`}。本机服务运行时自动进行${(await (await import("../peers.ts")).serviceRunning(app)) ? "" : "；现在服务没在运行：omem service start（开机自启：omem service enable）"}。`);
      }
      if (o.now) {
        console.error(`正在看 ${device} 连不连得上并拉取…`);
        const r = await runBackup(app, device, { probeMs: 20_000 });
        console.log(r.ran && !r.problem ? `完成：${r.summary}` : r.away ? `没连上 ${device}：${r.problem}` : `没有成功：${r.problem ?? "另一次备份正在进行"}`);
        if (!r.ran || r.problem) process.exitCode = 1;
        return;
      }
      if (!o.to) await show();
    });

  peer
    .command("invite")
    .description("生成一次性配对码，十分钟内在另一台设备运行 omem peer add")
    .option("--url <url>", "对方访问本机 omem 的地址（默认列出本机所有网卡地址，对方自动挑能连上的）")
    .option("--label <name>", "给这个配对起个名字", "device")
    .action(async (o) => {
      const { invite, serviceRunning } = await import("../peers.ts");
      const app = await open();
      const r = await invite(app, { url: o.url, label: o.label, userId: (await hostAccount(app)).userId });
      console.log(`本机：${r.id}\n地址：${r.urls.join("  ") || "（无）"}\n\n十分钟内在另一台设备上运行一次：\n\n  omem peer add ${r.code}\n`);
      if (!o.url && !r.urls.length) console.log(`注意：配置里 host 是 ${app.config.host}，只有本机能访问。删掉这一项（默认监听所有网卡）或改成 "0.0.0.0" 后 omem service restart，再重新 invite。`);
      if (!(await serviceRunning(app))) console.log("注意：本机服务还没启动。运行 omem service start 后，对方才能添加。");
      console.log(`撤销：omem user revoke owner peer:${o.label}`);
    });
  peer
    .command("share <label>")
    .description("给另一台 omem 服务（别人的）一个十分钟内有效的一次性配对码：按空间授权检索、在线引用或同步，用它自己的服务账号")
    .requiredOption("--space <specs...>", "空间:模式[:内容]，如 project-a:query  handbook:sync:wiki,memory,doc（模式 query、cite（检索+引用，不保存原文）或 sync；内容 wiki、memory、doc、chat、web、note、code、source）")
    .option("--url <url>", "对方访问本机 omem 的地址")
    .action(async (label: string, o) => {
      const { shareInvite } = await import("../federation.ts");
      const shares = (o.space as string[]).map((spec) => {
        const [space, mode = "query", kinds] = spec.split(":");
        if (mode !== "query" && mode !== "cite" && mode !== "sync") throw new Error(`模式只能是 query、cite 或 sync：${spec}`);
        return { space, mode: mode as "query" | "cite" | "sync", kinds: kinds ? kinds.split(",") : undefined };
      });
      const r = await shareInvite(await open(), { label, shares, url: o.url });
      console.log(`服务账号：${r.userId}\n在对方的 omem 上运行：\n\n  omem peer add ${r.code}\n  omem peer subscribe <本机名> <空间> [--sync]\n\n撤销：设置 → 设备 → 对外共享`);
    });
  peer
    .command("subscribe <peer> <space>")
    .description("关注另一台 omem 服务共享过来的空间：检索时能查到它；--sync 把它定时同步到本机的只读镜像空间")
    .option("--sync", "同步到本机（对方要允许同步）")
    .option("--local <space>", "本机镜像空间的 id（默认 <设备>-<空间>）")
    .action(async (peerId: string, space: string, o) => {
      const { subscribe } = await import("../federation.ts");
      const { ensureSyncSchedule } = await import("../federation-http.ts");
      const app = await open();
      const s = await subscribe(app, { peer: peerId, remoteSpace: space, localSpace: o.local, mode: o.sync ? "sync" : "query" });
      if (s.mode === "sync") await ensureSyncSchedule(app);
      console.log(`已关注 ${peerId} 的 ${s.remoteName}（${s.mode === "sync" ? "同步" : s.mode === "cite" ? "检索+引用" : "只检索"}），本机空间 ${s.localSpace}${s.mode === "sync" ? "；omem peer sync 立即同步一次" : ""}`);
    });
  peer
    .command("subscriptions")
    .description("列出关注的其他服务的空间")
    .action(async () => {
      const { listSubscriptions } = await import("../federation.ts");
      for (const s of await listSubscriptions(await open())) console.log(`${s.id}  ${s.peer}:${s.remoteSpace} → ${s.localSpace}  ${s.mode}  ${s.syncedAt ? `同步于 ${localStamp(s.syncedAt)}` : ""}${s.error ? `  出错：${s.error}` : ""}`);
    });
  peer
    .command("sync [id]")
    .description("立即同步关注的空间（不给 id 就全部同步）")
    .action(async (id?: string) => {
      const { syncAll, syncSubscription } = await import("../federation.ts");
      const app = await open();
      console.log(JSON.stringify(id ? await syncSubscription(app, id) : await syncAll(app), null, 2));
    });
  peer
    .command("add <code>")
    .description("用配对码添加设备（重复 add 同一个设备会更新它）；--via 表示要经另一个设备转发才能访问")
    .option("--via <peer>", "经由哪个设备转发")
    .option("--url <url>", "覆盖配对码里的地址")
    .action(async (code: string, o) => {
      const { addPeer, probePeer } = await import("../peers.ts");
      const app = await open();
      const p = await addPeer(app, code, { via: o.via, url: o.url });
      try {
        const d = await probePeer(app, p.id, 20_000);
        console.log(`已添加设备 ${p.id}${p.via ? `（经 ${p.via}）` : `（${p.url}）`}，连接正常：${d.node} · ${d.version ?? "版本未知"}`);
      } catch (e) {
        console.log(`已添加设备 ${p.id}，但现在连不上：${(e as Error).message}\n对方上线后直接用即可，不用重新配对；地址变了用 omem peer url ${p.id} <新地址>。`);
      }
    });
  peer
    .command("name [id]")
    .description("查看或设置本机在设备中的名字（默认是主机名）")
    .action(async (id?: string) => {
      const { nodeId } = await import("../peers.ts");
      const { saveConfig } = await import("../../../core/config.ts");
      const app = await open();
      if (!id) return console.log(nodeId(app));
      const clean = id.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
      if (!clean) throw new Error("名字只能用字母、数字和连字符");
      app.config.node = { ...app.config.node, id: clean };
      await saveConfig(app.config, app.home);
      console.log(`本机名字：${clean}。服务在运行的话 omem service restart 后生效。`);
      console.log("已经和别的设备配对过的：它们那边还记着旧名字，照常可用；想统一就在本机重新 invite、对方重新 add（--via 的链路两端名字需一致）。");
    });
  peer
    .command("open <id>")
    .description("在本机打开设备的网页（经本机转发，--via 的设备也行；浏览器不用令牌）")
    .option("-p, --port <port>", "本机端口（默认 4318 起找空闲的）", (v) => Number(v))
    .option("--no-browser", "只打印地址，不打开浏览器")
    .action(async (id: string, o) => {
      const { openPeerUi } = await import("../peers.ts");
      const app = await open();
      let ui: Awaited<ReturnType<typeof openPeerUi>> | null = null;
      for (let p = o.port ?? 4318; !ui && p < (o.port ?? 4318) + 20; p++) ui = await openPeerUi(app, id, p).catch(() => null);
      if (!ui) throw new Error("找不到空闲端口，用 --port 指定");
      console.log(`${id} 的网页：${ui.url}\n（按 Ctrl+C 结束；请求经本机转发到 ${id}，只有本机能打开这个地址）`);
      if (o.browser) {
        const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", ui.url]] : process.platform === "darwin" ? ["open", [ui.url]] : ["xdg-open", [ui.url]];
        const { spawn } = await import("node:child_process");
        spawn(cmd[0] as string, cmd[1] as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
      }
      await new Promise(() => {});
    });
  peer
    .command("url <id> <url>")
    .description("设备换了地址、原来的都连不上时，指定新地址（不用重新配对）")
    .action(async (id: string, url: string) => {
      const { setPeerUrl } = await import("../peers.ts");
      console.log(`已更新：${setPeerUrl(await open(), id, url).url}`);
    });
  program
    .command("link")
    .description("从其他设备用浏览器打开本机网页的链接（带一个新令牌；本机打开不需要）")
    .option("--label <name>", "令牌标签", "web")
    .action(async (o) => {
      const { localUrls, serviceRunning } = await import("../peers.ts");
      const { createApiToken } = await import("../../../core/users.ts");
      const app = await open();
      const urls = localUrls(app);
      if (!urls.length) {
        console.log(`配置里 host 是 ${app.config.host}，只有本机能访问：直接打开 http://127.0.0.1:${app.config.port}。要从其他设备打开，删掉配置里的 host（默认监听所有网卡）后 omem service restart。`);
        return;
      }
      const t = await createApiToken(app, (await hostAccount(app)).userId, o.label);
      for (const u of urls) console.log(`${u}/?token=${t}`);
      console.log("\n任选一个对方能访问的地址；打开一次后令牌存在那个浏览器里，之后直接访问地址即可。");
      if (!(await serviceRunning(app))) console.log("注意：服务现在没在运行（omem service start）。");
    });
  peer
    .command("list")
    .description("已添加的设备")
    .action(async () => {
      const { listPeers, nodeId } = await import("../peers.ts");
      const app = await open();
      console.log(`本机：${nodeId(app)}`);
      for (const p of listPeers(app)) {
        const where = p.via ? `经 ${p.via}` : p.url || "只能等它反向连过来";
        const extra = [p.back ? "它会反向连过来" : "", p.serveBack ? "本机反向连它" : ""].filter(Boolean).join("，");
        console.log(`- ${p.id}  ${p.pin ? "加密" : "旧配对"}  ${where}${!p.via && (p.urls?.length ?? 0) > 1 ? `（备用 ${p.urls!.length - 1} 个地址）` : ""}${extra ? `  [${extra}]` : ""}  （${p.addedAt.slice(0, 10)} 添加）`);
      }
    });
  peer
    .command("back <id> [state]")
    .description("反向连接：本机主动连着这台设备，让它也能调用本机（它连不到本机时用，例如本机在 NAT 后面）；state 是 on / off，不写就看现状")
    .action(async (id: string, state?: string) => {
      const app = await open();
      if (state && !/^(on|off)$/.test(state)) throw new Error("state 只能是 on 或 off");
      const base = await runningServer(app);
      type View = { peers: { id: string; serving: { state: string; since: string | null; error: string | null } | null; incoming: { online: boolean } | null }[] };
      let view: View;
      if (base) {
        const headers: Record<string, string> = { "content-type": "application/json", ...(app.config.token ? { authorization: `Bearer ${app.config.token}` } : {}) };
        const res = state
          ? await fetch(`${base}/api/peers/${encodeURIComponent(id)}/back`, { method: "POST", headers, body: JSON.stringify({ on: state === "on" }) })
          : await fetch(`${base}/api/peers`, { headers });
        const body = (await res.json()) as View & { error?: string };
        if (!res.ok) throw new Error(body.error ?? res.statusText);
        view = body;
      } else {
        const { setServeBack, backState } = await import("../peer-back.ts");
        if (state) await setServeBack(app, id, state === "on");
        view = { peers: [{ id, ...backState(app, id) }] };
        if (state === "on") console.log("本机服务没有在运行：已记下，服务启动后开始连接。");
      }
      const p = view.peers.find((x) => x.id === id);
      if (!p) throw new Error(`没有名为 ${id} 的设备`);
      const label: Record<string, string> = { connected: "已连上", connecting: "正在连", waiting: "断开了，稍后重连", off: "还没开始（服务没运行）" };
      console.log(p.serving ? `本机反向连 ${id}：${label[p.serving.state] ?? p.serving.state}${p.serving.since ? `（${p.serving.since.slice(0, 16)} 起）` : ""}${p.serving.error ? `；上次出错：${p.serving.error}` : ""}` : `本机没有反向连 ${id}`);
      if (p.incoming) console.log(`${id} 反向连本机：${p.incoming.online ? "在线" : "没连着"}`);
    });
  peer
    .command("remove <id>")
    .description("移除设备：先请对方撤销给本机的令牌（对方在线且支持时），本机用它的 Agent 的配置一并删除")
    .action(async (id: string) => {
      const { removePeer } = await import("../peers.ts");
      const app = await open();
      const hadAgents = app.config.agents.profiles.some(p => p.peer?.id === id);
      const r = await removePeer(app, id);
      if (!r.removed && hadAgents) return console.log(`已清理设备 ${id} 留下的 Agent 配置。`);
      console.log(!r.removed ? `没有 ${id}` : r.revoked ? `已移除 ${id}，对方已撤销令牌` : `已移除 ${id}；对方没有确认撤销令牌，在那台机器上用 omem user tokens owner 查看、omem user revoke owner peer:<名字> 撤销`);
    });
  peer
    .command("acp <id> <agent>")
    .description("用设备上的 ACP Agent（在 stdio 上说 ACP，供 Agent 配置的 peer 字段使用；工具留在本机）")
    .action(async (id: string, agent: string) => {
      const { runAcpBridge } = await import("../peer-acp.ts");
      await runAcpBridge(await open(), id, agent).catch((e: Error) => {
        process.stderr.write(e.message + "\n");
        process.exit(1);
      });
    });
  peer
    .command("commands [id]")
    .description("设备（或本机）能执行的检查命令")
    .action(async (id?: string) => {
      if (!id) {
        const { peerCommands } = await import("../peer-exec.ts");
        for (const [k, c] of Object.entries(peerCommands)) console.log(`${k.padEnd(16)} ${c.description}`);
        return;
      }
      const { peerJson } = await import("../peers.ts");
      const r = await peerJson<Record<string, string>>(await open(), id, "/api/peer/commands");
      for (const [k, d] of Object.entries(r)) console.log(`${k.padEnd(16)} ${d}`);
    });
  peer
    .command("call <id> <command> [args]")
    .description("在设备上执行一条检查命令；args 是 JSON，如 '{\"lines\":100}'。id 写 local 表示本机")
    .action(async (id: string, command: string, args?: string) => {
      const parsed = args ? JSON.parse(args) : {};
      const app = await open();
      if (id === "local") {
        const { runPeerCommand } = await import("../peer-exec.ts");
        console.log(JSON.stringify(await runPeerCommand(app, command, parsed), null, 2));
        return;
      }
      const { peerJson } = await import("../peers.ts");
      const r = await peerJson<{ result: unknown }>(app, id, "/api/peer/exec", { command, args: parsed }, 15 * 60_000);
      const out = r.result as { text?: string };
      console.log(command === "logs" && typeof out?.text === "string" ? out.text : JSON.stringify(r.result, null, 2));
    });

  program
    .command("diag [peer]")
    .description("健康状态：本机，或某个设备")
    .action(async (peerId?: string) => {
      const app = await open();
      if (!peerId) {
        const { diag } = await import("../peer-exec.ts");
        console.log(JSON.stringify(await diag(app), null, 2));
        return;
      }
      const { peerJson } = await import("../peers.ts");
      console.log(JSON.stringify(await peerJson(app, peerId, "/api/diag"), null, 2));
    });
}
