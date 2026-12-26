import { dbTurn } from "../../core/db.ts";
import { storedFileReadable } from "../identity/stored-files.ts";
import { createReadStream, statSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { who } from "./request.ts";

export function registerStoredFileRoutes(server: FastifyInstance, app: App) {
  server.get("/api/files/:name", async (req, reply) => dbTurn(async () => sendStoredFile(app, req, reply, (req.params as { name: string }).name)));
}

/** A stored original (images, PDFs, videos with Range support). */
export async function sendStoredFile(app: App, req: FastifyRequest, reply: FastifyReply, name: string) {
  if (!/^[a-f0-9]{16}\.[a-z0-9]+$/.test(name)) throw new HttpError(400, "bad name");
  if (!(await storedFileReadable(app, who(req), name))) throw new HttpError(404, "not found");
  // A compressed copy (core/media.ts) answers for the original name; its type is the copy's.
  const { storedName } = await import("../db/stored-files.ts");
  const actual = await storedName(app, name);
  if (!actual) throw new HttpError(404, "not found");
  const file = join(app.filesDir, actual);
  const ext = actual.split(".").pop()!;
  const types: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    pdf: "application/pdf",
    mp4: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    avif: "image/avif",
    ogg: "audio/ogg",
    opus: "audio/ogg",
    flac: "audio/flac",
  };
  if (actual !== name) reply.header("content-disposition", `inline; filename="${name.replace(/\.[^.]+$/, "")}.${ext}"`);
  reply.type(types[ext] ?? "application/octet-stream").header("accept-ranges", "bytes").header("x-content-type-options", "nosniff");
  // Videos are seeked with Range requests.
  const size = statSync(file).size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) return reply.code(416).header("content-range", `bytes */${size}`).send();
    reply.code(206).header("content-range", `bytes ${start}-${end}/${size}`).header("content-length", end - start + 1);
    return reply.send(createReadStream(file, { start, end }));
  }
  reply.header("content-length", size);
  return reply.send(createReadStream(file));
}
