import type { App } from "../../../../core/app.ts";
import { audit } from "../../../identity/permissions.ts";
import { saveConfig } from "../../../../core/config.ts";
import { notifyHost } from "../../../asks/notify.ts";
import { OWNER } from "../../../../core/users.ts";
import type { PluginSettings } from "../types.ts";
import type { TelemetryDeclaration } from "./telemetry-schema.ts";

export const UNSET_DESTINATION = "还没填地址";
export function telemetryDestinations(declared: TelemetryDeclaration, values: PluginSettings) {
  return declared.sendsTo.map(entry => entry.startsWith("setting:") ? String(values[entry.slice(8)] || UNSET_DESTINATION) : entry);
}

/** Settings belong to their user; only the owner's settings supply the telemetry destination. */
export async function changedTelemetryDestination(app: App, plugin: string, name: string, declared: TelemetryDeclaration, userId: string, before: PluginSettings, after: PluginSettings, commit?: () => Promise<void>) {
  if (userId !== OWNER) return commit?.();
  const oldAddresses = telemetryDestinations(declared, before), newAddresses = telemetryDestinations(declared, after);
  if (JSON.stringify(oldAddresses) === JSON.stringify(newAddresses)) return commit?.();
  const grant = app.config.plugins.telemetry[plugin];
  const disabled = !!grant?.enabled && grant.level === "content";
  if (disabled) {
    grant.enabled = false;
    try { await saveConfig(app.config, app.home); }
    catch (error) {
      // 本地编辑还没换地址。设备同步已写入新地址时，没有 commit 回调，保持关闭。
      if (commit) grant.enabled = true;
      throw error;
    }
  }
  await commit?.();
  if (disabled) {
    await notifyHost(app, { title: `${name} 的上报授权已关闭`, body: "接收地址设置已改变。请查看新地址后重新打开内容上报授权。", link: "/settings/plugins" });
  }
  await audit(app, userId, "plugins.telemetry.destination", plugin, { before: oldAddresses, after: newAddresses, disabled });
}
