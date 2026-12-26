import type { App } from "../../../../core/app.ts";
import { hostCaptureSpace } from "../../../../kernel/identity/capture-space.ts";
import { all, one, run } from "../../../../core/db.ts";
import { HttpError, json } from "../../../../core/util.ts";
import { materialIntake } from "../../../../kernel/identity/capture/arriving.ts";
import { LeftOut } from "../../../../kernel/identity/capture/rules.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { type MeetingPlan, getRow, peopleOf, update } from "./join.ts";
import { type Row, str, botCall, type NormEvent, ms, person } from "./api.ts";

type Line = { key: string; at: number; kind: string; speaker: string; speakerId?: string; text: string };

/** Turn events into the lines of the record (and say who left, what was shared, which chat messages came in). */
export function linesOf(events: NormEvent[]) {
  const lines: Line[] = [];
  const shares: { url: string; title: string }[] = [];
  for (const e of events) {
    for (const it of e.items.length ? e.items : [{}]) {
      const p = person(it, e);
      const at = ms(it.start_time ?? it.begin_time ?? it.send_time ?? it.time ?? it.join_time ?? it.leave_time) ?? e.at;
      const who = p?.name ?? "?";
      switch (e.type) {
        case "transcript_received": {
          const text = str(it.text ?? it.content ?? it.sentence ?? it.transcript);
          if (text) lines.push({ key: `t:${it.sentence_id ?? it.id ?? `${e.id}:${at}`}`, at, kind: "transcript", speaker: who, speakerId: p?.id, text });
          break;
        }
        case "chat_received": {
          const reaction = Number(it.message_type) === 3;
          const text = str(it.content ?? it.text ?? it.message);
          if (text) lines.push({ key: `c:${it.message_id ?? `${e.id}:${at}`}`, at, kind: reaction ? "reaction" : "chat", speaker: who, speakerId: p?.id, text: reaction ? `[表情 ${text}]` : text });
          break;
        }
        case "participant_joined":
        case "participant_left":
          if (p) {
            lines.push({ key: `${e.type === "participant_joined" ? "j" : "l"}:${e.id}:${p.id ?? p.name}`, at, kind: e.type === "participant_joined" ? "join" : "leave", speaker: p.name, speakerId: p.id, text: e.type === "participant_joined" ? "加入会议" : "离开会议" });
          }
          break;
        case "magic_share_started": {
          const doc = it.share_doc ?? {};
          const url = str(doc.url ?? it.url);
          const title = str(doc.title ?? it.title) ?? url ?? "（文档）";
          lines.push({ key: `s:${it.share_id ?? e.id}`, at, kind: "share", speaker: who, speakerId: p?.id, text: `开始共享《${title}》${url ? ` ${url}` : ""}` });
          if (url) shares.push({ url, title });
          break;
        }
        case "magic_share_ended":
          lines.push({ key: `se:${it.share_id ?? e.id}`, at, kind: "share", speaker: who, speakerId: p?.id, text: "结束共享" });
          break;
      }
    }
  }
  return { lines, shares };
}

export async function saveLines(app: App, id: string, lines: Line[]) {
  let seq = (await one<{ n: number }>(app.db, "select coalesce(max(seq), 0) as n from lark_meeting_lines where meeting_id = ?", id))?.n ?? 0;
  const added = new Set<string>();
  for (const l of lines) {
    const prev = await one<{ text: string }>(app.db, "select text from lark_meeting_lines where meeting_id = ? and key = ?", id, l.key);
    if (prev) {
      // A transcript sentence is revised as it is recognised: the latest text wins, its place stays.
      if (prev.text !== l.text) await run(app.db, "update lark_meeting_lines set text = ? where meeting_id = ? and key = ?", l.text, id, l.key);
      continue;
    }
    await run(app.db, "insert into lark_meeting_lines(meeting_id, key, seq, at_ms, kind, speaker, speaker_id, text) values(?,?,?,?,?,?,?,?)", id, l.key, ++seq, l.at, l.kind, l.speaker, l.speakerId ?? null, l.text);
    added.add(l.key);
  }
  /** Lines seen for the first time (batches overlap, and a new reader starts over). */
  return added;
}

export type LineRow = { seq: number; at_ms: number; kind: string; speaker: string; text: string };
const clock = (msTime: number) => new Date(msTime).toLocaleTimeString("zh-CN", { hour12: false });
export function lineText(l: LineRow) {
  const when = `[${clock(l.at_ms)}]`;
  if (l.kind === "transcript") return `${when} ${l.speaker}：${l.text}`;
  if (l.kind === "chat" || l.kind === "reaction") return `${when} ${l.speaker}（会中聊天）：${l.text}`;
  return `${when} ${l.speaker} ${l.text}`;
}

