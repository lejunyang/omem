import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import type { App } from "../../core/app.ts";
import { editConfigDocument, readConfigDocument } from "../../core/config.ts";
import { all, stmt, type SqlStatement } from "../../core/db.ts";
import type { fileChanges } from "../../context/wiki/store.ts";
import type { Pair } from "./rows.ts";

const configFields = [
  "members.librarySpace", "telegram.defaultSpace", "onebot.defaultSpace", "onebot.groupSpaces.*",
  "lark.defaultSpace", "lark.capture.space", "lark.guests.spaces", "search.retrievers.*.spaces",
  "materials.filters.*.spaces", "materials.secrets.rules.*.spaces", "plugins.telemetry.*.spaces", "plugins.eventSpaces.*",
];

// Report paths only. A match in free text, a name or a plugin's own setting stays for the owner.
function references(pair: Pair) {
  const change: string[] = [], review: string[] = [];
  function visit(value: unknown, label: string, fields: string[], path = ""): unknown {
    const known = fields.includes(path);
    if (Array.isArray(value)) {
      if (known && value.includes(pair.from)) {
        change.push(label);
        return [...new Set(value.map(v => v === pair.from ? pair.into : v))];
      }
      value.forEach((v, i) => visit(v, `${label}[${i}]`, fields, path ? path + ".*" : "*"));
      return value;
    }
    if (value && typeof value === "object") {
      const row = value as Record<string, unknown>;
      for (const [k, v] of Object.entries(row)) {
        const key = path ? path + "." + k : k;
        const wildcard = path + ".*";
        const field = fields.some(f => f === wildcard || f.startsWith(wildcard + ".")) ? wildcard : key;
        const next = visit(v, label + "." + k, fields, field);
        if (v !== next) row[k] = next;
      }
    } else if (typeof value === "string" && value.includes(pair.from)) {
      if (known && value === pair.from) {
        change.push(label);
        return pair.into;
      }
      review.push(label);
    }
    return value;
  }
  return { change, review, visit };
}

export async function changeConfig(app: App, pair: Pair) {
  await editConfigDocument(app.home, raw => {
    const refs = references(pair);
    refs.visit(raw, "config", configFields);
    return { changed: refs.change.length > 0, result: undefined };
  });
  references(pair).visit(app.config, "config", configFields);
}

