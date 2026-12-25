import { basename, join } from "node:path";
import type { App } from "../../../../core/app.ts";
import { one, run, tx } from "../../../../core/db.ts";
import { HttpError, json } from "../../../../core/util.ts";
import { requirePerm } from "../../../../kernel/identity/permissions.ts";
import { runReadScope, runSpaceLimit, runUser } from "../../../../kernel/identity/run-subjects.ts";
import { hostAccount, personalSpaceOwner } from "../../../../kernel/identity/space-jobs.ts";
import { createRun, type RunContext } from "../../../../kernel/agent/run/runs.ts";
import { prepareFileImport } from "../../../../context/sources/import.ts";
import { upsertSource } from "../../../../context/sources/store.ts";
import { materialIntake } from "../../../../kernel/identity/capture/arriving.ts";
import { nothingOn } from "../../../../kernel/identity/capture/filters.ts";
import { LeftOut } from "../../../../kernel/identity/capture/rules.ts";
import { MaterialHeld } from "../../../../kernel/identity/capture/screen.ts";
import type { ResourceRef } from "../messages/lark-messages.ts";

/** Queue after the message and original files are committed. Failed jobs are retried explicitly. */
export async function queueResourceParsing(app: App, sourceId: string, messageId: string, capturedBy?: string) {
  await tx(app.db, async () => {
    const row = await one<{ chat_id: string; resources: string; space_id: string }>(app.db,
      "select m.chat_id,m.resources,s.space_id from lark_messages m join sources s on s.id=m.source_id where m.message_id=? and s.id=? and s.deleted_at is null", messageId, sourceId);
    if (!row) return;
    const refs = json<Record<string, ResourceRef>>(row.resources, {});
    let changed = false;
    for (const [key, ref] of Object.entries(refs)) {
      if (!ref.file || ref.parse?.status !== "pending" || ref.parse.runId) continue;
      const userId = capturedBy ?? (await hostAccount(app)).userId;
      const task = await createRun(app, { kind: "lark-resource-parse", userId, spaceId: row.space_id, title: `解析已保存附件：${ref.name ?? ref.file}`,
        lane: "lark-resource-parse", input: { capturedBy: userId, messageId, sourceId, chatId: row.chat_id, key, file: ref.file, name: ref.name } });
      ref.parse = { status: "pending", runId: task.id };
      changed = true;
    }
    if (changed) await run(app.db, "update lark_messages set resources=? where message_id=?", JSON.stringify(refs), messageId);
  });
}

/** The capture account supplies the parser and must still be allowed to import.
 * Old unassigned tasks use the same personal-space rule as automatic ingest. */
async function resourceAccount(ctx: RunContext, spaceId: string) {
  const { app, run: job } = ctx;
  const row = await one<{ user_id: string | null; space_id: string | null }>(app.db, "select user_id, space_id from runs where id=?", job.id);
  if (!row || row.space_id !== spaceId) throw new HttpError(403, "附件解析任务的空间已变化");
  const userId = row.user_id ?? (job.parentId ? await runUser(app, job.parentId) : await personalSpaceOwner(app, spaceId) ?? (await hostAccount(app)).userId);
  if (job.input.capturedBy !== undefined && job.input.capturedBy !== userId)
    throw new HttpError(403, "附件解析任务与采集账号不一致");
  await requirePerm(app, userId, "source.write", spaceId);
  await requirePerm(app, userId, "capture.route", spaceId);
  if (!(await runReadScope(app, job.id, [spaceId])).length) throw new HttpError(403, "附件不在运行可读空间内");
  if (row.user_id === null) {
    const scope = await runSpaceLimit(app, job.id);
    await run(app.db, "update runs set user_id=?, beneficiary_id=?, identity_id=?, scope=? where id=? and user_id is null",
      userId, userId, userId, JSON.stringify(scope ?? [spaceId]), job.id);
  }
  return userId;
}

