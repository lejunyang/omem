import { describe, expect, it } from "vitest";
import { serviceEnvironment, stillStarting } from "../../src/core/service.ts";

describe("background service desktop environment", () => {
  it("carries desktop access from the terminal and clears values left by an earlier login", () => {
    expect(serviceEnvironment({ DISPLAY: ":12", XAUTHORITY: "/tmp/example-xauth", OMEM_TOOL_AAD: "/opt/example/aad", UNRELATED_SECRET: "private" })).toEqual({
      DISPLAY: ":12", XAUTHORITY: "/tmp/example-xauth", WAYLAND_DISPLAY: "", XDG_RUNTIME_DIR: "", DBUS_SESSION_BUS_ADDRESS: "", OMEM_TOOL_AAD: "/opt/example/aad",
    });
    expect(serviceEnvironment({}).DISPLAY).toBe("");
  });
});

describe("service start without a web answer yet", () => {
  const online = (pid: number, restarts = 0) => ({ pid, pm2_env: { status: "online", restart_time: restarts } });
  it("is still starting while the same process stays online; a crash, restart or stop is a failure", () => {
    expect(stillStarting(false, online(10), online(10))).toBe(true);
    expect(stillStarting(true, online(10), online(10))).toBe(false);
    expect(stillStarting(false, online(10), online(11, 1))).toBe(false);
    expect(stillStarting(false, online(10), online(10, 1))).toBe(false);
    expect(stillStarting(false, online(10), { pid: 10, pm2_env: { status: "errored" } })).toBe(false);
    expect(stillStarting(false, null, online(10))).toBe(false);
    expect(stillStarting(false, online(10), null)).toBe(false);
  });
});
