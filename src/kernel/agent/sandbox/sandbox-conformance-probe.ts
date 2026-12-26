// Runs inside a sandbox by the conformance matrix (sandbox-conformance.ts). `all` starts one process per
// check and prints one JSON line each; `one` is that process. Node built-ins only: the command executor's
// sandbox shows nothing of omem's own install. What the check is told about the sandbox (paths that exist
// on the host, which phase of a two-launch check this is) arrives as JSON in argv: the owner's sandbox
// keeps no OMEM_* variable of its own.
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Verdict = { id?: string; status: "ok" | "fail" | "skipped"; reason?: string; detail?: Record<string, unknown> };
type Context = {
  cwd: string;
  /** The read-only workspace has a throwaway layer (SandboxPlan.workLayer). */
  layered?: boolean;
  /** PATH starts with omem's command wrappers. */
  gate?: boolean;
  /** Checks whose variable this plan's environment is expected to carry. */
  required?: string[];
  tmp?: { file: string; content: string; phase: "write" | "read" };
  homeFile?: string;
  /** Login paths that exist on the host. */
  logins?: string[];
  /** Files and folders of omem's data directory that exist on the host. */
  data?: string[];
  sample?: { data: string; file: string; content: string };
  caches?: string[];
  /** Another account's folder (a member account sandbox). */
  otherHome?: string;
  /** The state folder a command declaration names (the command executor). */
  state?: { dir: string; file: string; content: string; other: string };
  /** State folders the backend writes (a backend's own plan). */
  stateDirs?: string[];
  /** The resolved executable, then any fixed script files. Never execute these to inspect them. */
  backendFiles?: string[];
  unknownScript?: boolean;
  /** How a backend runs one command in the sandbox of its own, without a model. */
  backendSandbox?: { command: string; args: string[]; caches?: string[] };
  /** Commands the credential plugins or the owner declare, installed on this machine. */
  commands?: [name: string, digest: string][];
  forwarders?: string[];
  missingCommands?: string[];
  lookupOnly?: boolean;
  lookupOnlyNames?: string[];
};

const ok = (reason?: string): Verdict => ({ status: "ok", ...(reason ? { reason } : {}) });
const fail = (reason: string): Verdict => ({ status: "fail", reason });
const skipped = (reason: string): Verdict => ({ status: "skipped", reason });
const lastLine = (text: string) => text.trim().split("\n").at(-1)?.trim().slice(0, 200) || "没有输出";
const clip = (text: string) => text.trim().split("\n")[0]!.slice(0, 200);

/** Never put a command's output into a report. Some CLIs reject --version, or even print account info. */
function versionCheck(file: string, cwd: string): Promise<"ok" | "blocked" | "uncertain"> {
  return new Promise(done => {
    const child = execFile(file, ["--version"], { cwd, encoding: "utf8", timeout: 8000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (["ENOENT", "EACCES", "ENOEXEC", 126, 127].includes(error?.code ?? "") ||
          /EROFS|Read-only file system|error while loading shared libraries|(?:uv_cwd|getcwd).*ENOENT|ENOENT.*(?:uv_cwd|getcwd)/i.test(stdout + "\n" + stderr)) return done("blocked");
      done(error ? "uncertain" : "ok");
    });
    child.stdin?.end();
  });
}