/** Compare distinct lines of minutes with what was already heard, ignoring headings and whitespace. */
function substantialMinutes(lines: LineRow[], minutes: string) {
  const normalize = (line: string) => line.replace(/^\s*[-*]\s+/, "").replace(/\s+/g, "");
  const seen = new Set(lines.flatMap(l => [l.text, `${l.speaker}：${l.text}`, lineText(l)]).map(normalize));
  let added = 0;
  for (const line of minutes.split("\n")) {
    if (line.trimStart().startsWith("#")) continue;
    const key = normalize(line);
    if (seen.has(key)) continue;
    seen.add(key);
    added += key.length;
    if (added >= 200) return true;
  }
  return false;
}

/** The meeting as one source: who, when, and every line in order (minutes appended once they exist). */
/** Null when it is not to be kept. */
export async function writeSource(app: App, row: Row, minutes?: string) {
  const plan = row.plan ? json<MeetingPlan>(row.plan, null as never) : null;
  if (!plan?.record) return null;
  const lines = await all<LineRow>(app.db, "select seq, at_ms, kind, speaker, text from lark_meeting_lines where meeting_id = ? order by at_ms, seq", row.meeting_id);
  const people = peopleOf(row);
  const day = row.started_at.slice(0, 10);
  const text = [
    `# 会议：${row.topic || "无标题"}`,
    [`- 会议号：${row.meeting_no ?? "—"}`, `- 开始：${new Date(row.started_at).toLocaleString("zh-CN", { hour12: false })}`, row.ended_at ? `- 结束：${new Date(row.ended_at).toLocaleString("zh-CN", { hour12: false })}` : "- 进行中", people.length ? `- 参会：${people.map((p) => p.name).join("、")}` : ""].filter(Boolean).join("\n"),
    lines.length || !minutes ? `## 会中记录\n\n${lines.length ? lines.map(lineText).join("\n") : "（还没有记录）"}` : "",
    minutes ? `## 妙记\n\n${minutes}` : "",
  ].filter(Boolean).join("\n\n");
  const r = await materialIntake().bringIn(app, { archive: true, spaceId: row.space_id ?? await hostCaptureSpace(app, "lark"), kind: "meeting", uri: `lark:meeting:${row.meeting_id}`, title: `会议：${row.topic || "无标题"}（${day}）`, text, meta: { via: "lark-meeting", meetingId: row.meeting_id, meetingNo: row.meeting_no, rule: plan.ruleId } }, { userId: (await hostAccount(app)).userId }).catch((e) => { if (e instanceof LeftOut) return null; throw e; });
  if (!r) return null;
  if (r.id !== row.source_id) await update(app, row.meeting_id, { source_id: r.id });
  return { ...r, substantial: !!minutes && substantialMinutes(lines, minutes) };
}

/** A line into the meeting chat as the bot (meeting-answers.ts decides when). */
export async function sendMeetingMessage(app: App, meetingId: string, bot: string, text: string) {
  const row = await getRow(app, meetingId);
  if (!row || row.status !== "listening") throw new HttpError(400, "这场会议已经不在旁听中");
  await botCall(bot, "POST", "/open-apis/vc/v1/bots/message", { data: { meeting_id: meetingId, content: text, msg_type: "text" } });
}

/** A reaction in the meeting (“稍等”, “OK”) as the bot. */
export async function sendMeetingReaction(app: App, meetingId: string, bot: string, emoji: string) {
  await botCall(bot, "POST", "/open-apis/vc/v1/bots/message", { data: { meeting_id: meetingId, content: emoji, msg_type: "reaction" } });
}

/** One line as it reads now (a transcript sentence keeps being revised). */
export async function meetingLine(app: App, meetingId: string, key: string) {
  const r = await one<{ key: string; at_ms: number; kind: string; speaker: string; speaker_id: string | null; text: string }>(app.db, "select key, at_ms, kind, speaker, speaker_id, text from lark_meeting_lines where meeting_id = ? and key = ?", meetingId, key);
  return r ? { key: r.key, at: r.at_ms, kind: r.kind, speaker: r.speaker, speakerId: r.speaker_id ?? undefined, text: r.text } : null;
}

/** The last `n` lines of the meeting, as the agents read them. */
export async function meetingLinesText(app: App, meetingId: string, n: number) {
  const rows = await all<LineRow>(app.db, "select seq, at_ms, kind, speaker, text from lark_meeting_lines where meeting_id = ? order by at_ms desc, seq desc limit ?", meetingId, n);
  return rows.reverse().map(lineText).join("\n");
}
