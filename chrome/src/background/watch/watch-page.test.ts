import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeWatchTask } from "../../shared/watch/watch-task.ts";
import { createWatchPageReader } from "./watch-page.ts";

function task(path: string, whenClosed = "open_background") {
  return normalizeWatchTask({
    id: path, url: `https://example.test/${path}`, label: "项目 A", locator: { css: "#status" },
    condition: "项目失败", whenClosed, intervalMinutes: 5, baselineText: "通过"
  })!;
}

function chromeFixture() {
  const create = vi.fn(async ({ url }: { url: string }) => ({ id: 1, url }));
  const query = vi.fn(async () => []);
  const get = vi.fn(async (_tabId: number) => ({ id: 1, url: "https://example.test/first", incognito: false, status: "complete" }));
  const remove = vi.fn(async () => {});
  const contains = vi.fn(async () => true);
  const executeScript = vi.fn();
  vi.stubGlobal("chrome", { tabs: { create, query, get, remove }, permissions: { contains }, scripting: { executeScript } });
  return { create, query, get, remove, contains, executeScript };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("观察的后台标签页", () => {
  it("同一时刻只打开一页，注入无回包到 15 秒也关掉", async () => {
    vi.useFakeTimers();
    const fixture = chromeFixture();
    fixture.executeScript.mockReturnValue(new Promise(() => {}));
    const reader = createWatchPageReader();
    const first = reader.read(task("first"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.create).toHaveBeenCalledWith({ url: "https://example.test/first", active: false });
    expect(await reader.read(task("second"))).toEqual({ kind: "deferred" });
    expect(fixture.create).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(first).resolves.toMatchObject({ kind: "missing", reason: expect.stringContaining("15 秒") });
    expect(fixture.remove).toHaveBeenCalledWith(1);
  });

  it("跳过不开标签页，无权限不发授权请求，跨站跳转记为找不到", async () => {
    const fixture = chromeFixture();
    const reader = createWatchPageReader();
    expect(await reader.read(task("first", "skip"))).toEqual({ kind: "skipped" });
    fixture.contains.mockResolvedValueOnce(false);
    expect(await reader.read(task("first"))).toEqual({ kind: "no_permission" });
    expect(fixture.create).not.toHaveBeenCalled();
    fixture.get.mockResolvedValueOnce({ id: 1, url: "https://login.example.test/", incognito: false, status: "complete" });
    expect(await reader.read(task("first"))).toMatchObject({ kind: "missing", reason: expect.stringContaining("登录") });
    expect(fixture.executeScript).not.toHaveBeenCalled();
    expect(fixture.remove).toHaveBeenCalledWith(1);
  });
});
