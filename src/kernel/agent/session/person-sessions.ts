import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { json, now } from "../../../core/util.ts";
import { OWNER } from "../../../core/users.ts";
import type { Thread } from "./threads.ts";

/**
 * The agent sessions of one conversation, one per person (table `conversation_sessions`).
 *
 * A backend session's context holds what that person's tools returned (their spaces, memories,
 * command output), so it only ever continues under the same person. When A, B and A take turns in a
 * group, A's second turn resumes A's own session instead of starting over. At most `MAX_PEOPLE`
 * people keep one per conversation, least recently used first out. The conversation's
 * `agent_profile` / `agent_session` / `agent_cwd` / `agent_turns` columns are kept as a copy of the
 * most recently used entry (status, sync and older readers); a conversation from before this table
 * has only those columns and its one session becomes the entry of whoever its key names.
 */
export const MAX_PEOPLE = 3;

export type PersonState = {
  /** Actual model confirmed by this session's backend, alongside its original selection key. */
  model?: string;
  /** The instruction scenes the session was last given (sessions.ts sends an update when they change). */
  scene?: string;
  /** The focus block the session last saw, and at which of its turns. */
  focusSeen?: { hash: string; turn: number };
  /** 这个会话已经读过的消息模板和“给谁看”（../answer/runs.ts）：没变就不重复正文。 */
  answerSeen?: { template: string; audience: string; document?: string };
  /** The space the person's turns ran in: a session made in another space is not continued. */
  space?: string;
  /** Prior and linked conversations readable when this session was built. */
  historyScope?: string;
  /** The last message of the person's last turn: what others said after it is shown on resume. */
  lastMessageAt?: string;
};
export type PersonSession = { person: string; key: string; session: string | null; cwd: string | null; turns: number; lastUsedAt: string; state: PersonState };
type Row = { conversation_id: string; person: string; session_key: string; agent_session: string | null; cwd: string | null; turns: number; state: string; last_used_at: string };

const toEntry = (r: Row): PersonSession => ({ person: r.person, key: r.session_key, session: r.agent_session, cwd: r.cwd, turns: r.turns, lastUsedAt: r.last_used_at, state: json(r.state, {}) });

const KEY_MARK = /^(acct:|credential:|http:|member-specified$|item-step$)/;
/** Whose session a key is: sessions.ts appends `|<userId>` after the effort for anyone but the owner. */
export function personOfKey(key: string | null | undefined) {
  const part = key?.split("|")[5];
  return part && !KEY_MARK.test(part) ? part : OWNER;
}

/** Who wrote a message, in the same terms as a turn's person (a colleague by their Feishu id). */
export function personOfMessage(meta: Record<string, unknown>) {
  if (typeof meta.asker === "string") return `guest:${String(meta.larkSenderId ?? meta.askerId ?? "")}`;
  return typeof meta.userId === "string" ? meta.userId : OWNER;
}

/** A member who was disabled or removed: their sessions are not continued and are cleaned up. */
async function inactive(app: App, person: string) {
  if (person === OWNER || person.startsWith("guest:")) return false;
  return !await one(app.db, "select 1 from users where id = ? and disabled_at is null and status = 'active'", person);
}

/** Copy the most recently used entry to the conversation's own columns (or clear them when none is left). */
export async function syncLatest(app: App, conversationId: string) {
  const r = await one<Row>(app.db, "select * from conversation_sessions where conversation_id = ? order by last_used_at desc limit 1", conversationId);
  await run(app.db, "update conversations set agent_profile = ?, agent_session = ?, agent_cwd = ?, agent_turns = ? where id = ?",
    r?.session_key ?? null, r?.agent_session ?? null, r?.cwd ?? null, r?.turns ?? 0, conversationId);
}

/** The people's sessions of a conversation, most recently used first. */
export async function personSessions(app: App, t: Thread): Promise<PersonSession[]> {
  let rows = await all<Row>(app.db, "select * from conversation_sessions where conversation_id = ? order by last_used_at desc", t.id);
  if (!rows.length && t.agentSession && t.agentProfile) {
    // Saved before sessions were kept per person: its one session is the entry of whoever its key names.
    const state: PersonState = { ...(t.settings.instructionScene ? { scene: t.settings.instructionScene } : {}), ...(t.settings.focusSeen ? { focusSeen: t.settings.focusSeen } : {}) };
    await run(app.db, "insert or ignore into conversation_sessions(conversation_id,person,session_key,agent_session,cwd,turns,state,last_used_at) values(?,?,?,?,?,?,?,?)",
      t.id, personOfKey(t.agentProfile), t.agentProfile, t.agentSession, t.agentCwd, t.agentTurns, JSON.stringify(state), t.updatedAt);
    rows = await all<Row>(app.db, "select * from conversation_sessions where conversation_id = ? order by last_used_at desc", t.id);
  }
  const gone = await seqFilter(rows, (r) => inactive(app, r.person));
  if (gone.length) {
    for (const r of gone) await run(app.db, "delete from conversation_sessions where conversation_id = ? and person = ?", t.id, r.person);
    await syncLatest(app, t.id);
  }
  return rows.filter((r) => !gone.includes(r)).map(toEntry);
}

/**
 * Save the person's entry after a turn. Returns the entries pushed out (more than MAX_PEOPLE people),
 * whose backend sessions the caller retires; the periodic sweep (session-cleanup.ts) also catches them.
 */
export async function savePersonSession(app: App, conversationId: string, entry: Omit<PersonSession, "lastUsedAt">): Promise<PersonSession[]> {
  await run(app.db, `insert into conversation_sessions(conversation_id,person,session_key,agent_session,cwd,turns,state,last_used_at) values(?,?,?,?,?,?,?,?)
    on conflict(conversation_id,person) do update set session_key = excluded.session_key, agent_session = excluded.agent_session, cwd = excluded.cwd,
      turns = excluded.turns, state = excluded.state, last_used_at = excluded.last_used_at`,
  conversationId, entry.person, entry.key, entry.session, entry.cwd, entry.turns, JSON.stringify(entry.state), now());
  const rows = await all<Row>(app.db, "select * from conversation_sessions where conversation_id = ? order by last_used_at desc", conversationId);
  const evicted = rows.filter((r) => r.person !== entry.person).slice(MAX_PEOPLE - 1);
  for (const r of evicted) await run(app.db, "delete from conversation_sessions where conversation_id = ? and person = ?", conversationId, r.person);
  await syncLatest(app, conversationId);
  return evicted.map(toEntry);
}

/** Forget every person's session of a conversation (/compact, /space, /link): the next turns start afresh. */
export async function clearPersonSessions(app: App, conversationId: string) {
  await run(app.db, "delete from conversation_sessions where conversation_id = ?", conversationId);
}

/**
 * Entries nothing may continue any more: of deleted conversations and of members who were disabled
 * or removed. Their sessions are then unreferenced and the sweep retires them (session-cleanup.ts).
 */
export async function pruneUnusableSessions(app: App) {
  await run(app.db, "delete from conversation_sessions where conversation_id not in (select id from conversations)");
  const gone = await all<{ conversation_id: string; person: string }>(app.db,
    `select conversation_id, person from conversation_sessions where person != ? and person not like 'guest:%'
       and person not in (select id from users where disabled_at is null and status = 'active')`, OWNER);
  for (const r of gone) await run(app.db, "delete from conversation_sessions where conversation_id = ? and person = ?", r.conversation_id, r.person);
  for (const id of new Set(gone.map((r) => r.conversation_id))) await syncLatest(app, id);
}