export async function settings(app: App, pair: Pair, files?: ReturnType<typeof fileChanges>) {
  const { change, review, visit } = references(pair);
  if (!files) {
    visit(readConfigDocument(app.home), "config", configFields);
    // Grants describe the original scope. The owner decides which ones to give in B.
    for (const r of await all<{ id: string }>(app.db, "select id from sandbox_grants where scope_kind='space' and scope_id=? and revoked_at is null", pair.from))
      review.push(`sandbox_grants[${r.id}]`);
    for (const r of await all<{ user_id: string; capability: string }>(app.db, "select user_id,capability from member_capability_overrides where scope_kind='space' and scope_id=? and revoked=0", pair.from))
      review.push(`member_capability_overrides[${r.user_id},${r.capability}]`);
  }
  const dir = join(app.libraryDir, "_agents");
  for (const name of existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith(".md")) : []) {
    const path = join(dir, name);
    const text = readFileSync(path, "utf8");
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!m) continue;
    const doc = YAML.parseDocument(m[1]);
    const meta = doc.toJS();
    const before = change.length;
    visit(meta, "_agents/" + name, ["space", "spaces"]);
    if (text.slice(m[0].length).includes(pair.from)) review.push(`_agents/${name}.正文`);
    if (files && change.length > before) {
      for (const key of ["space", "spaces"]) if (change.slice(before).includes(`_agents/${name}.${key}`)) doc.set(key, meta[key]);
      files.before(path);
      writeFileSync(path, "---\n" + doc.toString() + "---" + text.slice(m[0].length));
    }
  }
  const counts: Record<string, number> = {};
  async function column(name: string, fields: string[], select: SqlStatement, update: SqlStatement) {
    const [table, column = "value"] = name.split(".");
    const keys = table === "chat_settings" ? ["channel", "chat_id"] : [table === "lark_wiki_crawl" ? "key" : "id"];
    const rows = await select.all("%" + pair.from + "%");
    counts[name] = 0;
    for (const row of rows) {
      const ids = keys.map(k => String(row[k]));
      const value = JSON.parse(String(row[column]));
      const before = change.length;
      const label = `${name}[${ids.join(",")}]`;
      if (table === "rules" && column === "conditions") {
        const walk = (v: unknown) => {
          if (!v || typeof v !== "object") return;
          const c = v as Record<string, unknown>;
          if (["doc.space", "omem.space"].includes(String(c.field)) && ["equals", "in", "is"].includes(String(c.op))) {
            c.value = visit(c.value, label + "." + c.field, [""]);
          } else Object.values(c).forEach(walk);
        };
        walk(value);
      }
      const next = visit(value, label, fields);
      if (change.length === before) continue;
      counts[name]++;
      if (files) await update.run(JSON.stringify(next), ...ids);
    }
  }
  await column("archive_rules.body", ["target"],
    stmt(app.db, "select id,body from archive_rules where body like ?"),
    stmt(app.db, "update archive_rules set body = ? where id = ?"));
  await column("chat_settings.settings", ["spaceId", "watch.spaceId"],
    stmt(app.db, "select channel,chat_id,settings from chat_settings where settings like ?"),
    stmt(app.db, "update chat_settings set settings = ? where channel = ? and chat_id = ?"));
  await column("conversations.settings", ["summaryOrigins.spaces"],
    stmt(app.db, "select id,settings from conversations where settings like ?"),
    stmt(app.db, "update conversations set settings = ? where id = ?"));
  await column("rules.actions", ["*.space", "*.spaceId"],
    stmt(app.db, "select id,actions from rules where actions like ?"),
    stmt(app.db, "update rules set actions = ? where id = ?"));
  await column("rules.trigger", ["space", "spaceId"],
    stmt(app.db, "select id,trigger from rules where trigger like ?"),
    stmt(app.db, "update rules set trigger = ? where id = ?"));
  await column("rules.conditions", [],
    stmt(app.db, "select id,conditions from rules where conditions like ?"),
    stmt(app.db, "update rules set conditions = ? where id = ?"));
  await column("schedules.config", ["space", "spaceId", "spaces"],
    stmt(app.db, "select id,config from schedules where config like ?"),
    stmt(app.db, "update schedules set config = ? where id = ?"));
  await column("runs.scope", [""],
    stmt(app.db, "select id,scope from runs where scope like ?"),
    stmt(app.db, "update runs set scope = ? where id = ?"));
  await column("task_types.spaces", [""],
    stmt(app.db, "select id,spaces from task_types where spaces like ?"),
    stmt(app.db, "update task_types set spaces = ? where id = ?"));
  await column("listen_problems.source_spaces", [""],
    stmt(app.db, "select id,source_spaces from listen_problems where source_spaces like ?"),
    stmt(app.db, "update listen_problems set source_spaces = ? where id = ?"));
  await column("spaces.settings", [],
    stmt(app.db, "select id,settings from spaces where settings like ?"),
    stmt(app.db, "update spaces set settings = ? where id = ?"));
  await column("invites.spaces", ["*.space"],
    stmt(app.db, "select id,spaces from invites where spaces like ?"),
    stmt(app.db, "update invites set spaces = ? where id = ?"));
  await column("lark_wiki_crawl", ["spaceId"],
    stmt(app.db, "select key,value from kv where key like 'lark_wiki_crawl/%' and value like ?"),
    stmt(app.db, "update kv set value = ? where key = ?"));
  return { change, review, counts };
}
