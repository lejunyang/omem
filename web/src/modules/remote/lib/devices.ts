/**
 * Device sessions on the remote page (docs/v2/adapters/remote.md “设备”): an Android phone on this machine's adb,
 * shown through ai-auto-android's `aactl assist`, either one already attached or one taken from a
 * device source a plugin brings in (`GET /api/remote/devices`).
 */
export type RemoteKind = "browser" | "desktop" | "device";
/** What a device session carries (`device` on the session object). */
export type SessionDevice = { serial: string; model: string | null; provider: string | null; expiresAt: string | null };
/** One device on this machine's adb; `session`: the session already open on it. */
export type AdbDevice = { serial: string; model: string | null; state: string; session: string | null };
/** A device a source offers; `held`: this person already has it. */
export type DeviceOffer = { key: string; label: string; detail?: string; held?: boolean; expiresAt?: string };
/** A device source (a pool a plugin brings in); `error`: why it could not list its devices just now. */
export type DeviceProvider = { id: string; label: string; offers: DeviceOffer[]; error?: string; login?: { kind: string; name: string } };
export type DeviceList = { devices: AdbDevice[]; providers: DeviceProvider[] };
/** `aactl` on this machine (`device` in `GET /api/remote`). */
export type DeviceTool = { available: boolean; version: string | null; providers?: boolean };

export type RemoteAvailability = {
  available: boolean;
  desktop?: boolean;
  mayBrowse?: boolean;
  emulator?: boolean;
  device?: Pick<DeviceTool, "available" | "providers"> | null;
  sessions?: readonly ({ kind: string } | { ended: string })[];
};

/** An Android-only host can hand a session to a member without letting them open devices. */
export function canShowRemote({ available, desktop, device, sessions, emulator }: RemoteAvailability) {
  return available || !!emulator || !!((desktop || device?.providers) && device?.available) || !!sessions?.some(s => "kind" in s && s.kind === "device");
}

/** A browser permission is useful only if this machine can open a browser. */
export function canStartRemote({ available, desktop, mayBrowse, device, emulator }: RemoteAvailability) {
  return !!(emulator || (available && (desktop || mayBrowse)) || ((desktop || device?.providers) && device?.available));
}

export function remoteKinds({ available, desktop, mayBrowse, device, emulator }: RemoteAvailability) {
  const options: { value: RemoteKind; label: string }[] = [];
  if (desktop || (available && mayBrowse)) options.push({ value: "browser", label: "浏览器" });
  if (desktop) options.push({ value: "desktop", label: "桌面" });
  if (emulator || (desktop && device) || (device?.providers && device.available)) options.push({ value: "device", label: "设备" });
  return options;
}

/** Show the effective aactl format without overwriting a previously saved desktop codec. */
export const deviceFormat = (format: string) => format === "jpeg" ? "jpeg" : "auto";

/** The body of `POST /api/remote/sessions` for a device: one on adb, or one from a source (any when no key). */
export type DeviceOpen = { kind: "device"; serial: string } | { kind: "device"; provider: string; key?: string; minutes?: number };

/** A tab's icon for each kind of session. */
export const kindIcon = (kind: RemoteKind) => (kind === "browser" ? "globe" : kind === "device" ? "phone" : "monitor");

/** What a device is called: its model, or its serial when adb does not say. */
export const deviceName = (d: { serial: string; model: string | null }) => d.model?.trim() || d.serial;

/**
 * What a device's adb state means for opening it: `device` can be opened; `unauthorized` waits for the
 * phone to allow USB debugging; `offline` cannot; anything else is shown as adb says it.
 */
export function deviceState(state: string): { text: string; tone: "ok" | "warn" | "muted"; openable: boolean } {
  if (state === "device") return { text: "可用", tone: "ok", openable: true };
  if (state === "unauthorized") return { text: "在手机上允许 USB 调试后再试", tone: "warn", openable: false };
  if (state === "offline") return { text: "离线", tone: "muted", openable: false };
  return { text: state || "状态未知", tone: "muted", openable: false };
}

/** “约 25 分钟后到期”, “约 3 小时后到期”, “约 2 天后到期”, or “已到期”. */
export function expiresIn(expiresAt: string, now = Date.now()) {
  const left = Date.parse(expiresAt) - now;
  if (Number.isNaN(left)) return "";
  if (left <= 0) return "已到期";
  const min = left / 60_000;
  const span = min < 60 ? `${Math.max(1, Math.round(min))} 分钟` : min < 48 * 60 ? `${Math.round(min / 60)} 小时` : `${Math.round(min / 1440)} 天`;
  return `约 ${span}后到期`;
}

/**
 * An adb address typed by hand, `host:port` (an IPv6 host in brackets): `""` when it looks right,
 * otherwise what is wrong with it. The server checks it again.
 */
export function addressProblem(raw: string): string {
  const s = raw.trim();
  if (!s) return "填写设备的地址和端口，例如 192.0.2.10:5555";
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(s);
  if (!m) return "格式是 地址:端口，例如 192.0.2.10:5555";
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return "端口要在 1 到 65535 之间";
  return "";
}

/** The second line of a device session, for its tab's hover and the bar above the picture. */
export function deviceLine(d: SessionDevice | null | undefined, now = Date.now()) {
  if (!d) return "";
  const parts = [d.model && d.model !== d.serial ? `${d.model} · ${d.serial}` : d.serial];
  if (d.provider && d.expiresAt) parts.push(expiresIn(d.expiresAt, now));
  return parts.filter(Boolean).join(" · ");
}

/** Sort a list from the server: devices that can be opened first, then those already open, then the rest. */
export function sortDevices(list: AdbDevice[]) {
  const rank = (d: AdbDevice) => (d.session ? 1 : deviceState(d.state).openable ? 0 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b) || deviceName(a).localeCompare(deviceName(b)));
}
