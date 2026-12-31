import type { App } from "../../core/app.ts";
import { all, run, stmt, type SqlStatement } from "../../core/db.ts";
import { spaceContentTables } from "../../core/spaces.ts";
import { now } from "../../core/util.ts";
import { mergeSources } from "../../context/sources/links/duplicates.ts";

export type Pair = { from: string; into: string; dir: string };
type Source = { id: string; uri: string; origin_key: string | null; deleted_at: string | null };

export async function sourceConflicts(app: App, { from, into }: Pair) {
  const rows = (space: string) => all<Source>(app.db, "select id,uri,origin_key,deleted_at from sources where space_id = ? order by id", space);
  const target = await rows(into);
  const uris = new Map(target.map(s => [s.uri, s]));
  const origins = new Map(target.filter(s => s.origin_key && !s.deleted_at).map(s => [s.origin_key, s]));
  return (await rows(from)).flatMap(s => {
    const same = uris.get(s.uri);
    const keep = !s.deleted_at && (same && !same.deleted_at ? same : s.origin_key && origins.get(s.origin_key));
    if (!same && !keep) return [];
    // A tombstone also occupies (space_id,uri). Free the live address without losing the tombstone.
    return [{ id: s.id, mergeInto: keep ? keep.id : null, tombstone: same ? (s.deleted_at || keep ? s.id : same.id) : null }];
  });
}

