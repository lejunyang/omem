import { seqMap } from "../../../core/seq.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { accessibleSpaces, nameForOthers } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { decideSpecProposal, getSpecProposal, listSpecProposals } from "../spec-proposals.ts";
import {
  checkSpecFile, checkSpecName, deleteSpecFile, readRawSpec, readSpec, readSpecFile, SpecError, specChain, specExists, specNames, specSpaces,
  tokensFileSchema, visibleSpecs, writeSpecFile, writeSpecTokens,
} from "../spec.ts";

/**
 * Design specs over HTTP (docs/v2/loops/ui-design.md §4): list, read (own files and merged), write or delete
 * a file, import tokens, and decide proposals. Reading goes by the spaces a person can read (a spec
 * a readable space uses, and what it extends); changing a file or deciding need `uidesign.spec.edit`
 * (auth/routes.ts) and, for a spec that exists, that it is one the person can see.
 */
export function registerUiDesignSpecRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const nameOf = (req: FastifyRequest) => checkSpecName((req.params as { name: string }).name);
  const visible = async (req: FastifyRequest, name: string) => {
    const v = await visibleSpecs(app, who(req));
    if (v && !v.has(name)) throw new HttpError(404, `没有设计规范 ${name}`);
  };
  const parse = <S extends z.ZodType>(schema: S, data: unknown): z.output<S> => {
    const r = schema.safeParse(data);
    if (!r.success) throw new HttpError(400, r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "请求"}：${i.message}`).join("；"));
    return r.data;
  };

  server.get("/api/uidesign/specs", async (req) => {
    const v = await visibleSpecs(app, who(req));
    const used = await specSpaces(app);
    const readable = await accessibleSpaces(app, who(req));
    return {
      specs: specNames(app).filter((n) => !v || v.has(n)).map((name) => {
        const spaces = (used.get(name) ?? []).filter((s) => !readable || readable.includes(s.id));
        try {
          const spec = readSpec(app, name);
          return { name, extends: spec.extends ?? null, spaces, components: spec.components.length, patterns: spec.patterns.length, error: null };
        } catch (e) {
          return { name, extends: specChain(app, name)[1] ?? null, spaces, error: e instanceof SpecError ? { file: e.file, field: e.field, message: e.message } : { message: (e as Error).message } };
        }
      }),
    };
  });

  server.get("/api/uidesign/specs/:name", async (req) => {
    const name = nameOf(req);
    await visible(req, name);
    if (!specExists(app, name)) throw new HttpError(404, `没有设计规范 ${name}`);
    const raw = (() => { try { return readRawSpec(app, name); } catch { return null; } })();
    const files: Record<string, string> = {};
    for (const rel of raw?.files ?? []) files[rel] = readSpecFile(app, name, rel) ?? "";
    try {
      return { name, chain: specChain(app, name), own: raw, merged: readSpec(app, name), files, error: null };
    } catch (e) {
      if (!(e instanceof SpecError)) throw e;
      // The file it fails on, so the page can show it to fix (its own files are not listed when they do not read).
      if (e.spec === name && !(e.file in files)) try { const t = readSpecFile(app, name, e.file); if (t !== null) files[e.file] = t; } catch { /* not a spec file */ }
      return { name, chain: specChain(app, name), own: raw, merged: null, files, error: { spec: e.spec, file: e.file, field: e.field, message: e.message } };
    }
  });

  server.put("/api/uidesign/specs/:name/files/*", async (req) => {
    const name = nameOf(req);
    if (specExists(app, name)) await visible(req, name);
    const rel = checkSpecFile((req.params as { "*": string })["*"]);
    const { content } = parse(z.strictObject({ content: z.string() }), req.body);
    return writeSpecFile(app, name, rel, content, who(req));
  });

  server.delete("/api/uidesign/specs/:name/files/*", async (req) => {
    const name = nameOf(req);
    await visible(req, name);
    return deleteSpecFile(app, name, (req.params as { "*": string })["*"], who(req));
  });

  // What figma_tokens reads out of a Figma file, as a whole tokens.json.
  server.put("/api/uidesign/specs/:name/tokens", async (req) => {
    const name = nameOf(req);
    if (specExists(app, name)) await visible(req, name);
    const { tokens } = parse(z.strictObject({ tokens: tokensFileSchema }), req.body);
    return writeSpecTokens(app, name, tokens, who(req));
  });

  server.get("/api/uidesign/specs/:name/proposals", async (req) => {
    const name = nameOf(req);
    await visible(req, name);
    const { status } = parse(z.strictObject({ status: z.enum(["pending", "accepted", "rejected"]).optional() }), req.query);
    // The proposer's name, for the spec page.
    return { proposals: await seqMap(await listSpecProposals(app, { spec: name, status, spaces: await accessibleSpaces(app, who(req)) }), async (p) => ({ ...p, createdByName: await nameForOthers(app, p.createdBy) })) };
  });

  const decide = (accept: boolean) => async (req: FastifyRequest) => {
    const name = nameOf(req);
    await visible(req, name);
    const { pid } = req.params as { pid: string };
    const p = await getSpecProposal(app, pid);
    const readable = await accessibleSpaces(app, who(req));
    if (p.spec !== name || (readable && !readable.includes(p.space))) throw new HttpError(404, "提议不存在");
    const { note } = parse(z.strictObject({ note: z.string().max(500).optional() }), req.body ?? {});
    return decideSpecProposal(app, pid, who(req), accept, note);
  };
  server.post("/api/uidesign/specs/:name/proposals/:pid/accept", decide(true));
  server.post("/api/uidesign/specs/:name/proposals/:pid/reject", decide(false));
}
