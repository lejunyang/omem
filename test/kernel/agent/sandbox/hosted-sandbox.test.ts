import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { claimHost, hostDir, hostedSandboxRoot, hostPlan, HostedChild, recordHost, sweepAgentHosts } from "../../../../src/kernel/agent/host/hosted.ts";
import { ownRun } from "../../../../src/kernel/agent/run/own-run.ts";
import { issueToolToken, revokeToolToken, toolContextForToken } from "../../../../src/kernel/tools/tokens.ts";
import { hostAccount } from "../../../../src/kernel/identity/space-jobs.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { openHomeLayer } from "../../../../src/kernel/agent/sandbox/sandbox-home.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, run as dbRun } from "../../../../src/core/db.ts";
import { keepAccessSocket } from "../../../../src/kernel/agent/sandbox/asset-access.ts";
import { testApp } from "../../../helpers.ts";

const wait = (check: () => unknown) => vi.waitFor(check, { interval: 30, timeout: 10000 });
const mounted = (dir: string) => readFileSync("/proc/self/mountinfo", "utf8").split("\n").some(line => line.split(" ")[4] === dir);

// The last case keeps the data directory inside HOME (a common install): the views must then stay out of HOME,
// or the next sandbox cannot mount HOME as an overlay.
for (const [ending, inside] of [["接回后退出", false], ["断线期间退出", false], ["宿主被强杀", false], ["撤销挂载", false], ["接回后退出", true]] as const) {
  it.skipIf(process.platform !== "linux" || !sandboxSupport().ok || !existsSync("/dev/fuse"))("真实托管沙箱：" + ending + (inside ? "（数据目录在 HOME 里）" : ""), async ctx => {
    const root = mkdtempSync(join(tmpdir(), "hosted-sandbox-"));
    const home = join(root, "home"), cwd = join(root, "work");
    mkdirSync(home);
    mkdirSync(cwd);
    vi.stubEnv("HOME", home);
    const first = await testApp(inside ? join(home, ".omem") : join(root, "data"));
    let second: typeof first | undefined;
    const profile = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
    first.config.agents.restartHold.enabled = true;
    first.config.agents.ownSandbox.mode = "require";
    const run = await createRun(first, { userId: "owner", kind: "code", spaceId: "personal", title: "沙箱交接" });
    const slot = { runId: run.id, slot: "fixture" };
    const { box, note } = await ownRun(first, profile, cwd, false, run.id);
    const host = hostPlan(first, profile, { host: slot, ownSandbox: box })!;
    const { userId } = await hostAccount(first);
    const token = (rw: string[]) => issueToolToken({ actor: "agent", userId, commandHomeUser: userId,
      commandSandbox: { profile, own: box, workspace: { rw, ro: [] } }, runId: run.id, spaceId: "personal", tools: new Set(), spaces: [] });
    const previous = token([cwd]);
    host.token = previous;
    let current: string | undefined;
    const dir = join(hostedSandboxRoot(first.home), host.id + ".sandbox");
    expect(dir.startsWith(home + "/")).toBe(false);
    if (!inside) expect(dir.startsWith(hostDir(first.home))).toBe(true);
    const view = join(dir, "data-view");
    const filename = "0123456789abcdef.txt";
    mkdirSync(join(first.home, "files"), { recursive: true });
    const source = join(first.home, "files", filename);
    writeFileSync(source, "来自数据视图");
    // Asked for after the restart, and answered by the omem that came back.
    const report = join(first.home, "artifacts", "report", "sample.txt");
    mkdirSync(join(report, ".."), { recursive: true });
    writeFileSync(report, "报告");
    await dbRun(first.db, "insert into run_artifacts(id,key,run_id,space_id,name,kind,entry,source,created_at) values('report','test',?,'personal','sample.txt','text','sample.txt','check','0')", run.id);
    let child: HostedChild | undefined;
    let attached: HostedChild | undefined;
    try {
      ctx.skip(!box?.homeStore, note);
      // A stand-in for one ACP turn. Only files in its writable workspace control progress.
      child = launch("/bin/sh", ["-ec", `
        read -r prompt
        touch ready
        while test ! -f go; do sleep 0.05; done
        cat "$1" > "$HOME/copied"
        cat "$2" > report
        touch wrote
        while test ! -f end; do sleep 0.05; done
        echo '{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}'
      `, "sh", source, report], { cwd, ownSandbox: box, host }) as unknown as HostedChild;
      await child.ready;
      await recordHost(first, child, slot, { profileId: profile.id, token: previous, cwd, sessionId: "fixture", agent: "sh", caps: {}, system: false, resumed: false });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "fixture" } }) + "\n");
      await wait(() => expect(existsSync(join(cwd, "ready"))).toBe(true));
      const layer = JSON.parse(readFileSync(join(dir, "layer.json"), "utf8")).run as string;
      expect(Number(readFileSync(join(layer, "pid"), "utf8"))).toBe(child.hostPid);
      expect(mounted(view)).toBe(true);
      // Another sandbox starts while this one's views are mounted.
      const beside = launch("/bin/sh", ["-ec", 'echo ok > "$HOME/beside"'], { cwd, ownSandbox: box });
      let besideErr = ""; beside.stderr.on("data", b => besideErr += b);
      expect((await once(beside, "close"))[0], besideErr).toBe(0);
      child.detach();
      await revokeToolToken(previous);
      first.db.close();

      const other = openHomeLayer(box!.homeStore!, [], []);
      writeFileSync(join(other.overlay.upper, "sibling"), "另一个运行");
      other.close();
      second = await testApp(first.home);
      await keepAccessSocket(second);
      await sweepAgentHosts(second);
      expect(existsSync(layer)).toBe(true);
      expect(mounted(view)).toBe(true);
      writeFileSync(join(cwd, "go"), "");
      await wait(() => expect(existsSync(join(cwd, "wrote"))).toBe(true));
      expect(readFileSync(join(layer, "upper", "copied"), "utf8")).toBe("来自数据视图");
      expect(readFileSync(join(cwd, "report"), "utf8")).toBe("报告");

      if (ending === "宿主被强杀") {
        process.kill(child.hostPid!, "SIGKILL");
        await wait(() => expect(existsSync("/proc/" + child!.hostPid)).toBe(false));
        await sweepAgentHosts(second);
      } else if (ending === "接回后退出") {
        current = token([cwd]);
        attached = (await claimHost(second, slot, profile.id, cwd, current))?.child;
        expect(await toolContextForToken(second, previous)).toBeTruthy();
        expect(attached?.hostPid).toBe(child.hostPid);
        expect(attached?.pid).toBe(child.pid);
        const done = once(attached!, "exit");
        attached!.stdin.write('{"jsonrpc":"2.0","id":2,"method":"_omem/await_turn"}\n');
        writeFileSync(join(cwd, "end"), "");
        expect((await done)[0]).toBe(0);
      } else if (ending === "撤销挂载") {
        current = token([]);
        await expect(claimHost(second, slot, profile.id, cwd, current)).rejects.toThrow("沙箱权限");
        expect(await toolContextForToken(second, previous)).toBeNull();
        expect(await all(second.db, "select id from agent_hosts")).toEqual([]);
        await wait(() => expect(existsSync(dir)).toBe(false));
        return;
      } else {
        writeFileSync(join(cwd, "end"), "");
        await wait(() => expect(existsSync(dir)).toBe(false));
        await wait(() => expect(existsSync("/proc/" + child!.hostPid)).toBe(false));
        await sweepAgentHosts(second);
      }
      expect(mounted(view)).toBe(false);
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(layer)).toBe(false);
      expect(existsSync(join(home, "copied"))).toBe(false);
      const expected = ending === "宿主被强杀" ? 'test ! -e "$HOME/copied"' : 'test "$(cat "$HOME/copied")" = 来自数据视图';
      const next = launch("/bin/sh", ["-ec", 'test -f "$HOME/sibling"; ' + expected], { cwd, ownSandbox: box });
      expect((await once(next, "close"))[0]).toBe(0);
      if (ending !== "宿主被强杀") {
        await wait(async () => expect(await all(second!.db, "select data from run_events where run_id = ? and type = 'status'", run.id))
          .toContainEqual({ data: JSON.stringify({ text: "同一会话有并发 HOME 修改，重叠路径采用后结束运行的改动。" }) }));
      }
    } finally {
      if (current) await revokeToolToken(current);
      await revokeToolToken(previous);
      writeFileSync(join(cwd, "go"), "");
      writeFileSync(join(cwd, "end"), "");
      attached?.hostedStop();
      child?.hostedStop();
      try {
        await wait(() => expect(child?.hostPid && existsSync("/proc/" + child.hostPid)).toBeFalsy());
        if (second) await sweepAgentHosts(second);
      } finally {
        if (first.db.isOpen) first.db.close();
        second?.db.close();
        vi.unstubAllEnvs();
        if (!mounted(view)) rmSync(root, { recursive: true, force: true });
      }
    }
  }, 45000);
}
