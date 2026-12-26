import { deepStrictEqual } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { App } from "../../src/core/app.ts";
import { stmt, tx } from "../../src/core/db.ts";
import { createSpace, ensurePersonalSpace } from "../../src/core/spaces.ts";
import { addMember, createUser } from "../../src/core/users.ts";
import { sandboxData } from "../../src/kernel/agent/sandbox/sandbox-data.ts";

function countArg(name: string, fallback: number, min: number) {
  const at = process.argv.indexOf(name);
  const n = at < 0 ? fallback : Number(process.argv[at + 1]);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} 要是至少 ${min} 的整数`);
  return n;
}

/** Vary unrelated attachments and visible runs independently. Include scheduling and IPC, exclude FUSE. */
export async function benchSandboxData() {
  const visible = 150, count = countArg("--count", 100_000, visible), rounds = countArg("--rounds", 20, 1);
  const home = mkdtempSync(join(tmpdir(), "omem-bench-sandbox-"));
  const app = await App.open(home);
  try {
    await ensurePersonalSpace(app);
    await createUser(app, { id: "reader", name: "小林" });
    for (const id of ["team", "other"]) await createSpace(app, { id, name: id });
    await addMember(app, "team", "reader", "reader");
    const source = stmt(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at)
      values(?,?,'doc',?,'示例','hash',?,'0','0')`);
    const ref = stmt(app.db, "insert into stored_file_refs(origin,ref,name,target) values(?,?,?,?)");
    const run = stmt(app.db, `insert into runs(id,kind,user_id,space_id,scope,created_at) values(?,'ask','reader','team','["team"]','0')`);
    const artifact = stmt(app.db, `insert into run_artifacts(id,key,run_id,space_id,name,kind,entry,source,created_at)
      values(?,'test',?,'team','sample.txt','text','sample.txt','check','0')`);
    const files: string[] = [], artifacts: string[] = [];
    const body = "文".repeat(1024);
    let refs = 0;
    const ms = (n: number) => +n.toFixed(2);
    async function measure(total: number, runs: number) {
      await tx(app.db, async () => {
        for (; refs < total; refs++) {
          const doc = "doc" + Math.floor(refs / 5), name = refs + ".png";
          if (refs % 5 === 0) await source.run(doc, refs < visible ? "team" : "other", doc, body);
          await ref.run(refs % 5 < 3 ? "sources" : "lark_messages", name, name, doc);
          if (refs < visible) files.push(name);
        }
        while (artifacts.length < runs) {
          const id = "run" + artifacts.length;
          await run.run(id);
          await artifact.run(id, id);
          artifacts.push(id);
        }
      });
      const times: number[] = [];
      let last = performance.now(), gap = 0;
      const timer = setInterval(() => {
        const now = performance.now();
        gap = Math.max(gap, now - last);
        last = now;
      }, 5);
      try {
        const expectedFiles = [...files].sort(), expectedArtifacts = [...artifacts].sort();
        for (let i = 0; i <= rounds; i++) {
          await sleep(10);
          const start = performance.now();
          const plan = await sandboxData(app, "reader");
          const view = "load" in plan ? await plan.load() : plan;
          times.push(performance.now() - start);
          deepStrictEqual(view.files.sort(), expectedFiles);
          deepStrictEqual(view.artifacts.sort(), expectedArtifacts);
        }
        await sleep(10);
      } finally { clearInterval(timer); }
      const firstMs = ms(times.shift()!);
      times.sort((a, b) => a - b);
      const percentile = (q: number) => ms(times[Math.ceil(q * rounds) - 1]);
      console.log(JSON.stringify({ refs, visible, runs, rounds, firstMs, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxEventLoopGapMs: ms(gap) }));
    }
    await measure(visible, 100);
    await measure(count, 100);
    await measure(count, 1000);
  } finally {
    app.db.close();
    rmSync(home, { recursive: true, force: true });
  }
}