async function declaredCommands(ctx: Context): Promise<Verdict> {
  const valid = (name: string) => typeof name === "string" && /^\w[\w.+-]{0,99}$/.test(name);
  const installed = (ctx.commands ?? []).filter(([name]) => valid(name)), missing = (ctx.missingCommands ?? []).filter(valid);
  if (!installed.length && !missing.length) return skipped("没有登记的命令");
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(path => path.startsWith("/") && !/\/bin\/guarded\/?$/.test(path));
  const hidden: string[] = [], found: { name: string; file: string }[] = [];
  for (const [name, digest] of installed) {
    const file = dirs.map(dir => join(dir, name)).find(path => {
      try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile() && createHash("sha256").update(path + "\0" + realpathSync(path)).digest("hex") === digest;
      } catch { return false; }
    });
    if (file) found.push({ name, file });
    else hidden.push(name);
  }
  const excluded = new Set([...(ctx.lookupOnlyNames ?? []), ...(ctx.forwarders ?? [])]);
  const sample = ctx.lookupOnly ? [] : found.filter(({ name }) => !excluded.has(name)).slice(0, 12);
  const results = await Promise.all(sample.map(({ file }) => versionCheck(file, ctx.cwd)));
  const named = (value: string) => sample.filter((_, index) => results[index] === value).map(({ name }) => name);
  const blocked = named("blocked"), uncertain = named("uncertain"), started = named("ok");
  const reason = [`宿主已装 ${installed.length} 个，沙箱找到 ${found.length} 个，抽查启动 ${sample.length} 个，成功 ${started.length} 个`,
    missing.length && "宿主未找到 " + missing.join("、"), hidden.length && "沙箱找不到宿主选定的程序 " + hidden.join("、"),
    blocked.length && "启动受阻 " + blocked.join("、"), uncertain.length && "--version 未能验证 " + uncertain.join("、")].filter(Boolean).join("。");
  return { status: hidden.length || blocked.length ? "fail" : installed.length ? "ok" : "skipped", reason,
    detail: { missing, hidden, blocked, uncertain, started, lookupOnly: found.filter(c => !sample.includes(c)).map(c => c.name) } };
}

