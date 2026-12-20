import { describe, expect, it } from "vitest";
import { addressProblem, canShowRemote, canStartRemote, deviceFormat, deviceLine, deviceName, deviceState, expiresIn, kindIcon, remoteKinds, sortDevices } from "../../../../web/src/modules/remote/lib/devices.ts";

describe("device sessions on the remote page (web/src/modules/remote/lib/devices.ts)", () => {
  it("只装设备工具时，本人能开设备，成员要有可见的设备会话才能进入", () => {
    const onlyDevice = { available: false, device: { available: true } };
    expect(canShowRemote({ ...onlyDevice, desktop: true })).toBe(true);
    expect(canShowRemote({ ...onlyDevice, desktop: false, sessions: [] })).toBe(false);
    expect(canShowRemote({ ...onlyDevice, sessions: [{ kind: "device" }] })).toBe(true);
    expect(canShowRemote({ ...onlyDevice, sessions: [{ ended: "revoked" }] })).toBe(false);
    expect(canShowRemote({ available: true })).toBe(true);
    expect(canShowRemote({ available: false })).toBe(false);
    expect(canShowRemote({ available: false, emulator: true })).toBe(true);
    expect(canStartRemote({ available: false, emulator: true })).toBe(true);
  });

  it("按当前用户能打开的内容提供设备、浏览器和桌面入口", () => {
    const device = { available: true, providers: true };
    const member = { available: false, device };
    expect(canShowRemote(member)).toBe(true);
    expect(canStartRemote(member)).toBe(true);
    expect(remoteKinds(member).map(k => k.value)).toEqual(["device"]);
    expect(remoteKinds({ available: true, emulator: true }).map(k => k.value)).toEqual(["device"]);
    expect(remoteKinds({ available: true, emulator: true, mayBrowse: true }).map(k => k.value)).toEqual(["browser", "device"]);
    expect(remoteKinds({ ...member, desktop: true }).map(k => k.value)).toEqual(["browser", "desktop", "device"]);
    expect(remoteKinds({ available: false, sessions: [{ kind: "device" }] })).toEqual([]);
  });

  it("成员有浏览器权限但机器只装了 aactl 时，能看交来的手机，不能新建会话", () => {
    const member = { desktop: false, mayBrowse: true, available: false, device: { available: true }, sessions: [{ kind: "device" }] };
    expect(canShowRemote(member)).toBe(true);
    expect(canStartRemote(member)).toBe(false);
    expect(canStartRemote({ ...member, available: true })).toBe(true);
    expect(canStartRemote({ ...member, available: true, mayBrowse: false })).toBe(false);
    expect(canStartRemote({ ...member, desktop: true })).toBe(true);
    expect(canStartRemote({ ...member, desktop: true, device: null })).toBe(false);
  });

  it("设备单独使用时显示实际生效的格式，桌面专用编码按自动处理", () => {
    expect(deviceFormat("jpeg")).toBe("jpeg");
    for (const format of ["auto", "tiles", "h264", "vp9", "av1", "webp"]) expect(deviceFormat(format)).toBe("auto");
  });

  it("says what each adb state means for opening the device", () => {
    expect(deviceState("device")).toEqual({ text: "可用", tone: "ok", openable: true });
    expect(deviceState("unauthorized")).toMatchObject({ text: "在手机上允许 USB 调试后再试", openable: false });
    expect(deviceState("offline")).toMatchObject({ text: "离线", openable: false });
    expect(deviceState("recovery")).toMatchObject({ text: "recovery", openable: false });
    expect(deviceState("")).toMatchObject({ text: "状态未知", openable: false });
  });

  it("names a device by its model, or its serial when adb does not say", () => {
    expect(deviceName({ serial: "emulator-5554", model: "Pixel 8" })).toBe("Pixel 8");
    expect(deviceName({ serial: "emulator-5554", model: null })).toBe("emulator-5554");
    expect(deviceName({ serial: "emulator-5554", model: "  " })).toBe("emulator-5554");
    expect(kindIcon("device")).toBe("phone");
    expect(kindIcon("desktop")).toBe("monitor");
    expect(kindIcon("browser")).toBe("globe");
  });

  it("says roughly how long a device from a source is still held", () => {
    const now = Date.parse("2026-12-12T10:00:00Z");
    const at = (min: number) => new Date(now + min * 60_000).toISOString();
    expect(expiresIn(at(25), now)).toBe("约 25 分钟后到期");
    expect(expiresIn(at(0.2), now)).toBe("约 1 分钟后到期");
    expect(expiresIn(at(150), now)).toBe("约 3 小时后到期");
    expect(expiresIn(at(3 * 1440), now)).toBe("约 3 天后到期");
    expect(expiresIn(at(-1), now)).toBe("已到期");
    expect(expiresIn("not a time", now)).toBe("");
  });

  it("checks an address typed by hand before asking adb", () => {
    expect(addressProblem("192.0.2.10:5555")).toBe("");
    expect(addressProblem(" phone.local:37000 ")).toBe("");
    expect(addressProblem("[2001:db8::1]:5555")).toBe("");
    expect(addressProblem("")).toMatch(/填写/);
    expect(addressProblem("192.0.2.10")).toMatch(/地址:端口/);
    expect(addressProblem("http://192.0.2.10:5555")).toMatch(/地址:端口/);
    expect(addressProblem("192.0.2.10:70000")).toMatch(/65535/);
  });

  it("writes a device session's second line with its serial and, from a source, when it runs out", () => {
    const now = Date.parse("2026-12-12T10:00:00Z");
    expect(deviceLine({ serial: "emulator-5554", model: "Pixel 8", provider: null, expiresAt: null }, now)).toBe("Pixel 8 · emulator-5554");
    expect(deviceLine({ serial: "192.0.2.10:5555", model: null, provider: "pool", expiresAt: new Date(now + 40 * 60_000).toISOString() }, now)).toBe("192.0.2.10:5555 · 约 40 分钟后到期");
    expect(deviceLine(null, now)).toBe("");
  });

  it("lists the devices that can be opened first, those already open next, the rest last", () => {
    const list = [
      { serial: "c", model: "Galaxy", state: "unauthorized", session: null },
      { serial: "b", model: "Pixel 8", state: "device", session: "rs_1" },
      { serial: "a", model: "Pixel 7", state: "device", session: null },
      { serial: "x-offline", model: null, state: "offline", session: null },
    ];
    expect(sortDevices(list).map((d) => d.serial)).toEqual(["a", "b", "c", "x-offline"]);
  });
});