/** Pair each preview query with the write it describes. The SQL stays visible to the dialect checks. */
export async function mergeRows(app: App, pair: Pair, apply: boolean) {
  const db = app.db;
  const { from, into, dir } = pair;
  const prefix = dir ? dir + "/" : "";
  const present = new Set(await spaceContentTables(app, true));
  const counts: Record<string, number> = {};
  const kept: Record<string, number> = {};
  async function conflict(name: string, count: SqlStatement, drop?: SqlStatement, ...args: string[]) {
    if (apply) await drop?.run(...(name === "decision_plan_layers" ? [now()] : []), from, into, ...args);
    else kept[name] = Number((await count.get(from, into, ...args))!.n);
  }
  await conflict("capture_blocks",
    stmt(db, `select count(*) n from capture_blocks where space_id = ? and exists
      (select 1 from capture_blocks b where b.space_id = ? and b.ref = capture_blocks.ref and b.user_id = capture_blocks.user_id)`),
    stmt(db, `delete from capture_blocks where space_id = ? and exists
      (select 1 from capture_blocks b where b.space_id = ? and b.ref = capture_blocks.ref and b.user_id = capture_blocks.user_id)`));
  await conflict("git_commit_cursors",
    stmt(db, `select count(*) n from git_commit_cursors where space_id = ? and exists
      (select 1 from git_commit_cursors b where b.space_id = ? and b.branch = git_commit_cursors.branch)`),
    stmt(db, `delete from git_commit_cursors where space_id = ? and exists
      (select 1 from git_commit_cursors b where b.space_id = ? and b.branch = git_commit_cursors.branch)`));
  await conflict("item_provider_targets",
    stmt(db, `select count(*) n from item_provider_targets where space_id = ? and exists
      (select 1 from item_provider_targets b where b.space_id = ? and b.scope = item_provider_targets.scope and b.provider = item_provider_targets.provider and b.target = item_provider_targets.target)`),
    stmt(db, `delete from item_provider_targets where space_id = ? and exists
      (select 1 from item_provider_targets b where b.space_id = ? and b.scope = item_provider_targets.scope and b.provider = item_provider_targets.provider and b.target = item_provider_targets.target)`));
  await conflict("lark_kb_failures",
    stmt(db, `select count(*) n from lark_kb_failures where space_id = ? and exists
      (select 1 from lark_kb_failures b where b.space_id = ? and b.url = lark_kb_failures.url and b.part = lark_kb_failures.part)`),
    stmt(db, `delete from lark_kb_failures where space_id = ? and exists
      (select 1 from lark_kb_failures b where b.space_id = ? and b.url = lark_kb_failures.url and b.part = lark_kb_failures.part)`));
  await conflict("memory_folders",
    stmt(db, `select count(*) n from memory_folders where space_id = ? and exists
      (select 1 from memory_folders b where b.space_id = ? and b.path = memory_folders.path)`),
    stmt(db, `delete from memory_folders where space_id = ? and exists
      (select 1 from memory_folders b where b.space_id = ? and b.path = memory_folders.path)`));
  await conflict("page_aliases",
    stmt(db, `select count(*) n from page_aliases where space_id = ? and exists
      (select 1 from page_aliases b where b.space_id = ? and b.alias = page_aliases.alias)`),
    stmt(db, `delete from page_aliases where space_id = ? and exists
      (select 1 from page_aliases b where b.space_id = ? and b.alias = page_aliases.alias)`));
  await conflict("page_helps",
    stmt(db, `select count(*) n from page_helps where space_id = ? and exists
      (select 1 from page_helps b where b.space_id = ? and b.slug = ? || page_helps.slug and b.day = page_helps.day)`),
    stmt(db, `delete from page_helps where space_id = ? and exists
      (select 1 from page_helps b where b.space_id = ? and b.slug = ? || page_helps.slug and b.day = page_helps.day)`), prefix);
  await conflict("page_reads",
    stmt(db, `select count(*) n from page_reads where space_id = ? and exists
      (select 1 from page_reads b where b.space_id = ? and b.slug = ? || page_reads.slug and b.day = page_reads.day)`),
    stmt(db, `delete from page_reads where space_id = ? and exists
      (select 1 from page_reads b where b.space_id = ? and b.slug = ? || page_reads.slug and b.day = page_reads.day)`), prefix);
  await conflict("peer_shares",
    stmt(db, `select count(*) n from peer_shares where space_id = ? and exists
      (select 1 from peer_shares b where b.space_id = ? and b.user_id = peer_shares.user_id)`),
    stmt(db, `delete from peer_shares where space_id = ? and exists
      (select 1 from peer_shares b where b.space_id = ? and b.user_id = peer_shares.user_id)`));
  await conflict("pulled_repositories",
    stmt(db, `select count(*) n from pulled_repositories where space_id = ? and exists
      (select 1 from pulled_repositories b where b.space_id = ? and b.checkout = pulled_repositories.checkout)`),
    stmt(db, `delete from pulled_repositories where space_id = ? and exists
      (select 1 from pulled_repositories b where b.space_id = ? and b.checkout = pulled_repositories.checkout)`));
  await conflict("source_entries",
    stmt(db, `select count(*) n from source_entries where space_id = ? and exists
      (select 1 from source_entries b where b.space_id = ? and b.source_id = source_entries.source_id and b.revoked_at is null and source_entries.revoked_at is null)`),
    stmt(db, `delete from source_entries where space_id = ? and exists
      (select 1 from source_entries b where b.space_id = ? and b.source_id = source_entries.source_id and b.revoked_at is null and source_entries.revoked_at is null)`));
  await conflict("source_node_levels",
    stmt(db, `select count(*) n from source_node_levels where space_id = ? and exists
      (select 1 from source_node_levels b where b.space_id = ? and b.node_key = source_node_levels.node_key)`),
    stmt(db, `delete from source_node_levels where space_id = ? and exists
      (select 1 from source_node_levels b where b.space_id = ? and b.node_key = source_node_levels.node_key)`));
  await conflict("uidesign_pairs",
    stmt(db, `select count(*) n from uidesign_pairs where space_id = ? and exists
      (select 1 from uidesign_pairs b where b.space_id = ? and b.baseline = uidesign_pairs.baseline and b.page = uidesign_pairs.page and b.root = uidesign_pairs.root)`),
    stmt(db, `delete from uidesign_pairs where space_id = ? and exists
      (select 1 from uidesign_pairs b where b.space_id = ? and b.baseline = uidesign_pairs.baseline and b.page = uidesign_pairs.page and b.root = uidesign_pairs.root)`));
  await conflict("wiki_coverage_tries",
    stmt(db, `select count(*) n from wiki_coverage_tries where space_id = ? and exists
      (select 1 from wiki_coverage_tries b where b.space_id = ? and b.source_id = wiki_coverage_tries.source_id and b.at = wiki_coverage_tries.at)`),
    stmt(db, `delete from wiki_coverage_tries where space_id = ? and exists
      (select 1 from wiki_coverage_tries b where b.space_id = ? and b.source_id = wiki_coverage_tries.source_id and b.at = wiki_coverage_tries.at)`));
  await conflict("space_members",
    stmt(db, `select count(*) n from space_members where space_id = ? and exists
      (select 1 from space_members b where b.space_id = ? and b.user_id = space_members.user_id)`));
  await conflict("source_locations",
    stmt(db, `select count(*) n from source_locations where origin_space = ? and exists
      (select 1 from source_locations b where b.origin_space = ? and b.uri = source_locations.uri)`),
    stmt(db, `delete from source_locations where origin_space = ? and exists
      (select 1 from source_locations b where b.origin_space = ? and b.uri = source_locations.uri)`));

  await conflict("decision_plan_layers",
    stmt(db, `select count(*) n from decision_plan_layers where scope='space' and scope_id=? and status='active' and exists
      (select 1 from decision_plan_layers b where b.scope='space' and b.scope_id=? and b.task=decision_plan_layers.task and b.status='active')`),
    stmt(db, `update decision_plan_layers set status='reverted',reverted_at=? where scope='space' and scope_id=? and status='active' and exists
      (select 1 from decision_plan_layers b where b.scope='space' and b.scope_id=? and b.task=decision_plan_layers.task and b.status='active')`));

  // Sources and pages move separately. deleteSpace removes A's memberships.
  async function table(name: string, count: SqlStatement, move?: SqlStatement, ...args: string[]) {
    if (!name.includes(".") && !present.has(name)) return;
    if (apply) await move?.run(into, ...args, from);
    else counts[name] = Number((await count.get(from, ...(name === "chunks" ? [from] : [])))!.n);
  }
  await table("agent_work_tasks", stmt(db, "select count(*) n from agent_work_tasks where space_id = ?"),
    stmt(db, "update agent_work_tasks set space_id = ? where space_id = ?"));
  await table("ask_vectors", stmt(db, "select count(*) n from ask_vectors where space_id = ?"),
    stmt(db, "update ask_vectors set space_id = ? where space_id = ?"));
  await table("batch_results", stmt(db, "select count(*) n from batch_results where space_id = ?"),
    stmt(db, "update batch_results set space_id = ? where space_id = ?"));
  await table("browser_watches", stmt(db, "select count(*) n from browser_watches where space_id = ?"),
    stmt(db, "update browser_watches set space_id = ? where space_id = ?"));
  await table("capture_blocks", stmt(db, "select count(*) n from capture_blocks where space_id = ?"),
    stmt(db, "update capture_blocks set space_id = ? where space_id = ?"));
  await table("cards", stmt(db, "select count(*) n from cards where space_id = ?"),
    stmt(db, "update cards set space_id = ? where space_id = ?"));
  await table("change_log", stmt(db, "select count(*) n from change_log where space_id = ?"),
    stmt(db, "update change_log set space_id = ? where space_id = ?"));
  await table("chunks", stmt(db, "select (select count(*) from chunks where space_id = ? and embedding is null) + (select count(*) from chunks where space_id = ? and embedding is not null) n"),
    stmt(db, "update chunks set space_id = ? where space_id = ?"));
  await table("ci_watches", stmt(db, "select count(*) n from ci_watches where space_id = ?"),
    stmt(db, "update ci_watches set space_id = ? where space_id = ?"));
  await table("cite_anchors", stmt(db, "select count(*) n from cite_anchors where space_id = ?"),
    stmt(db, "update cite_anchors set space_id = ? where space_id = ?"));
  await table("code_refs", stmt(db, "select count(*) n from code_refs where space_id = ?"),
    stmt(db, "update code_refs set space_id = ? where space_id = ?"));
  await table("conversations", stmt(db, "select count(*) n from conversations where space_id = ?"),
    stmt(db, "update conversations set space_id = ? where space_id = ?"));
  await table("data_queries", stmt(db, "select count(*) n from data_queries where space_id = ?"),
    stmt(db, "update data_queries set space_id = ? where space_id = ?"));
  await table("designs", stmt(db, "select count(*) n from designs where space_id = ?"),
    stmt(db, "update designs set space_id = ? where space_id = ?"));
  await table("digest_jobs", stmt(db, "select count(*) n from digest_jobs where space_id = ?"),
    stmt(db, "update digest_jobs set space_id = ? where space_id = ?"));
  await table("distill_leads", stmt(db, "select count(*) n from distill_leads where space_id = ?"),
    stmt(db, "update distill_leads set space_id = ? where space_id = ?"));
  await table("distill_nominations", stmt(db, "select count(*) n from distill_nominations where space_id = ?"),
    stmt(db, "update distill_nominations set space_id = ?, ready_since = null where space_id = ?"));
  await table("erasure_items", stmt(db, "select count(*) n from erasure_items where space_id = ?"),
    stmt(db, "update erasure_items set space_id = ? where space_id = ?"));
  // 来源空间和运行范围都会变化。保留旧范围摘要作审计，未完成的线索不自动带到新范围建题。
  await table("eval_leads", stmt(db, "select count(*) n from eval_leads where space_id = ?"),
    stmt(db, `update eval_leads set space_id = ?,
      note = case when state in ('waiting','candidate','queued') then '来源空间已合并，需按当前范围重新核实' else note end,
      updated_at = case when state in ('waiting','candidate','queued') then ? else updated_at end,
      state = case when state in ('waiting','candidate','queued') then 'blocked' else state end where space_id = ?`), now());
  // 移入的专题先停用。保留原修订的含义，重新试算后才能占用目标空间里的唯一位置。
  if (apply) await run(db, "update topic_watches set enabled=0,issue='moved',next_scan=null where topic_id in (select id from topic_heads where space_id=?)", from);
  await table("topic_heads", stmt(db, "select count(*) n from topic_heads where space_id = ?"),
    stmt(db, "update topic_heads set space_id = ?, enabled = 0, meaning = id where space_id = ?"));
  await table("topic_subjects", stmt(db, "select count(*) n from topic_subjects where space_id = ?"),
    stmt(db, "update topic_subjects set space_id = ?, enabled = 0, identity_hash = id where space_id = ?"));
  await table("eval_cases", stmt(db, "select count(*) n from eval_cases where space_id = ?"),
    stmt(db, "update eval_cases set space_id = ? where space_id = ?"));
  await table("git_commit_cursors", stmt(db, "select count(*) n from git_commit_cursors where space_id = ?"),
    stmt(db, "update git_commit_cursors set space_id = ? where space_id = ?"));
  await table("improve_goals", stmt(db, "select count(*) n from improve_goals where space_id = ?"),
    stmt(db, "update improve_goals set space_id = ? where space_id = ?"));
  await table("incidents", stmt(db, "select count(*) n from incidents where space_id = ?"),
    stmt(db, "update incidents set space_id = ? where space_id = ?"));
  await table("item_provider_targets", stmt(db, "select count(*) n from item_provider_targets where space_id = ?"),
    stmt(db, "update item_provider_targets set space_id = ? where space_id = ?"));
  await table("items", stmt(db, "select count(*) n from items where space_id = ?"),
    stmt(db, "update items set space_id = ? where space_id = ?"));
  await table("lark_doc_subscriptions", stmt(db, "select count(*) n from lark_doc_subscriptions where space_id = ?"),
    stmt(db, "update lark_doc_subscriptions set space_id = ? where space_id = ?"));
  await table("lark_kb_failures", stmt(db, "select count(*) n from lark_kb_failures where space_id = ?"),
    stmt(db, "update lark_kb_failures set space_id = ? where space_id = ?"));
  await table("lark_kb_pending", stmt(db, "select count(*) n from lark_kb_pending where space_id = ?"),
    stmt(db, "update lark_kb_pending set space_id = ? where space_id = ?"));
  await table("lark_kb_reads", stmt(db, "select count(*) n from lark_kb_reads where space_id = ?"),
    stmt(db, "update lark_kb_reads set space_id = ? where space_id = ?"));
  await table("lark_meetings", stmt(db, "select count(*) n from lark_meetings where space_id = ?"),
    stmt(db, "update lark_meetings set space_id = ? where space_id = ?"));
  await table("learn_goals", stmt(db, "select count(*) n from learn_goals where space_id = ?"),
    stmt(db, "update learn_goals set space_id = ? where space_id = ?"));
  await table("listen_contexts", stmt(db, "select count(*) n from listen_contexts where space_id = ?"),
    stmt(db, "update listen_contexts set space_id = ? where space_id = ?"));
  await table("long_tasks", stmt(db, "select count(*) n from long_tasks where space_id = ?"),
    stmt(db, "update long_tasks set space_id = ? where space_id = ?"));
  await table("memories", stmt(db, "select count(*) n from memories where space_id = ?"),
    stmt(db, "update memories set space_id = ? where space_id = ?"));
  await table("memory_folders", stmt(db, "select count(*) n from memory_folders where space_id = ?"),
    stmt(db, "update memory_folders set space_id = ? where space_id = ?"));
  await table("memory_rejections", stmt(db, "select count(*) n from memory_rejections where space_id = ?"),
    stmt(db, "update memory_rejections set space_id = ? where space_id = ?"));
  await table("metrics", stmt(db, "select count(*) n from metrics where space_id = ?"),
    stmt(db, "update metrics set space_id = ? where space_id = ?"));
  await table("mock_proposals", stmt(db, "select count(*) n from mock_proposals where space_id = ?"),
    stmt(db, "update mock_proposals set space_id = ? where space_id = ?"));
  await table("mock_sets", stmt(db, "select count(*) n from mock_sets where space_id = ?"),
    stmt(db, "update mock_sets set space_id = ? where space_id = ?"));
  await table("page_aliases", stmt(db, "select count(*) n from page_aliases where space_id = ?"),
    stmt(db, "update page_aliases set space_id = ?, slug = ? || slug where space_id = ?"), prefix);
  await table("page_corrections", stmt(db, "select count(*) n from page_corrections where space_id = ?"),
    stmt(db, "update page_corrections set space_id = ?, slug = ? || slug where space_id = ?"), prefix);
  await table("page_helps", stmt(db, "select count(*) n from page_helps where space_id = ?"),
    stmt(db, "update page_helps set space_id = ?, slug = ? || slug where space_id = ?"), prefix);
  await table("page_reads", stmt(db, "select count(*) n from page_reads where space_id = ?"),
    stmt(db, "update page_reads set space_id = ?, slug = ? || slug where space_id = ?"), prefix);
  await table("page_vectors", stmt(db, "select count(*) n from page_vectors where space_id = ?"),
    stmt(db, "update page_vectors set space_id = ? where space_id = ?"));
  await table("page_writes", stmt(db, "select count(*) n from page_writes where space_id = ?"),
    stmt(db, "update page_writes set space_id = ?, slug = ? || slug where space_id = ?"), prefix);
  await table("pages", stmt(db, "select count(*) n from pages where space_id = ?"));
  await table("peer_shares", stmt(db, "select count(*) n from peer_shares where space_id = ?"),
    stmt(db, "update peer_shares set space_id = ? where space_id = ?"));
  await table("platform_watches", stmt(db, "select count(*) n from platform_watches where space_id = ?"),
    stmt(db, "update platform_watches set space_id = ? where space_id = ?"));
  await table("plugin_records", stmt(db, "select count(*) n from plugin_records where space_id = ?"),
    stmt(db, "update plugin_records set space_id = ? where space_id = ?"));
  await table("preview_records", stmt(db, "select count(*) n from preview_records where space_id = ?"),
    stmt(db, "update preview_records set space_id = ? where space_id = ?"));
  await table("pulled_repositories", stmt(db, "select count(*) n from pulled_repositories where space_id = ?"),
    stmt(db, "update pulled_repositories set space_id = ? where space_id = ?"));
  await table("quality_audits", stmt(db, "select count(*) n from quality_audits where space_id = ?"),
    stmt(db, "update quality_audits set space_id = ? where space_id = ?"));
  await table("repo_lessons", stmt(db, "select count(*) n from repo_lessons where space_id = ?"),
    stmt(db, "update repo_lessons set space_id = ? where space_id = ?"));
  await table("req_nodes", stmt(db, "select count(*) n from req_nodes where space_id = ?"),
    stmt(db, "update req_nodes set space_id = ? where space_id = ?"));
  await table("req_tests", stmt(db, "select count(*) n from req_tests where space_id = ?"),
    stmt(db, "update req_tests set space_id = ? where space_id = ?"));
  await table("rules", stmt(db, "select count(*) n from rules where space_id = ?"),
    stmt(db, "update rules set space_id = ? where space_id = ?"));
  await table("run_artifacts", stmt(db, "select count(*) n from run_artifacts where space_id = ?"),
    stmt(db, "update run_artifacts set space_id = ? where space_id = ?"));
  await table("runs", stmt(db, "select count(*) n from runs where space_id = ?"),
    stmt(db, "update runs set space_id = ? where space_id = ?"));
  await table("schedules", stmt(db, "select count(*) n from schedules where space_id = ?"),
    stmt(db, "update schedules set space_id = ? where space_id = ?"));
  await table("search_seen", stmt(db, "select count(*) n from search_seen where space_id = ?"),
    stmt(db, "update search_seen set space_id = ? where space_id = ?"));
  await table("shadow_writes", stmt(db, "select count(*) n from shadow_writes where space_id = ?"),
    stmt(db, "update shadow_writes set space_id = ? where space_id = ?"));
  await table("signal_feedback", stmt(db, "select count(*) n from signal_feedback where space_id = ?"),
    stmt(db, "update signal_feedback set space_id = ? where space_id = ?"));
  await table("situation_instances", stmt(db, "select count(*) n from situation_instances where space_id = ?"),
    stmt(db, "update situation_instances set space_id = ? where space_id = ?"));
  await table("source_entries", stmt(db, "select count(*) n from source_entries where space_id = ?"),
    stmt(db, "update source_entries set space_id = ? where space_id = ?"));
  await table("source_node_levels", stmt(db, "select count(*) n from source_node_levels where space_id = ?"),
    stmt(db, "update source_node_levels set space_id = ? where space_id = ?"));
  await table("source_versions", stmt(db, "select count(*) n from source_versions where space_id = ?"),
    stmt(db, "update source_versions set space_id = ? where space_id = ?"));
  await table("sources", stmt(db, "select count(*) n from sources where space_id = ?"));
  await table("space_members", stmt(db, "select count(*) n from space_members where space_id = ?"));
  await table("symbols", stmt(db, "select count(*) n from symbols where space_id = ?"),
    stmt(db, "update symbols set space_id = ? where space_id = ?"));
  await table("team_posts", stmt(db, "select count(*) n from team_posts where space_id = ?"),
    stmt(db, "update team_posts set space_id = ? where space_id = ?"));
  await table("uidesign_briefs", stmt(db, "select count(*) n from uidesign_briefs where space_id = ?"),
    stmt(db, "update uidesign_briefs set space_id = ? where space_id = ?"));
  await table("uidesign_checks", stmt(db, "select count(*) n from uidesign_checks where space_id = ?"),
    stmt(db, "update uidesign_checks set space_id = ? where space_id = ?"));
  await table("uidesign_comments", stmt(db, "select count(*) n from uidesign_comments where space_id = ?"),
    stmt(db, "update uidesign_comments set space_id = ? where space_id = ?"));
  await table("uidesign_findings", stmt(db, "select count(*) n from uidesign_findings where space_id = ?"),
    stmt(db, "update uidesign_findings set space_id = ? where space_id = ?"));
  await table("uidesign_pairs", stmt(db, "select count(*) n from uidesign_pairs where space_id = ?"),
    stmt(db, "update uidesign_pairs set space_id = ? where space_id = ?"));
  await table("uidesign_protos", stmt(db, "select count(*) n from uidesign_protos where space_id = ?"),
    stmt(db, "update uidesign_protos set space_id = ? where space_id = ?"));
  await table("uidesign_spec_proposals", stmt(db, "select count(*) n from uidesign_spec_proposals where space_id = ?"),
    stmt(db, "update uidesign_spec_proposals set space_id = ? where space_id = ?"));
  await table("vector_log", stmt(db, "select count(*) n from vector_log where space_id = ?"),
    stmt(db, "update vector_log set space_id = ? where space_id = ?"));
  await table("web_research_tasks", stmt(db, "select count(*) n from web_research_tasks where space_id = ?"),
    stmt(db, "update web_research_tasks set space_id = ? where space_id = ?"));
  await table("wiki_coverage_tries", stmt(db, "select count(*) n from wiki_coverage_tries where space_id = ?"),
    stmt(db, "update wiki_coverage_tries set space_id = ? where space_id = ?"));
  await table("wiki_node_homes", stmt(db, "select count(*) n from wiki_node_homes where space_id = ?"),
    stmt(db, "update wiki_node_homes set space_id = ? where space_id = ?"));
  await table("wiki_questions", stmt(db, "select count(*) n from wiki_questions where space_id = ?"),
    stmt(db, "update wiki_questions set space_id = ?, page = ? || page where space_id = ?"), prefix);
  await table("decision_plan_layers.scope_id", stmt(db, "select count(*) n from decision_plan_layers where scope='space' and scope_id=?"),
    stmt(db, "update decision_plan_layers set scope_id=? where scope='space' and scope_id=?"));
  await table("spaces.parent_id", stmt(db, "select count(*) n from spaces where parent_id = ?"),
    stmt(db, "update spaces set parent_id = ? where parent_id = ?"));
  await table("wiki_spaces.target_space", stmt(db, "select count(*) n from wiki_spaces where target_space = ?"),
    stmt(db, "update wiki_spaces set target_space = ? where target_space = ?"));
  await table("source_routes.origin_space", stmt(db, "select count(*) n from source_routes where origin_space = ?"),
    stmt(db, "update source_routes set origin_space = ? where origin_space = ?"));
  await table("source_locations.origin_space", stmt(db, "select count(*) n from source_locations where origin_space = ?"),
    stmt(db, "update source_locations set origin_space = ? where origin_space = ?"));
  await table("distill_nominations.origin_space", stmt(db, "select count(*) n from distill_nominations where origin_space = ?"),
    stmt(db, "update distill_nominations set origin_space = ? where origin_space = ?"));
  await table("external_item_links.home_space", stmt(db, "select count(*) n from external_item_links where home_space = ?"),
    stmt(db, "update external_item_links set home_space = ? where home_space = ?"));
  await table("item_update_proposals.from_space", stmt(db, "select count(*) n from item_update_proposals where from_space = ?"),
    stmt(db, "update item_update_proposals set from_space = ? where from_space = ?"));
  await table("line_joins.from_space", stmt(db, "select count(*) n from line_joins where from_space = ?"),
    stmt(db, "update line_joins set from_space = ? where from_space = ?"));

  async function relations(t: string, read: SqlStatement, have: SqlStatement, drop: SqlStatement, move: SqlStatement) {
    const rows = await read.all(from, from);
    counts[t] = rows.length;
    kept[t] = 0;
    for (const r of rows) {
      const id = String(r.space_a === from ? r.space_b : r.space_a);
      const [a, b] = [id, into].sort();
      if (id === into || await have.get(a, b)) {
        kept[t]++;
        if (apply) await drop.run(r.space_a, r.space_b);
      } else if (apply) await move.run(a, b, r.space_a, r.space_b);
    }
  }
  await relations("space_relations",
    stmt(db, "select space_a,space_b from space_relations where space_a = ? or space_b = ?"),
    stmt(db, "select 1 from space_relations where space_a = ? and space_b = ?"),
    stmt(db, "delete from space_relations where space_a = ? and space_b = ?"),
    stmt(db, "update space_relations set space_a = ?,space_b = ? where space_a = ? and space_b = ?"));
  await relations("space_relation_declines",
    stmt(db, "select space_a,space_b from space_relation_declines where space_a = ? or space_b = ?"),
    stmt(db, "select 1 from space_relation_declines where space_a = ? and space_b = ?"),
    stmt(db, "delete from space_relation_declines where space_a = ? and space_b = ?"),
    stmt(db, "update space_relation_declines set space_a = ?,space_b = ? where space_a = ? and space_b = ?"));
  return { counts, kept };
}

