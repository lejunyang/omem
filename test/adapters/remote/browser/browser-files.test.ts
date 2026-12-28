import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ToolContext } from "../../../../src/kernel/tools/context.ts";
import { issueUploadFiles, MAX_UPLOAD_FILE, takeUploadFile } from "../../../../src/adapters/remote/bridge/browser-files.ts";
import { createApiToken } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function files(entries: Record<string, string | number>) {
  const dir = mkdtempSync(join(tmpdir(), "omem-upload-")); dirs.push(dir);
  for (const [name, content] of Object.entries(entries)) writeFileSync(join(dir, name), typeof content === "number" ? Buffer.alloc(content) : content);
  return dir;
}
const ctx = { userId: "owner", app: null, actor: "agent", tools: null, spaces: null } as unknown as ToolContext;

it("upload 步骤的文件换成一次性地址：别的步骤不动，名字和类型补齐，内容不进参数", async () => {
  const dir = files({ "报销单.pdf": "pdf-bytes" });
  const resolve = async (_ctx: ToolContext, ref: string) => join(dir, ref);
  const steps = await issueUploadFiles(ctx, "home", [{ id: "a", action: "click" }, { id: "b", action: "upload", files: [{ ref: "报销单.pdf" }] }], resolve);
  expect(steps[0]).toEqual({ id: "a", action: "click" });
  const [file] = steps[1]!.files as unknown as { ref: string; name: string; type: string; size: number; url: string }[];
  expect(file).toMatchObject({ ref: "报销单.pdf", name: "报销单.pdf", type: "application/pdf", size: 9 });
  expect(JSON.stringify(steps)).not.toContain("pdf-bytes");
  const token = file!.url.split("/").at(-1)!;
  expect(() => takeUploadFile(token, "owner", "other")).toThrow("不存在");
  expect(() => takeUploadFile(token, "alice", "home")).toThrow("不存在");
  expect(takeUploadFile(token, "owner", "home")).toMatchObject({ name: "报销单.pdf", size: 9 });
  expect(() => takeUploadFile(token, "owner", "home")).toThrow("已经取过");
});

it("过期、超大、合计超限、解析不到的文件都在派任务前拒绝", async () => {
  const dir = files({ "a.txt": "a", "big.bin": MAX_UPLOAD_FILE + 1, "c.bin": 18 * 1024 * 1024, "d.bin": 18 * 1024 * 1024, "e.bin": 18 * 1024 * 1024 });
  const resolve = async (_ctx: ToolContext, ref: string) => join(dir, ref);
  const now = Date.now();
  const [step] = await issueUploadFiles(ctx, "home", [{ id: "u", action: "upload", files: [{ ref: "a.txt", name: "改名.txt" }] }], resolve, now);
  const ticket = step!.files![0] as unknown as { url: string; name: string };
  expect(ticket.name).toBe("改名.txt");
  expect(() => takeUploadFile(ticket.url.split("/").at(-1)!, "owner", "home", now + 11 * 60_000)).toThrow();
  await expect(issueUploadFiles(ctx, "home", [{ id: "u", action: "upload", files: [{ ref: "big.bin" }] }], resolve)).rejects.toThrow("20 MB");
  await expect(issueUploadFiles(ctx, "home", [{ id: "u", action: "upload", files: [{ ref: "c.bin" }, { ref: "d.bin" }, { ref: "e.bin" }] }], resolve)).rejects.toThrow("合计超过 20 MB");
  await expect(issueUploadFiles(ctx, "home", [{ id: "u", action: "upload", files: [{ ref: "missing" }] }], resolve)).rejects.toThrow("找不到文件");
  await expect(issueUploadFiles(ctx, "home", [{ id: "u", action: "upload", files: [{ ref: "/etc/passwd" }] }],
    async () => { throw Object.assign(new Error("不在这次运行能发的位置"), { status: 403 }); })).rejects.toThrow("不在这次运行能发的位置");
});

it("下载接口只认本人的扩展令牌和登记的浏览器，取一次就作废", async () => {
  const app = await testApp();
  const dir = files({ "a.txt": "hello" });
  const [step] = await issueUploadFiles(ctx, "home", [{ id: "u", action: "upload", files: [{ ref: "a.txt" }] }], async () => join(dir, "a.txt"));
  const url = (step!.files![0] as unknown as { url: string }).url;
  const server = await startServer(app, { port: 0, quiet: true });
  const owner = { authorization: "Bearer " + await createApiToken(app, "owner") };
  try {
    expect((await server.inject({ method: "GET", url: url + "?browser=home" })).statusCode).toBe(401);
    expect((await server.inject({ method: "GET", url: url + "?browser=other", headers: owner })).statusCode).toBe(404);
    const got = await server.inject({ method: "GET", url: url + "?browser=home", headers: owner });
    expect(got.statusCode).toBe(200);
    expect(got.body).toBe("hello");
    expect(got.headers["content-type"]).toContain("text/plain");
    expect(decodeURIComponent(String(got.headers["x-omem-file-name"]))).toBe("a.txt");
    expect((await server.inject({ method: "GET", url: url + "?browser=home", headers: owner })).statusCode).toBe(404);
  } finally { await server.close(); }
});
