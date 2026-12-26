/**
 * How well chats and people are profiled (src/context/sources/profile-coverage.ts), from a database opened
 * read-only, so it may be pointed at a live one. Prints counts only, never a name.
 *
 *   node scripts/profile-coverage.ts [path/to/omem.db] [--days 14] [--unconfirmed 30] [--json]
 *
 * Default database: ~/.omem/omem.db (or $OMEM_HOME/omem.db).
 */
process.removeAllListeners("warning");
const { DatabaseSync } = await import("node:sqlite");
const { homedir } = await import("node:os");
const { join } = await import("node:path");
const { profileCoverage } = await import("../src/context/sources/profile-coverage.ts");

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const path = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? join(process.env.OMEM_HOME ?? join(homedir(), ".omem"), "omem.db");
const db = new DatabaseSync(path, { readOnly: true });
db.exec("pragma busy_timeout = 5000");
// Only what the counting reads: the database and an empty config (no App: opening one writes to its home).
const app = { db, config: { lark: {}, timezone: "Asia/Shanghai" } } as never;
const c = await profileCoverage(app, { days: Number(opt("--days") ?? 14), unconfirmedDays: Number(opt("--unconfirmed") ?? 30) });
db.close();

if (args.includes("--json")) {
  console.log(JSON.stringify(c, null, 2));
} else {
  const pct = (n: number, of: number) => (of ? `${n}/${of}（${Math.round((100 * n) / of)}%）` : `${n}/0`);
  console.log(`群（最近 ${c.days} 天有 5 条以上消息的群 ${c.chats.active} 个）`);
  console.log(`  没有用途：${pct(c.chats.activeNoPurpose, c.chats.active)}  没有类型：${pct(c.chats.activeNoKind, c.chats.active)}  什么画像都没有：${pct(c.chats.activeNoProfile, c.chats.active)}`);
  console.log(`有整理结果的群 ${c.chats.withFindings} 个：没有用途 ${pct(c.chats.withFindingsNoPurpose, c.chats.withFindings)}，没有类型 ${pct(c.chats.withFindingsNoKind, c.chats.withFindings)}`);
  console.log(`常打交道的人 ${c.people.dealtWith} 个（最近 ${2 * c.days} 天）`);
  console.log(`  有角色：${pct(c.people.withRole, c.people.dealtWith)}  有在做的事：${pct(c.people.withWorksOn, c.people.dealtWith)}  有任何画像：${pct(c.people.withAnyFact, c.people.dealtWith)}  有人物卡：${pct(c.people.withCard, c.people.dealtWith)}  认不出邮箱：${c.people.keyedById}`);
  const f = c.facts;
  console.log(`当前画像事实 ${f.current} 条（人 ${f.personSubjects} 个主体，群 ${f.chatSubjects} 个）：${Object.entries(f.byAspect).map(([k, v]) => `${k} ${v}`).join("，")}`);
  console.log(`  在做的事 ${f.worksOn} 条：指到事项 ${f.worksOnWithItem}，其中事项已结束 ${f.worksOnItemClosed}`);
  console.log(`  按时间已过期 ${f.staleByTime}，超过 ${opt("--unconfirmed") ?? 30} 天没被再次印证 ${f.unconfirmed}`);
  console.log(`  标为有误 ${f.retracted}，修订过 ${f.revised}，同一个人多出来的主体 ${f.extraSubjectsForSamePerson}`);
}
