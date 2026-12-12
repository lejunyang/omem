import { symbolRelations } from "../../../sources/callgraph.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { scheduleIngest } from "../../../agents/jobs.ts";
import type { App } from "../../../core/app.ts";
import { getSpace } from "../../../core/spaces.ts";
import { importFile, importText, importUrl } from "../../../sources/import.ts";
import { deleteSource } from "../../../sources/store.ts";
import { q, who } from "../../../kernel/http/request.ts";

export function registerSourceImportRoutes(server: FastifyInstance, app: App) {
  server.get("/api/sources/:id/relations", async (req) => {
    const o = q(z.object({ qname: z.string() }), req.query);
    return symbolRelations(app, (req.params as { id: string }).id, o.qname);
  });
  server.delete("/api/sources/:id", async (req) => {
    deleteSource(app, (req.params as { id: string }).id);
    return { ok: true };
  });
  server.post("/api/sources/text", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), title: z.string().optional(), text: z.string().min(1), kind: z.enum(["note", "chat", "doc"]).optional(), ingest: z.boolean().default(true) }), req.body);
    const r = importText(app, b.space, { title: b.title, text: b.text, kind: b.kind });
    const ingest = b.ingest ? scheduleIngest(app, b.space, [r.id]) : null;
    return { ...r, ingestRun: ingest?.id ?? null };
  });
  server.post("/api/sources/url", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), url: z.string().url(), ingest: z.boolean().default(true) }), req.body);
    const r = await importUrl(app, b.space, b.url, { user: who(req) });
    const ids = [...(r.status !== "unchanged" ? [r.id] : []), ...(r.related ?? [])];
    const ingest = b.ingest && ids.length ? scheduleIngest(app, b.space, ids) : null;
    return { ...r, ingestRun: ingest?.id ?? null };
  });
  // A clip from the browser extension's side panel (its 「选择」 page): screenshots as image originals, asked or kept as a note (sources/clips.ts).
  server.post("/api/clips", async (req) => {
    const { clipSchema, saveClip } = await import("../../../sources/clips.ts");
    return saveClip(app, who(req), q(clipSchema, req.body));
  });
  server.post("/api/sources/upload", async (req) => {
    const space = (req.query as { space?: string }).space ?? "personal";
    getSpace(app, space);
    const dir = await mkdtemp(join(tmpdir(), "omem-up-"));
    const results: { name: string; id?: string; status?: string; error?: string }[] = [];
    try {
      for await (const part of req.files()) {
        const file = join(dir, part.filename.replace(/[\\/]/g, "_"));
        await writeFile(file, await part.toBuffer());
        try {
          const r = await importFile(app, space, file, part.filename, undefined, false, { mime: part.mimetype, user: who(req) });
          results.push(r ? { name: part.filename, id: r.id, status: r.status } : { name: part.filename, error: "没有能读这种格式的解析器" });
        } catch (e) {
          results.push({ name: part.filename, error: (e as Error).message });
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const ids = results.filter((r) => r.id && r.status !== "unchanged").map((r) => r.id!);
    const ingest = scheduleIngest(app, space, ids);
    return { results, ingestRun: ingest?.id ?? null };
  });
}
