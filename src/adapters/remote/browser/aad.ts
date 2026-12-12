import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { toolCommand } from "../../../core/tools.ts";
import { HttpError } from "../../../core/util.ts";

/**
 * The processes of ai-auto-desktop (`aad`) that remote operation runs (docs/v2/adapters/remote.md): one-off
 * commands that answer JSON, long-lived ones (`assist`, `record`), and `aad mcp` spoken to over stdio.
 */

export type AssistProgram = "aad" | "aactl";

export function assistCommand(program: AssistProgram): string[] {
  const cmd = toolCommand(program);
  const [project, setup] = program === "aad" ? ["ai-auto-desktop", "desktop"] : ["ai-auto-android", "device"];
  if (!cmd) throw new HttpError(409, `这台机器没有装 ${project}（设置 → 设备 里安装，或 omem setup ${setup}）`);
  return cmd;
}

export const aadCommand = () => assistCommand("aad");

/** The JSON a one-off command printed (some answer `{status, data}`, some the value itself). */
export function aadJson(args: string[], timeoutMs = 60_000): any {
  const [bin, ...rest] = aadCommand();
  const r = spawnSync(bin, [...rest, ...args], { encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 64 << 20 });
  if (r.error) throw new HttpError(502, `aad ${args[0]} 没能运行：${r.error.message}`);
  let value: any;
  try {
    value = JSON.parse(r.stdout);
  } catch {
    throw new HttpError(502, `aad ${args[0]} 的输出不是 JSON：${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  }
  if (value?.status === "error") throw new HttpError(502, `aad ${args[0]}：${value.error?.message ?? "失败"}`);
  return value?.data ?? value;
}

/** A long-lived aad process, its standard input kept open (closing it is how `record` is stopped). */
export function spawnAad(args: string[], env?: NodeJS.ProcessEnv): ChildProcess {
  return spawnAssistProgram("aad", args, env);
}

export function spawnAssistProgram(program: AssistProgram, args: string[], env?: NodeJS.ProcessEnv): ChildProcess {
  const [bin, ...rest] = assistCommand(program);
  const proc = spawn(bin, [...rest, ...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(env ? { env } : {}) });
  // A program that cannot start emits "error" and no "exit": unhandled, it would end omem. Report it
  // the way an early exit is reported, so whoever waits on the process fails with the reason.
  let exited = false;
  proc.once("exit", () => (exited = true));
  proc.once("error", (e) => {
    proc.stderr?.emit("data", Buffer.from(`${program} 没能启动（${bin}）：${e.message}`));
    if (!exited) proc.emit("exit", null, null);
  });
  return proc;
}

/** The first line a process prints, as JSON (`aad assist` announces where it listens that way). */
export function firstJsonLine(proc: ChildProcess, timeoutMs: number, program: AssistProgram = "aad"): Promise<any> {
  return new Promise((ok, fail) => {
    let err = "";
    let output = "";
    proc.stderr?.on("data", (d) => (err = (err + d).slice(-2000)));
    const lines = createInterface({ input: proc.stdout! });
    const timer = setTimeout(() => done(new Error(`${program} 没有按时开始`)), timeoutMs);
    const done = (e: Error | null, value?: any) => {
      clearTimeout(timer);
      lines.removeAllListeners();
      lines.close();
      proc.stdout?.resume();
      proc.off("close", exited);
      if (e) fail(new HttpError(502, `${e.message}${err.trim() ? `：${err.trim().slice(-300)}` : ""}`));
      else ok(value);
    };
    const exited = (code: number | null) => done(new Error(`${program} 提前退出（${code}）`));
    proc.on("close", exited);
    lines.on("line", (line) => {
      // aactl's startup errors can be pretty-printed JSON spanning several lines.
      if (program === "aactl" && (output || line.trimStart().startsWith("{"))) output += line + "\n";
      if (output.length > 65_536) return done(new Error(`${program} 的启动公告过长`));
      try {
        const value = JSON.parse(output || line);
        if (program === "aactl" && value?.ok === false)
          return done(new Error(`aactl assist：${value.error?.message ?? "启动失败"}`));
        done(null, value);
      } catch {
        /* a progress line before the announcement */
      }
    });
  });
}

/** Everything a process printed on stdout once it exits, as JSON (`aad record` answers when stopped). */
export function finalJson(proc: ChildProcess, timeoutMs: number): Promise<any> {
  return new Promise((ok, fail) => {
    let out = "";
    let err = "";
    proc.stdout?.on("data", (d) => (out += d));
    proc.stderr?.on("data", (d) => (err = (err + d).slice(-2000)));
    const timer = setTimeout(() => {
      proc.kill();
      fail(new HttpError(504, "aad 没有按时结束"));
    }, timeoutMs);
    proc.on("exit", () => {
      clearTimeout(timer);
      try {
        const value = JSON.parse(out);
        if (value?.status === "error") return fail(new HttpError(502, value.error?.message ?? "aad 失败"));
        ok(value?.data ?? value);
      } catch {
        fail(new HttpError(502, `aad 的输出不是 JSON：${(err || out).trim().slice(-300)}`));
      }
    });
  });
}

/** One `aad mcp` process spoken to over stdio: tool calls in, their JSON results out. */
export class AadMcp {
  readonly proc: ChildProcess;
  private next = 1;
  private waiting = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  private err = "";
  private closing?: Promise<void>;
  /** Why the process is no longer there: a request after that fails at once instead of waiting. */
  private gone: Error | null = null;

  /** `env`: what the browsers it opens inherit (remote/browser-guard.ts for a guarded one). */
  constructor(args: string[], env?: NodeJS.ProcessEnv) {
    this.proc = spawnAad(["mcp", ...args], env);
    this.proc.stderr?.on("data", (d) => (this.err = (this.err + d).slice(-2000)));
    createInterface({ input: this.proc.stdout! }).on("line", (line) => {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.error) w.fail(new HttpError(502, `aad mcp：${msg.error.message}`));
      else w.ok(msg.result);
    });
    this.proc.on("exit", (code) => {
      this.gone = new HttpError(502, `aad mcp 退出了（${code}）${this.err.trim() ? `：${this.err.trim().slice(-300)}` : ""}`);
      for (const w of this.waiting.values()) w.fail(this.gone);
      this.waiting.clear();
    });
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<any> {
    const id = this.next++;
    if (this.gone) return Promise.reject(this.gone);
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        fail(new HttpError(504, `aad mcp 的 ${method} 超时`));
      }, timeoutMs);
      this.waiting.set(id, { ok: (v) => (clearTimeout(timer), ok(v)), fail: (e) => (clearTimeout(timer), fail(e)) });
      this.proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async start() {
    await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "omem", version: "1" } }, 30_000);
    this.proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return this;
  }

  /** A tool's answer as JSON; a tool error becomes an HttpError carrying its message. */
  async call(name: string, args: Record<string, unknown>, timeoutMs = 120_000): Promise<any> {
    const result = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    const text = result?.content?.find((c: { type: string }) => c.type === "text")?.text ?? "{}";
    let value: any;
    try {
      value = JSON.parse(text);
    } catch {
      value = { message: text };
    }
    if (result?.isError) throw new HttpError(502, `aad ${name}：${value?.error?.message ?? value?.message ?? text.slice(0, 300)}`);
    return value?.data ?? value;
  }

  /** Let aad close its browser and release the profile before ending the transport. */
  close(): Promise<void> {
    return this.closing ??= this.finish();
  }

  private async finish() {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    await this.call("browser_close", {}, 15_000).catch(() => {});
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.proc.off("exit", done);
        resolve();
      };
      const timer = setTimeout(() => this.proc.kill(), 10_000);
      this.proc.once("exit", done);
      this.proc.stdin?.end();
    });
  }
}
