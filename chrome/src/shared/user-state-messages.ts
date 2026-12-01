import type { UserStateSettings, LoginStateResult, LoginIdentity } from "./user-state-settings.ts";
import type { UserStateProfile } from "./user-state-profiles.ts";

export interface UserStateMessageResponse {
  ok: boolean;
  error?: string;
  state?: LoginStateResult;
  identity?: { label: string };
  profile?: { id: string; name: string };
  matchedTabs?: number;
}

export type UserStateStorageChange = {
  type: "omem-user-state:storage-changed";
  profileId: string;
  area: "localStorage" | "sessionStorage";
} & (
  | { action: "setItem"; key: string; value: string }
  | { action: "removeItem"; key: string }
  | { action: "snapshot"; snapshot: Record<string, string> }
);

export type UserStateMessage =
  | { type: "omem-user-state:configure"; settings: UserStateSettings }
  | { type: "omem-user-state:inspect"; tabId: number }
  | { type: "omem-user-state:identity"; profileId: string; tabId: number; identity?: LoginIdentity }
  | { type: "omem-user-state:apply-profile"; profile: UserStateProfile }
  | { type: "omem-user-state:disable-profile" }
  | { type: "omem-user-state:capture"; profile: UserStateProfile }
  | UserStateStorageChange;

/** 只把页面桥接消息当作档案内容，URL、来源和标签页身份都从 Chrome sender 取。 */
function isUserStateStorageChange(value: unknown): value is UserStateStorageChange {
  if (!value || typeof value !== "object") return false;
  const { type, profileId, area, action, key, value: data, snapshot } = value as Record<string, unknown>;
  if (type !== "omem-user-state:storage-changed" || typeof profileId !== "string" || profileId.length > 128
    || (area !== "localStorage" && area !== "sessionStorage")) return false;
  if (action === "snapshot") {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
    const entries = Object.entries(snapshot);
    let size = 0;
    return entries.length <= 4096 && entries.every(([name, item]) => {
      if (typeof item !== "string") return false;
      size += name.length + item.length;
      return size <= 5 * 1024 * 1024;
    });
  }
  if (typeof key !== "string" || key.length > 65536) return false;
  return action === "removeItem" || (action === "setItem" && typeof data === "string" && data.length <= 5 * 1024 * 1024);
}

export function isUserStateMessage(value: unknown): value is UserStateMessage {
  if (!value || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return type === "omem-user-state:configure" || type === "omem-user-state:inspect" || type === "omem-user-state:identity" || type === "omem-user-state:apply-profile" || type === "omem-user-state:disable-profile"
    || type === "omem-user-state:capture" || isUserStateStorageChange(value);
}