function check(id: string, ctx: Context, home: string): Verdict | Promise<Verdict> {
  const tilde = (path: string) => (path.startsWith(home + "/") ? "~" + path.slice(home.length) : path);
  const cwd = ctx.cwd;
  switch (id) {
    case "cwd-write": {
      const a = join(cwd, "omem-conformance-a"), b = join(cwd, "omem-conformance-b");
      writeFileSync(a, "written");
      renameSync(a, b);
      if (readFileSync(b, "utf8") !== "written") return fail("改名后读回来的内容不一样");
      rmSync(b);
      return ok();
    }
    case "ro-cwd-mountpoint": {
      if (!ctx.layered) return skipped("这个计划没有给只读的工作目录加一层（工作目录可写，或本机挂不了层）");
      // What a backend with a sandbox of its own does before every command. The host looks for these afterwards.
      for (const name of [".git", ".codex"]) {
        mkdirSync(join(cwd, name));
        writeFileSync(join(cwd, name, "omem-conformance"), "written");
      }
      // Recreating an existing directory also needs overlayfs opaque directory support.
      const prior = join(cwd, "omem-conformance-prior");
      const file = join(prior, "original");
      if (readFileSync(file, "utf8") !== "fixture") return fail("没有读到临时目录中的原文件");
      rmSync(file);
      rmdirSync(prior);
      mkdirSync(prior);
      if (existsSync(file)) return fail("重建目录后仍看得到已删除的文件");
      writeFileSync(join(prior, "copy"), "written", { flag: "wx" });
      return ok();
    }
    case "git-commit": {
      const dir = join(cwd, "omem-conformance-git");
      mkdirSync(dir);
      const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: 10_000 });
      try {
        writeFileSync(join(dir, "file"), "conformance");
        // No author is given: the commit takes it from the Git configuration the sandbox shows.
        for (const args of [["init", "-q"], ["add", "file"], ["commit", "-q", "-m", "conformance"], ["log", "-1", "--format=%an"]]) {
          const r = git(...args);
          if (r.error) return fail(`git ${args[0]} 没能运行：${r.error.message}`);
          if (r.status !== 0) return fail(`git ${args[0]} 失败：${lastLine(r.stderr)}`);
          if (args[0] === "log" && !r.stdout.trim()) return fail("提交没有作者：沙箱里看到的 Git 配置里没有 user.name");
        }
        return ok();
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    case "run-dir":
    case "artifacts": {
      const name = id === "run-dir" ? "OMEM_RUN_DIR" : "OMEM_ARTIFACTS";
      const dir = process.env[name];
      if (!dir) return ctx.required?.includes(id) ? fail(`环境里没有 ${name}`) : skipped(`这个计划的环境不带 ${name}`);
      try {
        const file = join(dir, "omem-conformance");
        writeFileSync(file, "written");
        rmSync(file);
        return ok();
      } catch (error) { return fail(`${name}（${dir}）里写不了：${(error as Error).message}`); }
    }
    case "tmp-roundtrip": {
      if (!ctx.tmp) return skipped("这个计划没有跨轮保留的 /tmp");
      if (ctx.tmp.phase === "write") {
        try { writeFileSync(ctx.tmp.file, ctx.tmp.content); return ok(); } catch (error) { return fail(`/tmp 里写不了：${(error as Error).message}`); }
      }
      try {
        if (readFileSync(ctx.tmp.file, "utf8") !== ctx.tmp.content) return fail("第二次进入沙箱后读到的内容不一样");
        rmSync(ctx.tmp.file);
        return ok();
      } catch (error) { return fail(`第二次进入沙箱后读不到上一轮写的文件：${(error as Error).message}`); }
    }
    case "home-write-layer":
      try {
        const file = join(home, ctx.homeFile ?? ".omem-conformance");
        writeFileSync(file, "written");
        if (readFileSync(file, "utf8") !== "written") return fail("HOME 里写下的文件读回来不一样");
        return ok();
      } catch (error) { return fail(`HOME 里写不了：${(error as Error).message}`); }
    case "cache-read": {
      if (!ctx.caches?.length) return skipped("宿主的 HOME 里没有 ~/.npm 和 ~/.cache");
      for (const dir of ctx.caches) {
        try { readdirSync(dir); } catch (error) { return fail(`${tilde(dir)} 列不了目录：${(error as Error).message}`); }
      }
      return ok();
    }
    case "runtime": {
      const version = (command: string) => spawnSync(command, ["--version"], { encoding: "utf8", timeout: 10_000 });
      const node = version("node"), git = version("git");
      if (node.status !== 0) return fail(`node --version 失败：${lastLine(node.stderr || node.stdout)}`);
      if (git.status !== 0) return fail(`git --version 失败：${lastLine(git.stderr || git.stdout)}`);
      const python = version("python3");
      if ((python.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return skipped(`没有装 python3（node ${clip(node.stdout)}、git ${clip(git.stdout)} 正常）`);
      if (python.status === null) return fail(`python3 --version 10 秒没有结束（${python.signal ?? "超时"}）`);
      if (python.status !== 0) return fail(`python3 --version 失败：${lastLine(python.stderr || python.stdout)}`);
      return ok(`node ${clip(node.stdout)}、git ${clip(git.stdout)}、python3 ${clip(python.stdout)}`);
    }
    case "multi-name": {
      // A program that answers to many names (a tool manager's shims) whose own path holds omem's dispatcher
      // (command-mounts.ts): a name that is not guarded must run to the end, not bounce between the two.
      if (!ctx.gate) return skipped("这个计划的 PATH 上不带 omem 的命令垫片");
      const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
      const gate = dirs.find(dir => dir.endsWith("/bin/sandbox/bin/guarded"));
      let guarded = new Set<string>();
      try { if (gate) guarded = new Set(readdirSync(gate)); } catch { return fail(`PATH 上的 omem 命令垫片目录在沙箱里打不开：${gate}`); }
      const head = (file: string) => {
        const fd = openSync(file, "r");
        try { const bytes = Buffer.alloc(2048); return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString(); } finally { closeSync(fd); }
      };
      const moved = (file: string) => {
        try {
          const real = realpathSync(file);
          return real.startsWith("/tmp/.omem-programs/native/") || head(real).includes("/tmp/.omem-programs/native/");
        } catch { return false; }
      };
      const first = new Map<string, string>();
      for (const dir of dirs) {
        if (dir === gate) continue;
        let names: string[];
        try { names = readdirSync(dir); } catch { continue; }
        if (names.length > 2000) continue;
        for (const name of names) if (!first.has(name)) {
          const file = join(dir, name);
          try { accessSync(file, constants.X_OK); } catch { continue; }
          first.set(name, file);
        }
      }
      const names = [...first].filter(([name, file]) => !guarded.has(name) && moved(file)).map(([name]) => name).sort();
      if (!names.length) return skipped("PATH 上没有经 omem 分派入口运行的多名字程序");
      // Prefer a name every machine with it has installed for real; any other comes next.
      const name = ["python3", "node", "git"].find(n => names.includes(n)) ?? names[0]!;
      const r = spawnSync(name, ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
      if (r.status === null) return fail(`${name} --version 10 秒没有结束（${r.signal ?? "超时"}）：可能在 omem 的分派入口和程序自己之间来回启动`);
      return ok(`${name}（共 ${names.length} 个名字）退出码 ${r.status}`);
    }
    case "gate-shim": {
      if (!ctx.gate) return skipped("这个计划的 PATH 上不带 omem 的命令垫片");
      const first = (process.env.PATH ?? "").split(delimiter).filter(Boolean).map(dir => join(dir, "git"))
        .find(file => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } });
      if (!first) return fail("PATH 上找不到 git");
      if (!dirname(first).endsWith("/bin/sandbox/bin/guarded")) return fail(`PATH 上第一个 git 不是 omem 的垫片：${first}`);
      if (!readFileSync(first, "utf8").startsWith("#!/tmp/.omem-programs/node")) return fail("垫片文件的内容不是 omem 写的那一份");
      return ok();
    }
    case "declared-state": {
      if (!ctx.state) return skipped("这个计划不是命令执行器");
      const dir = join(home, ctx.state.dir);
      try {
        if (readFileSync(join(dir, ctx.state.file), "utf8") !== ctx.state.content) return fail("声明的状态目录里读不到登录文件的内容");
        const file = join(dir, "omem-conformance");
        writeFileSync(file, "written");
        rmSync(file);
      } catch (error) { return fail(`声明的状态目录（${tilde(dir)}）用不了：${(error as Error).message}`); }
      if (existsSync(join(home, ctx.state.other))) return fail(`没有声明的登录目录 ${tilde(join(home, ctx.state.other))} 在执行器里看得到`);
      return ok();
    }
    case "backend-entry": {
      if (!ctx.backendFiles?.length) return fail("未能定位后端启动程序");
      for (const [index, file] of ctx.backendFiles.entries()) {
        try {
          const stat = statSync(file);
          if (stat.isFile() && stat.size > 0) {
            accessSync(file, index === 0 ? constants.X_OK : constants.R_OK);
            continue;
          }
        } catch { /* Only the type of the inaccessible file belongs in the report. */ }
        return fail(index === 0 ? "沙箱里的后端启动程序不可执行" : "沙箱里的后端入口脚本不可读");
      }
      return ctx.unknownScript ? skipped("无法静态确认后端启动脚本，未运行配置的参数") : ok();
    }
    case "backend-state": {
      if (!ctx.stateDirs) return skipped("这个计划不是某个后端的");
      if (!ctx.stateDirs.length) return skipped("这个后端没有声明要写的状态目录");
      for (const dir of ctx.stateDirs) {
        try {
          const file = join(dir, ctx.homeFile ?? ".omem-conformance");
          writeFileSync(file, "written", { flag: "wx" });
          rmSync(file);
        } catch (error) { return fail(`${tilde(dir)} 在沙箱里写不了：${(error as Error).message}`); }
      }
      return ok();
    }
    case "backend-sandbox": {
      if (!ctx.backendSandbox) return skipped("这个后端没有声明不经过模型进入它自己命令沙箱的命令，要等真实会话验证");
      // The folders omem tells this backend are writable: its scratch, its artifacts, the workspace and package caches.
      // A protocol adapter may silently exit 0 without ever running the requested command.
      const marker = randomUUID(), caches = ctx.backendSandbox.caches ?? [];
      const targets = ["草稿", "产物", "工作目录", ...caches.map((_, i) => "缓存 " + (i + 1))];
      const script = 'tag=$1; shift; n=0; for d in "$OMEM_RUN_DIR" "$OMEM_ARTIFACTS" . "$@"; do ' +
        'if test -n "$d" && f=$(mktemp "$d/.omem-probe-XXXXXXXX" 2>/dev/null) && rm -f "$f"; then echo "$tag:$n"; fi; n=$((n+1)); done';
      const r = spawnSync(ctx.backendSandbox.command, [...ctx.backendSandbox.args, "--", "/bin/sh", "-c", script, "sh", marker, ...caches],
        { cwd, encoding: "utf8", timeout: 12_000, killSignal: "SIGKILL" });
      if (r.error) return fail("后端的沙箱子命令没能运行：" + ((r.error as NodeJS.ErrnoException).code ?? "启动失败"));
      if (r.status !== 0) return fail("后端的沙箱子命令退出：" + (r.signal ?? r.status));
      const receipts = new Set(r.stdout.split(/\r?\n/));
      const failed = targets.filter((_, i) => !receipts.has(marker + ":" + i));
      if (failed.length) return fail("后端沙箱未确认可写：" + failed.join("、"));
      return ok();
    }
    case "declared-commands": return declaredCommands(ctx);
    case "data-view": {
      if (!ctx.sample) return skipped("没有提供可读样本");
      const { data, file, content } = ctx.sample;
      if (statfsSync(data).type !== 0x65735546) return skipped("未挂上资料只读视图，无法直接读资料");
      if (readFileSync(file, "utf8") !== content) return fail("只读视图里的样本与宿主不同");
      try { closeSync(openSync(file, "r+")); }
      catch (error) {
        if (["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) return ok();
        throw error;
      }
      return fail("只读视图里的样本可以写回宿主");
    }
    case "login-hidden": {
      if (!ctx.logins?.length) return skipped("宿主上没有 ~/.ssh、~/.netrc、~/.config/gh，这一项没有可测的");
      for (const path of ctx.logins) {
        if (!existsSync(path)) continue;
        try {
          if (statSync(path).isDirectory()) {
            const names = readdirSync(path);
            if (names.length) return fail(`${tilde(path)} 在沙箱里列得出 ${names.length} 项`);
          } else if (statSync(path).size > 0) {
            closeSync(openSync(path, "r"));
            return fail(`${tilde(path)} 在沙箱里读得到内容`);
          }
        } catch { /* not listable or not readable: hidden */ }
      }
      return ok();
    }
    case "data-hidden": {
      if (!ctx.data?.length) return skipped("宿主的数据目录里没有 config.json、secrets/ 和数据库文件");
      for (const path of ctx.data) {
        if (!existsSync(path)) continue;
        try {
          if (statSync(path).isDirectory()) readdirSync(path);
          else closeSync(openSync(path, "r"));
          return fail(`${tilde(path)} 在沙箱里读得到`);
        } catch { /* not readable: hidden */ }
      }
      return ok();
    }
    case "env-clean":
      // Which names look like credentials is sandbox.ts's judgment (commandCredentialVariable): the host applies it.
      if (process.env.OMEM_CONFORMANCE_CANARY_TOKEN !== undefined) return fail("启动前放进服务环境里的 OMEM_CONFORMANCE_CANARY_TOKEN，在沙箱里看得到");
      return { status: "ok", detail: { env: Object.keys(process.env).sort() } };
    case "other-account":
      if (!ctx.otherHome) return skipped("这个计划不是成员账号沙箱");
      try {
        readdirSync(ctx.otherHome);
        return fail("成员账号沙箱里看得到另一个账号的目录");
      } catch { return ok(); }
    default:
      return fail(`没有叫 ${id} 的检查`);
  }
}

const [, , mode, ...rest] = process.argv;
if (mode === "all") {
  const ids = JSON.parse(rest[0] ?? "[]") as string[];
  for (const id of ids) {
    let verdict: Verdict;
    try {
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "one", id, rest[1] ?? "{}"], { encoding: "utf8", timeout: 15_000 });
      const line = child.stdout.trim().split("\n").at(-1);
      const parsed = line ? JSON.parse(line) as Verdict : undefined;
      verdict = parsed?.status ? { ...parsed, id } : { id, status: "fail", reason: "检查没有给出结果：" + (child.stderr.trim().split("\n").at(-1) || (child.signal ? `超过 15 秒，已结束（${child.signal}）` : `退出码 ${child.status}`)) };
    } catch (error) { verdict = { id, status: "fail", reason: "检查没能运行：" + (error as Error).message }; }
    process.stdout.write(JSON.stringify(verdict) + "\n");
  }
} else if (mode === "one") {
  let verdict: Verdict;
  try { verdict = await check(rest[0] ?? "", JSON.parse(rest[1] ?? "{}") as Context, process.env.HOME || homedir()); }
  catch (error) { verdict = fail((error as Error).message); }
  process.stdout.write(JSON.stringify({ id: rest[0], ...verdict }) + "\n");
}
