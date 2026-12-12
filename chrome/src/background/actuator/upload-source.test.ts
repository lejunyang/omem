import { expect, test, vi } from "vitest";
import { createUploadSource } from "./upload-source.ts";
import type { BridgeConfig } from "../bridge/bridge-client.ts";
import type { ActuatorStep, BrowserTask } from "../../shared/bridge/bridge-protocol.ts";

const config = { identity: { id: "home", name: "Chrome" }, owner: "owner", sites: [], version: "1", request: vi.fn(),
  endpoint: { base: "https://omem.example.test", token: "om_fixture" } } as unknown as BridgeConfig;
const task = {} as BrowserTask;
const step = (files: unknown[]) => ({ id: "u", action: "click", files } as unknown as ActuatorStep & { files: never[] });
const token = "a".repeat(32);

test("带通道令牌取一次性地址，拼在当前连接上，核对大小", async () => {
  const fetcher = vi.fn(async () => new Response("hello", { status: 200, headers: { "content-type": "text/plain" } }));
  const source = createUploadSource(() => config, fetcher as unknown as typeof fetch);
  const [file] = await source(task, step([{ name: "a.txt", size: 5, url: `/api/browser/bridge/files/${token}` }]));
  expect(new TextDecoder().decode(file!.bytes)).toBe("hello");
  expect(file).toMatchObject({ name: "a.txt", type: "text/plain" });
  const [url, init] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
  expect(url.href).toBe(`https://omem.example.test/api/browser/bridge/files/${token}?browser=home`);
  expect((init.headers as Record<string, string>).authorization).toBe("Bearer om_fixture");
});

test("别的地址、超限、长度对不上、取过了都拒绝", async () => {
  const ok = vi.fn(async () => new Response("hello"));
  const source = createUploadSource(() => config, ok as unknown as typeof fetch);
  await expect(source(task, step([{ name: "x", size: 5, url: "https://evil.example.test/x" }]))).rejects.toThrow("地址不对");
  await expect(source(task, step([{ name: "x", size: 21 * 1024 * 1024, url: `/api/browser/bridge/files/${token}` }]))).rejects.toThrow("20 MB");
  await expect(source(task, step([{ name: "x", size: 6, url: `/api/browser/bridge/files/${token}` }]))).rejects.toThrow("没有取完整");
  const gone = createUploadSource(() => config, (async () => new Response("", { status: 404 })) as unknown as typeof fetch);
  await expect(gone(task, step([{ name: "x", size: 5, url: `/api/browser/bridge/files/${token}` }]))).rejects.toThrow("已经取过");
  await expect(createUploadSource(() => null)(task, step([]))).rejects.toThrow("没连上");
  expect(ok).toHaveBeenCalledTimes(1);
});
