import { expect, it } from "vitest";
import { all, exec, migrations, openDb, run } from "../../../src/core/db.ts";

const seed = `insert into model_sends(day,site,task,provider,model,outcome,sends,tokens_in,tokens_out) values
  ('2026-12-19','agent','ingest:ingest','demo','m1','ok',3,30,6),
  ('2026-12-19','agent','ingest:ingest','demo','m1','failed',1,0,0),
  ('2026-12-19','decision','triage','demo','m2','ok',2,12,3)`;
const next = `insert into model_sends(day,site,task,lane,provider,model,outcome,sends,tokens_in,tokens_out)
  values('2026-12-19','agent','ingest:ingest','P2','demo','m1','ok',1,10,2)`;
const totals = `select lane, count(*) as rows, sum(sends) as sends, sum(tokens_in) as input, sum(tokens_out) as output
  from model_sends group by lane order by lane`;

it("SQLite 0288 升至 0289 保留原计数，旧行与同日同任务的新通道分开累计", () => {
  const db = openDb(":memory:", { through: 288 });
  try {
    run(db, seed);
    exec(db, migrations[288]);
    run(db, next);
    expect(all(db, totals)).toEqual([
      { lane: "", rows: 3, sends: 6, input: 42, output: 9 },
      { lane: "P2", rows: 1, sends: 1, input: 10, output: 2 },
    ]);
  } finally { db.close(); }
});
