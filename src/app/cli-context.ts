import type { Command } from "commander";
import { changeContext, contextSettings } from "./context-settings.ts";

function state(kind: ReturnType<typeof contextSettings>["kinds"][number]) {
  if (kind.nextEnabled) return "开启";
  if (kind.nextReason === "module") {
    const dependency = kind.blockedBy && kind.blockedBy !== kind.owner ? `，它依赖的 ${kind.blockedBy} 关着` : "";
    return `关闭（所属模块 ${kind.owner} 关着${dependency}）`;
  }
  if (kind.nextReason?.startsWith("requires ")) return `关闭（依赖的 ${kind.nextReason.slice(9)} 关着）`;
  return "关闭（设置已关闭）";
}

export function contextCommands(program: Command, home: () => string) {
  const context = program.command("context").description("查看或设置知识种类，下次启动生效");
  context.action(() => {
    const view = contextSettings(home());
    for (const kind of view.kinds) console.log(`${kind.id}\t${kind.label}\t${state(kind)}${kind.switchable ? "" : "（核心）"}`);
    if (view.unknown.length) console.log(`保留未识别的旧设置：${view.unknown.join("、")}`);
  });
  function change(enabled: boolean) {
    return async (id: string) => {
      const result = await changeContext(home(), id, enabled);
      const kind = result.kinds.find(k => k.id === id)!;
      console.log(`${kind.label}（${id}）下次启动：${state(kind)}。${result.changed ? "重启服务后生效。" : "未修改设置。"}`);
    };
  }
  context.command("enable <id>").description("启用一个种类，不开启它依赖的模块或种类").action(change(true));
  context.command("disable <id>").description("关闭一个种类，不删除已有数据").action(change(false));
}
