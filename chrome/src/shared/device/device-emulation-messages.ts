import {
  type AvailableViewportSize,
  type DeviceEmulationSettings,
  type DeviceEmulationSource,
  type DeviceEmulationState,
  type DeviceProfile
} from "./device-emulation";

export type DeviceEmulationMessage =
  | {
      type: "omem-device:get-state";
      tabId: number;
    }
  | {
      type: "omem-device:set";
      tabId: number;
      profile: DeviceProfile;
      settings: DeviceEmulationSettings;
      source: DeviceEmulationSource;
      availableSize?: AvailableViewportSize;
    }
  | {
      type: "omem-device:disable";
      tabId: number;
    }
  | {
      type: "omem-device:refresh";
      tabId: number;
      availableSize?: AvailableViewportSize;
    }
  | {
      type: "omem-device:viewport-changed";
      tabId: number;
      viewport: DeviceViewportSnapshot;
    };

export interface DeviceViewportSnapshot {
  innerWidth: number;
  innerHeight: number;
  visualWidth: number;
  visualHeight: number;
  visualScale: number;
}

export interface DeviceEmulationMessageResponse {
  ok: boolean;
  error?: string;
  debuggerUnavailable?: boolean;
  recoveryHint?: string;
  state?: DeviceEmulationState | null;
  uaRecoveryRequired?: boolean;
}

// background 会同时接收 Mock、用户状态、资源搜索等消息，必须先做轻量 type guard 再分发，避免误处理其他模块消息。
export function isDeviceEmulationMessage(value: unknown): value is DeviceEmulationMessage {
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
