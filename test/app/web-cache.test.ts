import Fastify from "fastify";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { registerWeb } from "../../src/app/http/web.ts";

it("升级时入口文件时间和大小相同也能拿到新版，脚本仍可长期缓存", async () => {
  const root = await mkdtemp(join(tmpdir(), "web-cache-"));
  const app = Fastify();
  try {
    await mkdir(join(root, "lark"));
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "assets/main-abcd.js"), "export {}");
    const stamp = new Date("2000-01-01T00:00:00Z");
    const html = (dir: string, version: string) => `<script src="/assets/${dir ? "app" : "main"}-${version}.js"></script>`;
    async function install(version: string) {
      for (const dir of ["", "lark/"]) {
        const path = join(root, dir, "index.html");
        await writeFile(path, html(dir, version));
        await utimes(path, stamp, stamp);
      }
    }
    await install("abcd");
    await registerWeb(app, root);
    expect((await app.inject("/")).body).toBe(html("", "abcd"));
    await install("efgh");
    for (const url of ["/", "/?resume=1", "/index.html", "/lark/?mode=sidebar", "/lark/index.html", "/fallback"]) {
      const dir = url.startsWith("/lark/") ? "lark/" : "";
      const old = html(dir, "abcd");
      const etag = `W/"${old.length.toString(16)}-${stamp.getTime().toString(16)}"`;
      for (const headers of [{ "if-none-match": etag }, { "if-modified-since": stamp.toUTCString() }]) {
        const res = await app.inject({ url, headers });
        expect(res.statusCode, url).toBe(200);
        expect(res.body).toBe(html(dir, "efgh"));
        expect(res.headers["content-type"]).toContain("text/html");
        expect(res.headers["cache-control"]).toBe("no-store");
      }
    }
    expect((await app.inject({ url: "/", method: "HEAD" })).body).toBe("");
    expect((await app.inject("/assets/main-abcd.js")).headers["cache-control"]).toContain("immutable");
    expect((await app.inject("/api/absent")).statusCode).toBe(404);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
