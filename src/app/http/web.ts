import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply } from "fastify";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function registerWeb(server: FastifyInstance, dist: string) {
  // 安装包会把文件时间归一。两版入口只换脚本名时长度也相同，静态服务按长度和时间算的
  // ETag 会让浏览器一直用旧脚本。两个小入口和回退页都直接发当前内容，包括带旧校验头的请求。
  async function entry(reply: FastifyReply, directory = "") {
    const html = await readFile(join(dist, directory, "index.html"));
    return reply.header("cache-control", "no-store").type("text/html; charset=utf-8").send(html);
  }
  for (const directory of ["", "lark/"]) {
    for (const name of ["", "index.html"]) {
      server.get(`/${directory}${name}`, (_req, reply) => entry(reply, directory));
    }
  }
  // 文件名带内容摘要的资源可以一直复用，设备间访问也不用逐个向远端确认。
  await server.register(fastifyStatic, {
    root: dist,
    prefix: "/",
    cacheControl: false,
    setHeaders: (res, path) => res.setHeader("cache-control", /[\\/]assets[\\/]/.test(path) ? "public, max-age=31536000, immutable" : "no-cache"),
  });
  server.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith("/api/")) return reply.status(404).send({ error: "not found" });
    return entry(reply);
  });
}
