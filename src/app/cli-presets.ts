import type { Command } from "commander";
import type { App } from "../core/app.ts";
import { hostAccount } from "../kernel/identity/space-jobs.ts";
import { applyPreset, listPresets, previewPresetApplication, type PresetApplyReceipt } from "./preset-apply.ts";
import { runningServer } from "./cli/runtime.ts";

export function presetPreviewText(plan: Awaited<ReturnType<typeof previewPresetApplication>>) {
  const value = (v: string | boolean | null) => v == null ? "未设置" : typeof v === "boolean" ? v ? "开" : "关" : v;
  const conflict = new Map(plan.conflicts.map(c => [c.phase + ":" + c.path, c]));
  return [
    `预设 ${plan.presetId} · ${plan.status === "blocked" ? "存在阻止应用的冲突" : plan.status === "unchanged" ? "没有改动" : "待应用"}`,
    ...plan.changes.map(c => `  ${c.phase === "config" ? "设置" : "定时"} ${c.path}：${value(c.previous)} → ${value(c.next)}${conflict.has(c.phase + ":" + c.path) ? "（已有值）" : ""}`),
    ...plan.conflicts.filter(c => c.blocking).map(c => `  无法应用：${c.path}（${c.code}）`),
    ...plan.channels.filter(c => !c.connected).map(c => `  建议单独配置渠道：${c.id}（预设不启用渠道）`),
    ...plan.warnings.map(() => "  本库保留原有代答授权，请确认它仍适用。"),
    ...(plan.phases.schedules === "ready" ? ["  定时开关保存后立即生效。"] : []),
    ...(plan.requiresRestart ? ["  配置在服务下次启动后生效。"] : []),
    `revision: ${plan.revision}`,
  ].join("\n");
}

export function presetReceiptText(receipt: PresetApplyReceipt) {
  const result = receipt.status === "unchanged" ? "没有改动。"
    : `预设 ${receipt.presetId} 已保存，设置 ${receipt.configChanges} 处，定时 ${receipt.scheduleChanges} 项。`;
  const why = { "manual-change": "已手动修改", "definition-changed": "定义已变化", "space-scoped": "仅用于特定空间" };
  return [
    result + (receipt.scheduleChanges ? " 定时开关已生效。" : "") + (receipt.requiresRestart ? " 配置在服务下次启动后生效。" : ""),
    ...receipt.skipped.map(({ id, reason }) => `跳过定时任务 ${id}（${why[reason]}）`),
  ].join("\n");
}

/** 由持有定时器的本机服务应用预设。服务未启动时直接写同一个库。 */
export async function applyCliPreset(app: App, userId: string, id: string, revision: string): Promise<PresetApplyReceipt> {
  const base = await runningServer(app);
  if (!base) return applyPreset(app, userId, id, revision);
  const response = await fetch(`${base}/api/presets/${encodeURIComponent(id)}/apply`, {
    method: "POST", headers: { "content-type": "application/json", ...(app.config.token && { authorization: `Bearer ${app.config.token}` }) },
    body: JSON.stringify({ revision }),
  });
  if (!response.ok) throw new Error((await response.json() as { error: string }).error);
  return await response.json() as PresetApplyReceipt;
}

export function presetsCommands(program: Command, open: () => App | Promise<App>) {
  const execute = async <T>(action: (app: App, userId: string) => T | Promise<T>) => {
    const app = await open();
    try { return await action(app, (await hostAccount(app)).userId); }
    finally { app.db.close(); }
  };
  const list = async () => {
    const result = await execute(listPresets);
    for (const p of result.presets) console.log(`${p.id}\t${p.label}${result.presetId === p.id ? "\t上次应用" : ""}`);
  };
  const cmd = program.command("presets").description("查看、预览或应用实例预设").action(list);
  cmd.command("list").description("列出可选预设和上次应用的预设").action(list);
  cmd.command("preview <id>").description("只读预览修改和冲突，显示确认用的版本").action(async (id: string) => {
    console.log(presetPreviewText(await execute((app, userId) => previewPresetApplication(app, userId, id))));
  });
  cmd.command("apply <id>").description("应用指定预览版本，不重启服务")
    .requiredOption("--revision <hash>", "本次预览的 revision")
    .action(async (id: string, options: { revision: string }) => {
      console.log(presetReceiptText(await execute((app, userId) => applyCliPreset(app, userId, id, options.revision))));
    });
}
