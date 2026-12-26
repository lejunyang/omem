import { symbolRelations } from "../code/callgraph.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { scheduleIngest } from "../../../kernel/agent/jobs.ts";
import type { App } from "../../../core/app.ts";
import { getSpace } from "../../../core/spaces.ts";
import { importFile, bringText, importUrl } from "../import.ts";
import { deleteSource, getSource } from "../store.ts";
import { canonicalSourceId } from "../links/duplicates.ts";
import { noteBrought, requireErasable } from "../../erasure/access.ts";
import { MaterialHeld } from "../../../kernel/identity/capture/screen.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { q, who } from "../../../kernel/http/request.ts";

/** The plugin that has to look does not answer, and whoever brings this in would rather keep it 仅私下 now than wait. */
const unseen = z.boolean().optional();

export function registerSourceImportRoutes(server: FastifyInstance, app: App) {
  server.get("/api/sources/:id/relations", async (req) => {
    const o = q(z.object({ qname: z.string() }), req.query);
    return symbolRelations(app, (req.params as { id: string }).id, o.qname);
  });
  server.delete("/api/sources/:id", async (req) => {
    const id = await canonicalSourceId(app, (req.params as { id: string }).id), user = who(req);
    const right = await requireErasable(app, user, id), { spaceId } = await getSource(app, id);
    await deleteSource(app, id);
    await audit(app, user, "source.delete", `src:${id}`, { space: spaceId, as: right });
    return { ok: true };
  });
  server.post("/api/sources/text", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), title: z.string().optional(), text: z.string().min(1), kind: z.enum(["note", "chat", "doc"]).optional(), ingest: z.boolean().default(true), unseen }), req.body);
    const r = await bringText(app, b.space, { title: b.title, text: b.text, kind: b.kind }, { userId: who(req), unseen: b.unseen });
    if (r.status === "created") await noteBrought(app, r.id, who(req));
    const ingest = b.ingest ? await scheduleIngest(app, b.space, [r.id]) : null;
    return { ...r, ingestRun: ingest?.id ?? null };
  });
  server.post("/api/sources/url", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), url: z.string().url(), ingest: z.boolean().default(true), unseen }), req.body);
    const r = await importUrl(app, b.space, b.url, { user: who(req), unseen: b.unseen });
    if (r.status === "created") await noteBrought(app, r.id, who(req));
    const ids = [...(r.status !== "unchanged" ? [r.id] : []), ...(r.related ?? [])];
    const ingest = b.ingest && ids.length ? await scheduleIngest(app, b.space, ids) : null;
    return { ...r, ingestRun: ingest?.id ?? null };
  });
  // A clip from the browser extension's side panel (its 「选择」 page): screenshots as image originals, asked or kept as a note (sources/clips.ts).
  server.post("/api/clips", async (req) => {
    const { clipSchema, saveClip } = await import("../intake/clips.ts");
    return saveClip(app, who(req), q(clipSchema, req.body));
  });
  server.post("/api/sources/upload", async (req) => {
    const { space, unseen: now, ingest } = q(z.object({
      space: z.string().default("personal"), unseen: z.string().optional(), ingest: z.enum(["0", "1", "false", "true"]).optional(),
    }), req.query);
    await getSpace(app, space);
    const dir = await mkdtemp(join(tmpdir(), "omem-up-"));
    const results: { name: string; id?: string; status?: string; error?: string; held?: true }[] = [];
    try {
      for await (const part of req.files()) {
        const file = join(dir, part.filename.replace(/[\\/]/g, "_"));
        await writeFile(file, await part.toBuffer());
        try {
          const r = await importFile(app, space, file, { uri: part.filename, mime: part.mimetype, user: who(req), unseen: now === "1" });
          if (r?.status === "created") await noteBrought(app, r.id, who(req));
          results.push(r ? { name: part.filename, id: r.id, status: r.status } : { name: part.filename, error: "没有能读这种格式的解析器" });
        } catch (e) {
          results.push({ name: part.filename, error: (e as Error).message, ...(e instanceof MaterialHeld ? { held: true } : {}) });
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const ids = results.filter((r) => r.id && r.status !== "unchanged").map((r) => r.id!);
    const job = ingest !== "0" && ingest !== "false" && ids.length ? await scheduleIngest(app, space, ids) : null;
    return { results, ingestRun: job?.id ?? null };
  });
}
