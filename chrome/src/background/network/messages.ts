import { isCdpDisabledError } from "../../shared/network/cdp-mode";
import type { NetworkControlSettings } from "../../shared/network/network-controls";
import type { RequestInitiator } from "../../shared/network/network";
import type { DeviceEmulationMessage } from "../../shared/device/device-emulation-messages";
import { isDebuggerUnavailableError, debuggerRecoveryHint } from "./debugger.ts";

export interface MockMessage {
  type:
    | "omem-net:enable-cdp-observer"
    | "omem-net:disable-cdp-observer"
    | "omem-net:get-initiator"
    | "omem-mock:get-status"
    | "omem-net:set-network-controls";
  tabId: number;
  controls?: NetworkControlSettings;
  method?: string;
  url?: string;
  pageUrl?: string;
}

export interface MessageResponse {
  ok: boolean;
  error?: string;
  debuggerUnavailable?: boolean;
  cdpDisabled?: boolean;
  recoveryHint?: string;
  initiator?: RequestInitiator;
  mocked?: boolean;
  /** "cdp"：后台 Fetch 域在处理；"hook"：不用 CDP，由页面钩子处理。 */
  mode?: "cdp" | "hook";
}

export function isMockMessage(value: unknown): value is MockMessage {
  if (!value || typeof value !== "object") {
    return false;
  }

  const type = (value as { type?: unknown }).type;
  return (
    type === "omem-net:enable-cdp-observer" ||
    type === "omem-net:disable-cdp-observer" ||
    type === "omem-net:get-initiator" ||
    type === "omem-mock:get-status" ||
    type === "omem-net:set-network-controls"
  );
}

export function isDeviceEmulationRuntimeMessage(value: unknown): value is DeviceEmulationMessage {
  // background 分发使用本地字符串判断，避免共享 UI 类型文件变化影响 service worker 是否能响应设备消息。
  if (!value || typeof value !== "object") {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return (
    type === "omem-device:get-state" ||
    type === "omem-device:set" ||
    type === "omem-device:disable" ||
    type === "omem-device:refresh" ||
    type === "omem-device:viewport-changed"
  );
}

export function requiresNetworkControlDebugger(controls: NetworkControlSettings): boolean {
  return controls.disableCache || controls.throttlingProfile !== "none";
}

export function toMessageResponse(error: unknown): MessageResponse {
  if (isCdpDisabledError(error)) {
    return { ok: false, error: error.message, cdpDisabled: true };
  }
  if (isDebuggerUnavailableError(error)) {
    return {
      ok: false,
      error: error.message,
      debuggerUnavailable: true,
      recoveryHint: debuggerRecoveryHint(error.message)
    };
  }

  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error)
  };
}
