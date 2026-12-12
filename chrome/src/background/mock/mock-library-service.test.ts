import { beforeEach, describe, expect, test, vi } from "vitest";

// 管理页的集清单（omem-mock:library）：只收扩展自己页面的消息；读不触发重读，写完让各标签页重读；失败带上 status。
const sync = {
  listAll: vi.fn(async () => ({ sets: [{ id: "local-1" }], offline: true })),
  get: vi.fn(async (id: string) => ({ id })),
  create: vi.fn(async () => ({ id: "local-2", space: null, revision: 1 })),
  publishLocal: vi.fn(async () => ({ id: "ms-1", space: "refund", revision: 1 })),
  remove: vi.fn(async () => {
    throw Object.assign(new Error("集已更新"), { status: 409 });
  })
};
vi.mock("../../shared/mock/mock-connection.ts", () => ({ currentMockConnection: async () => ({ owner: "local", server: null, sync }) }));

type Listener = (message: unknown, sender: { url?: string }, reply: (value: unknown) => void) => boolean | undefined;
let listener: Listener;
const invalidate = vi.fn();

beforeEach(async () => {
  vi.resetModules();
  invalidate.mockClear();
  vi.stubGlobal("chrome", {
    runtime: {
      getURL: (path: string) => "chrome-extension://abc/" + path,
      onMessage: { addListener: (fn: Listener) => (listener = fn) }
    }
  });
  const { installMockLibrary } = await import("./mock-library-service.ts");
  installMockLibrary({ invalidate });
});

function call(message: object, sender: { url?: string } = { url: "chrome-extension://abc/options.html" }): Promise<unknown> | undefined {
  let resolve!: (value: unknown) => void;
  const done = new Promise((ok) => (resolve = ok));
  const handled = listener({ type: "omem-mock:library", ...message }, sender, resolve);
  return handled ? done : undefined;
}

describe("omem-mock:library", () => {
  test("lists every readable set without touching tabs", async () => {
    expect(await call({ op: "list" })).toEqual({ ok: true, value: { sets: [{ id: "local-1" }], offline: true, server: null } });
    expect(invalidate).not.toHaveBeenCalled();
  });

  test("writes refresh the tabs", async () => {
    const data = { name: "导入的", sites: [{ host: "shop.example.test" }], repo: null, content: { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [] } };
    expect(await call({ op: "create", space: null, data })).toEqual({ ok: true, value: { id: "local-2", space: null, revision: 1 } });
    expect(sync.create).toHaveBeenCalledWith(null, data);
    await call({ op: "publish", id: "local-2", space: "refund" });
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  test("failures carry the status", async () => {
    expect(await call({ op: "delete", id: "ms-1", baseRevision: 3 })).toEqual({ ok: false, error: "集已更新", status: 409 });
    expect(invalidate).not.toHaveBeenCalled();
  });

  test("ignores pages and content scripts", () => {
    expect(call({ op: "list" }, { url: "https://shop.example.test/" })).toBeUndefined();
    expect(call({ op: "list" }, {})).toBeUndefined();
  });
});
