import { describe, expect, it } from "vitest";
import { addressProblem, deviceLine, deviceName, deviceState, expiresIn, kindIcon, sortDevices } from "../web/src/lib/remote/devices.ts";

describe("device sessions on the remote page (web/src/lib/remote/devices.ts)", () => {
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
