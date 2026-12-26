import type { App } from "../../../core/app.ts";
import { HttpError, webBase } from "../../../core/util.ts";
import type { PluginArtifact, PluginArtifactInput } from "./types.ts";

/**
 * A plugin tool keeping an image or other bytes (PluginContext.saveArtifact, docs/v2/plugins.md):
 *
 * - in a run: one of the run's artifacts (src/kernel/agent/run/artifacts.ts), shown on the run page, with a
 *   key-carrying address that opens without logging in, like a screenshot a coding run hands in;
 * - with no run (the owner calling it from a plugin page, an outside agent through `omem tool`): a
 *   stored file of the caller (src/kernel/agent/run/attachments.ts), served at /api/files/<name> to them and
 *   to whoever may read what refers to it later. The same bytes keep the same name.
 */
export const MAX_PLUGIN_ARTIFACT = 20 * 1024 * 1024;

export async function savePluginArtifact(app: App, call: { userId: string; runId: string | null; plugin: string }, input: PluginArtifactInput): Promise<PluginArtifact> {
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  if (!name) throw new HttpError(400, "saveArtifact 要给 name（带扩展名的文件名）");
  if (!(input.data instanceof Uint8Array)) throw new HttpError(400, "saveArtifact 的 data 要是 Uint8Array");
  if (input.data.byteLength > MAX_PLUGIN_ARTIFACT) throw new HttpError(413, `${name} 有 ${(input.data.byteLength / 1024 / 1024).toFixed(1)} MB，超过 ${MAX_PLUGIN_ARTIFACT / 1024 / 1024} MB 上限`);
  const caption = typeof input.caption === "string" ? input.caption.slice(0, 500) : "";
  if (call.runId) {
    const { getRun } = await import("../../agent/run/runs.ts");
    let exists = true;
    try {
      await getRun(app, call.runId);
    } catch {
      exists = false;
    }
    if (exists) {
      const { attachBytes, artifactPath } = await import("../../agent/run/artifacts.ts");
      const a = await attachBytes(app, call.runId, input.data, name, { caption, source: "agent", by: call.userId });
      return { id: a.id, kind: "artifact", name: a.name, mime: a.mime, size: a.size, url: `${webBase(app) ?? ""}${a.url}`, path: artifactPath(app, a) };
    }
  }
  const { saveAttachment } = await import("../../agent/run/attachments.ts");
  const { storedPath } = await import("../../db/stored-files.ts");
  const { mimeOf } = await import("../../agent/run/artifacts.ts");
  const saved = await saveAttachment(app, Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength), name, mimeOf(name), call.userId);
  return { id: `file:${saved.name}`, kind: "file", name: saved.filename, mime: mimeOf(saved.name), size: saved.size, url: `${webBase(app) ?? ""}/api/files/${saved.name}`, path: await storedPath(app, saved.name) ?? undefined };
}
