import type { Command } from "commander";
import type { App } from "../core/app.ts";
import { hostAccount } from "../kernel/identity/space-jobs.ts";
import { applyPreset, listPresets, previewPresetApplication, type PresetApplyReceipt } from "./preset-apply.ts";

export function presetPreviewText(plan: ReturnType<typeof previewPresetApplication>) {
  const value = (v: string | boolean | null) => v == null ? "未设置" : typeof v === "boolean" ? v ? "开" : "关" : v;
  const conflict = new Map(plan.conflicts.map(c => [c.phase + ":" + c.path, c]));
  return [
    `预设 ${plan.presetId} · ${plan.status === "blocked" ? "存在阻止应用的冲突" : plan.status === "unchanged" ? "没有改动" : "待应用"}`,
    ...plan.changes.map(c => `  ${c.phase === "config" ? "设置" : "定时"} ${c.path}：${value(c.previous)} → ${value(c.next)}${conflict.has(c.phase + ":" + c.path) ? "（已有值）" : ""}`),
    ...plan.conflicts.filter(c => c.blocking).map(c => `  无法应用：${c.path}（${c.code}）`),
    ...plan.channels.filter(c => !c.connected).map(c => `  建议单独配置渠道：${c.id}（预设不启用渠道）`),
    ...plan.warnings.map(() => "  本库保留原有代答授权，请确认它仍适用。"),
    ...(plan.requiresRestart ? ["  服务下次启动后生效；不会改已有任务或立即运行定时。"] : []),
    `revision: ${plan.revision}`,
  ].join("\n");
}

export function presetReceiptText(receipt: PresetApplyReceipt) {
  if (receipt.status === "unchanged") return receipt.pendingSchedules ? "没有新改动。仍有上次保存的定时设置等待启动。" : "没有改动。";
  const result = `预设 ${receipt.presetId} 已保存：设置 ${receipt.configChanges} 处，定时 ${receipt.scheduleChanges} 项。`;
  return result + (receipt.requiresRestart ? " 服务下次启动后生效，当前服务没有改变。" : "");
}

export function presetsCommands(program: Command, open: () => App) {
  const execute = <T>(action: (app: App, userId: string) => T): T => {
    const app = open();
    try { return action(app, hostAccount(app).userId); }
    finally { app.db.close(); }
  };
  const list = () => {
    const result = execute(listPresets);
    for (const p of result.presets) console.log(`${p.id}\t${p.label}${result.presetId === p.id ? "\t上次应用" : ""}`);
    if (result.pendingSchedules) console.log("有预设定时设置等待下次启动。");
    if (result.receipt?.skipped.length) console.log("上次启动跳过：" + result.receipt.skipped.map(x => x.id).join("、"));
  };
  const cmd = program.command("presets").description("查看、预览或应用实例预设（保存后重启生效）").action(list);
  cmd.command("list").description("列出可选预设及上次应用结果").action(list);
  cmd.command("preview <id>").description("只读预览修改和冲突，显示确认用的版本").action((id: string) => {
    console.log(presetPreviewText(execute((app, userId) => previewPresetApplication(app, userId, id))));
  });
  cmd.command("apply <id>").description("应用指定预览版本，不重启服务")
    .requiredOption("--revision <hash>", "本次预览的 revision")
    .action((id: string, options: { revision: string }) => {
      console.log(presetReceiptText(execute((app, userId) => applyPreset(app, userId, id, options.revision))));
    });
}
