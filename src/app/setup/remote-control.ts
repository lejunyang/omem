import { spawnSync } from "node:child_process";
import { select } from "@inquirer/prompts";
import { commandExists } from "../../agents/spawn.ts";
import { desktopControl, deviceControl, installArgs, installSpec, installTool, installUnavailable, toolCommand } from "../../core/tools.ts";

const out = (s: string) => process.stderr.write(s + "\n");

/** What `aad probe` reports, as one line plus the things that are not fully available. */
export function summarizeProbe(json: unknown): { line: string; notes: string[] } | null {
  const p = json as { summary?: { available?: number; degraded?: number; unavailable?: number }; checks?: Record<string, { state?: string; summary?: string }> } | null;
  if (!p?.summary || !p.checks) return null;
  const s = p.summary;
  const notes = Object.entries(p.checks)
    .filter(([, c]) => c.state && c.state !== "available")
    .map(([k, c]) => `${k}（${c.state}）：${c.summary ?? ""}`);
  return { line: `可用 ${s.available ?? 0}、降级 ${s.degraded ?? 0}、不可用 ${s.unavailable ?? 0}`, notes };
}

/** Run the read-only `aad probe` (no input is sent, nothing is clicked). */
export function probeDesktop(): { line: string; notes: string[] } | null {
  const cmd = toolCommand("aad");
  if (!cmd) return null;
  const r = spawnSync(cmd[0], [...cmd.slice(1), "probe", "--compact"], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  if (r.status !== 0) return null;
  try {
    return summarizeProbe(JSON.parse(r.stdout));
  } catch {
    return null;
  }
}

export function installRemoteControl(tool: "aad" | "aactl", guideOsdk: () => void) {
  const unavailable = installUnavailable(tool);
  if (unavailable) { out(`  ${unavailable}`); return false; }
  const spec = installSpec(tool)!;
  const repo = spec.slice("github:".length);
  if (!commandExists("osdk")) {
    guideOsdk();
    out(`  也可以从 https://github.com/${repo}/releases 下载对应系统的 ${tool} 压缩包，解压后把整个目录放进 PATH。`);
    return false;
  }
  const args = installArgs(tool).map(a => a.includes("{") ? `"${a}"` : a).join(" ");
  out(`  经 osdk 安装 ${tool} 和发布包里的配套程序…`);
  const done = installTool(tool, { inherit: true });
  if (!done) out(`  安装失败，稍后可运行 osdk ${args} 重试。`);
  return done;
}

export function remoteControlStateLine(tool: "aad" | "aactl") {
  const st = tool === "aad" ? desktopControl.status() : deviceControl.status();
  if (!st.installed) return installUnavailable(tool) ?? "未安装";
  return `已安装 ${tool} ${st.version ?? "（版本未知）"}${st.via === "path" ? "（在 PATH 上）" : ""}`;
}

export async function setupRemoteControlSection(tool: "aad" | "aactl", guideOsdk: () => void) {
  const desktop = tool === "aad";
  const label = desktop ? "桌面与浏览器控制" : "Android 设备";
  out(`\n${label}（${tool}）：${remoteControlStateLine(tool)}`);
  if (desktop) {
    out("让 Agent 看和操作本机的桌面程序与浏览器，具体做法见内置技能 desktop-control。");
  } else {
    out("在远程页查看和操作连在这台机器上的 Android 设备。");
  }
  if (installUnavailable(tool)) return;
  const st = desktop ? desktopControl.status() : deviceControl.status();
  const choice = await select({
    message: label,
    choices: [
      st.installed
        ? { value: "upgrade", name: "更新到最新版本", description: "osdk install 取最新发布；已是最新时什么都不做" }
        : { value: "install", name: "安装", description: desktop ? "macOS 需要给辅助功能权限，Linux 目前只支持 KDE/X11 会话" : "安装包自带 ADB" },
      ...(desktop && st.installed ? [{ value: "probe", name: "检查本机能不能用（只读，不点不输入）" }] : []),
      { value: "keep", name: st.installed ? "保持不变" : "先不装" },
    ],
    default: st.installed ? "keep" : "install",
  });
  if (choice === "keep") return;
  if (choice === "install" || choice === "upgrade") {
    if (!installRemoteControl(tool, guideOsdk)) return;
    out(`  ✓ ${remoteControlStateLine(tool)}`);
  }
  if (!desktop) return;
  const probe = probeDesktop();
  if (probe) {
    out(`  环境检查：${probe.line}`);
    for (const n of probe.notes) out(`    · ${n}`);
  } else out("  环境检查没有跑成功：稍后可运行 omem setup desktop 再看。");
}