/** The file and message remain usable on any parse failure. */
export async function parseLarkResource(ctx: RunContext) {
  const { app } = ctx;
  const { messageId, chatId, key, file, name } = ctx.run.input as { messageId: string; chatId: string; key: string; file: string; name?: string };
  if (!ctx.run.spaceId || basename(file) !== file) throw new Error("附件解析任务缺少有效空间或本地文件");
  const spaceId = ctx.run.spaceId;
  // A subsequent capture changes m.source_id. The line in the originating copy
  // remains tied to that copy, even when the same message is present elsewhere.
  const read = (sourceId: string | null) => one<{ resources: string; source_id: string; line: number | null }>(app.db,
    `select m.resources,s.id source_id,coalesce(l.line,m.line) line
     from lark_messages m join sources s on s.id=coalesce(?,m.source_id)
     left join lark_message_lines l on l.source_id=s.id and l.message_id=m.message_id
     where m.message_id=? and m.chat_id=? and s.space_id=? and s.deleted_at is null
       and (s.id=m.source_id or l.source_id is not null)`, sourceId, messageId, chatId, spaceId);
  const initial = await read(typeof ctx.run.input.sourceId === "string" ? ctx.run.input.sourceId : null);
  if (!initial) return { skipped: "消息不在任务空间内", quiet: true };
  const userId = await resourceAccount(ctx, spaceId);
  const initialRefs = json<Record<string, ResourceRef>>(initial.resources, {}), ref = initialRefs[key];
  if (!ref || ref.file !== file || ref.parse?.status === "done") return { skipped: "附件已变化或已解析", quiet: true };
  if (ref.parse?.runId && ref.parse.runId !== ctx.run.id) {
    const previous = await one<{ status: string; user_id: string | null }>(app.db, "select status,user_id from runs where id=?", ref.parse.runId);
    if (previous && ["queued", "running"].includes(previous.status)) return { skipped: "附件已有解析任务", quiet: true };
    if (previous?.user_id && previous.user_id !== userId) throw new HttpError(403, "原附件由其他账号采集");
    ref.parse = { status: "pending", runId: ctx.run.id };
    await run(app.db, "update lark_messages set resources=? where message_id=?", JSON.stringify(initialRefs), messageId);
  }
  const current = async () => {
    const row = await read(initial.source_id);
    const refs = json<Record<string, ResourceRef>>(row?.resources, {});
    return row && refs[key]?.file === file && refs[key]?.parse?.runId === ctx.run.id ? { row, refs } : null;
  };
  if (!await current()) return { skipped: "附件已变化", quiet: true };
  try {
    const material = await prepareFileImport(app, spaceId, join(app.filesDir, file), { uri: `lark:${chatId}/${messageId}/${key}/${name ?? file}`, signal: ctx.signal, archive: true, user: userId });
    if (!material) throw new Error("附件暂不支持内容解析，原文件已保存");
    const { scheduleIngest } = await import("../../../../kernel/agent/jobs.ts");
    ctx.signal.throwIfAborted();
    const arriving = { ...material, captureUserId: userId }, by = { userId };
    // Plugins look first, which takes waiting for; else all of it is one write below.
    if (!await nothingOn(app) && !await current()) return { skipped: "附件已变化", quiet: true };
    const seen = await nothingOn(app) ? null : await materialIntake().bringIn(app, arriving, by);
    // Store the material, its citation, the parse marker and the follow-up together.
    return await tx(app.db, async () => {
      const latest = await current();
      if (!latest) return { skipped: "附件已变化", quiet: true };
      if (await resourceAccount(ctx, spaceId) !== userId) throw new HttpError(403, "解析期间采集账号已变化");
      const imported = seen ?? (await materialIntake().bringInNow(app, arriving, by))!;
      // Keep citation line numbers stable when linking the parsed source to its original message.
      const source = await one<{ id: string; space_id: string; uri: string; title: string; text: string; meta: string }>(app.db, "select * from sources where id=? and deleted_at is null", latest.row.source_id);
      if (source && latest.row.line) {
        const lines = source.text.split("\n"), i = latest.row.line - 1;
        if (lines[i]?.endsWith(`(${messageId})`) && !lines[i].includes(`src:${imported.id}`)) {
          lines[i] = lines[i].slice(0, -`(${messageId})`.length) + `→ src:${imported.id} (${messageId})`;
          await upsertSource(app, { spaceId: source.space_id, kind: "chat", uri: source.uri, title: source.title, text: lines.join("\n"), meta: json(source.meta, {}) });
        }
      }
      latest.refs[key] = { ...latest.refs[key], sourceId: imported.id, parse: { status: "done", runId: ctx.run.id } };
      // Something in it was covered: the file as it was sent is not kept either.
      if (imported.covered) delete latest.refs[key].file;
      await scheduleIngest(app, spaceId, [imported.id], "已保存附件解析完成");
      await run(app.db, "update lark_messages set resources=? where message_id=?", JSON.stringify(latest.refs), messageId);
      return { sourceId: imported.id, file };
    });
  } catch (e) {
    const latest = await current();
    const save = (refs: Record<string, ResourceRef>) => run(app.db, "update lark_messages set resources=? where message_id=?", JSON.stringify(refs), messageId);
    if (latest && e instanceof LeftOut) {
      delete latest.refs[key];
      await save(latest.refs);
      await materialIntake().dropFile(app, file);
      return { skipped: e.message, quiet: true };
    }
    if (latest && e instanceof MaterialHeld) {
      const again = await createRun(app, { kind: "lark-resource-parse", userId, spaceId, title: ctx.run.title, lane: "lark-resource-parse", input: ctx.run.input, notBefore: new Date(Date.now() + 10 * 60_000).toISOString() });
      latest.refs[key].parse = { status: "pending", runId: again.id };
      await save(latest.refs);
      return { skipped: e.message, quiet: true };
    }
    if (latest) {
      latest.refs[key].parse = { status: "failed", runId: ctx.run.id, error: (e as Error).message.slice(0, 500) };
      await run(app.db, "update lark_messages set resources=? where message_id=?", JSON.stringify(latest.refs), messageId);
    }
    throw e;
  }
}