export async function planRows(app: App, pair: Pair) {
  const members = await all<{ user_id: string; role: string }>(app.db,
    "select user_id,role from space_members a where space_id = ? and not exists (select 1 from space_members b where b.space_id = ? and a.user_id = b.user_id)", pair.from, pair.into);
  return { ...await mergeRows(app, pair, false), duplicates: await sourceConflicts(app, pair), members };
}

export async function moveBatch(app: App, pair: Pair, conflicts: Map<string, Awaited<ReturnType<typeof sourceConflicts>>[number]>) {
  const { from, into } = pair;
  const batch = await all<{ id: string; uri: string }>(app.db, "select id,uri from sources where space_id = ? order by uri limit 100", from);
  if (!batch.length) return 0;
  const last = batch.at(-1)!.uri;
  await run(app.db, `insert into source_moves(source_id,from_space,to_space,reason,at,mode)
    select s.id,?,?,?, ?,r.mode from sources s left join source_routes r on r.source_id=s.id where s.space_id = ? and s.uri <= ?`,
    from, into, "空间合并", now(), from, last);
  for (const { id } of batch) {
    const conflict = conflicts.get(id);
    if (conflict?.mergeInto) await mergeSources(app, id, conflict.mergeInto, "空间合并");
    if (conflict?.tombstone) await run(app.db, "update sources set uri = ?,space_id = ? where id = ?", `merged:${conflict.tombstone}`, into, conflict.tombstone);
  }
  await run(app.db, "update chunks set space_id = ? where source_id in (select id from sources where space_id = ? and uri <= ?)", into, from, last);
  await run(app.db, "update symbols set space_id = ? where source_id in (select id from sources where space_id = ? and uri <= ?)", into, from, last);
  await run(app.db, "update code_refs set space_id = ? where source_id in (select id from sources where space_id = ? and uri <= ?)", into, from, last);
  await run(app.db, "update sources set space_id = ? where space_id = ? and uri <= ?", into, from, last);
  return batch.length;
}
