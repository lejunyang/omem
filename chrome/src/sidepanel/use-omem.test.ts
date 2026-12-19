import { afterEach, expect, it, vi } from "vitest";
import { useOmem } from "./use-omem.ts";
import { ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY } from "../shared/connections.ts";

const lifecycle = vi.hoisted(() => ({ mount: vi.fn(), unmount: vi.fn() }));
vi.mock("vue", async original => ({
  ...await original<typeof import("vue")>(),
  onMounted: lifecycle.mount,
  onBeforeUnmount: lifecycle.unmount
}));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each([false, true])("连接重新登录时先丢弃旧身份，改名字时保留对话。配对设备 %s", async peer => {
  const direct = { id: "direct", kind: "remote", token: "login-a", name: "连接 A", url: "https://example.test", createdAt: 1 };
  const device = { id: "device", kind: "peer", via: "direct", peer: "device-a", name: "设备 A", createdAt: 2 };
  const active = peer ? device.id : direct.id;
  const listener = vi.fn();
  vi.stubGlobal("chrome", {
    runtime: {},
    storage: {
      local: { get: async () => ({ [CONNECTIONS_STORAGE_KEY]: [direct, device], [ACTIVE_CONNECTION_STORAGE_KEY]: active }) },
      onChanged: { addListener: listener, removeListener: vi.fn() }
    }
  });
  const request = vi.fn(async (url: string, options: RequestInit) => {
    const id = new Headers(options.headers).get("authorization") === "Bearer login-b" ? "user-b" : "user-a";
    const result = url.endsWith("/api/me") ? { id, name: id, writes: null }
      : url.endsWith("/api/ask") ? { conversationId: "original" } : [];
    return Response.json(result);
  });
  vi.stubGlobal("fetch", request);
  const omem = useOmem();
  await lifecycle.mount.mock.calls[0][0]();
  expect(omem.account.value).toBe(JSON.stringify([active, "user-a"]));
  const changed = (patch: Partial<typeof direct>) =>
    listener.mock.calls[0][0]({ [CONNECTIONS_STORAGE_KEY]: { newValue: [{ ...direct, ...patch }, device] } }, "local");
  changed({ name: "新名字" });
  expect(request).toHaveBeenCalledTimes(2);
  expect(omem.account.value).toBe(JSON.stringify([active, "user-a"]));
  changed({ token: "login-b" });
  expect(omem.account.value).toBe("");
  await expect(omem.conversation("old")).rejects.toThrow("请先连接");
  await vi.waitFor(() => expect(omem.account.value).toBe(JSON.stringify([active, "user-b"])));
  await omem.followUp("original", "继续分析");
  const [url, init] = request.mock.calls.at(-1)!;
  expect(url).toBe(direct.url + (peer ? "/api/peers/device-a" : "") + "/api/ask");
  expect(JSON.parse(String(init.body))).toEqual({ conversationId: "original", text: "继续分析" });
  expect(omem.webUrl("/ask/original")).toBe(peer ? null : direct.url + "/#/ask/original");
  lifecycle.unmount.mock.calls[0][0]();
});
