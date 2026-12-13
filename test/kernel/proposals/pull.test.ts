import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { cleanupFetched, mergeLibrary, overwriteLocal, type Fetched } from "../../../src/kernel/peers/pull.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { readProposal, updateProposalState } from "../../../src/kernel/proposals/repository.ts";
import { decideProposal, readProposalDetail, submitProposal, sweepProposals } from "../../../src/kernel/proposals/service.ts";
import { openHome, sqliteOnly, testApp } from "../../helpers.ts";
import { fixtureKind, promotionInput, proposalUsers } from "./fixtures.ts";

const kind = fixtureKind("pull.note");
function snapshot(app: ReturnType<typeof testApp>): Fetched {
  const dir = mkdtempSync(join(tmpdir(), "omem-proposal-pull-"));
  run(app.db, "vacuum into ?", join(dir, "omem.db"));
  cpSync(app.libraryDir, join(dir, "library"), { recursive: true });
  cpSync(app.filesDir, join(dir, "files"), { recursive: true });
  return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(app.filesDir) };
}

describe.skipIf(sqliteOnly("设备间拉取按 SQLite 快照合并"))("提议拉取", () => {
  it("表按id与updated_at拉取，来源引用和公开证据映射到本机原件与行号", async () => {
    const remote = testApp(), local = testApp();
    proposalUsers(remote);
    proposalUsers(local);
    let fetched: Fetched | undefined;
    try {
      expect(pullTables.find(table => table.name === "proposals")).toEqual({ name: "proposals", key: ["id"], newer: "updated_at" });
      const mine = upsertSource(local, { spaceId: "team-a", uri: "note.md", kind: "note", title: "笔记", text: "本机正文" });
      const theirs = upsertSource(remote, { spaceId: "team-a", uri: "note.md", kind: "note", title: "笔记", text: "来源正文" });
      const p = await submitProposal(remote, { userId: "author", runId: null }, { kind: kind.id, input: promotionInput() });
      run(remote.db, "update proposals set change=?, evidence=?, result_refs=? where id=?",
        JSON.stringify({ source: theirs.id, text: `[依据](src:${theirs.id}#L1)` }),
        JSON.stringify({ refs: [`src:${theirs.id}#L1`], published: [{ ref: `src:${theirs.id}`, version: "source-v1", text: "来源正文" }] }),
        JSON.stringify([`src:${theirs.id}`]), p.ref.id);
      fetched = snapshot(remote);
      expect(mergeLibrary(local, fetched).proposals.added).toBe(1);
      const imported = readProposal(local.db, p.ref)!;
      expect(imported).toMatchObject({ version: p.version, from: p.from, to: p.to, origin: p.origin,
        change: { source: mine.id, text: `[依据](src:${mine.id}#L1)` }, evidence: { refs: [`src:${mine.id}#L1`],
          published: [{ ref: `src:${mine.id}`, version: "source-v1", text: "来源正文" }] }, resultRefs: [`src:${mine.id}`] });
      cleanupFetched(fetched.dbDir);
      fetched = snapshot(remote);
      expect(mergeLibrary(local, fetched).proposals).toMatchObject({ added: 0, updated: 0 });
      updateProposalState(remote.db, p.ref, p.version, { state: "rejected", decided: { by: "manager", at: "2090-01-01T00:00:00.000Z" } });
      run(remote.db, "update proposals set updated_at=? where id=?", "2090-01-01T00:00:00.000Z", p.ref.id);
      cleanupFetched(fetched.dbDir);
      fetched = snapshot(remote);
      expect(mergeLibrary(local, fetched).proposals.updated).toBe(1);
      expect(readProposal(local.db, p.ref)!.state).toBe("rejected");
    } finally { if (fetched) cleanupFetched(fetched.dbDir); remote.db.close(); local.db.close(); }
  });

  it("待决定提议合并后旧卡不可答，重新路由换版本后仍拒绝旧凭据", async () => {
    const remote = testApp(), local = testApp();
    proposalUsers(remote);
    proposalUsers(local);
    let fetched: Fetched | undefined;
    try {
      const p = await submitProposal(remote, { userId: "author", runId: null }, { kind: kind.id, input: promotionInput() });
      const ask = openProposalAsk(remote, p.ref)!;
      fetched = snapshot(remote);
      mergeLibrary(local, fetched);
      expect(getAsk(local, ask.id).status).toBe("cancelled");
      expect(openProposalAsk(local, p.ref)).toBeUndefined();
      await expect(answerAsk(local, ask.id, { by: "manager", choice: 0 })).rejects.toMatchObject({ status: 409 });
      await expect(decideProposal(local, { userId: "author", runId: null }, p.ref,
        { action: "adopt", version: p.version, askId: ask.id })).rejects.toMatchObject({ status: 409 });
      expect((await readProposalDetail(local, { userId: "author", runId: null }, p.ref)).actions).not.toContain("adopt");
      expect(sweepProposals(local).rerouted).toBe(1);
      const fresh = openProposalAsk(local, p.ref)!;
      expect(fresh.id).not.toBe(ask.id);
      expect(fresh.version).not.toBe(p.version);
      await expect(decideProposal(local, { userId: "manager", runId: null }, p.ref,
        { action: "adopt", version: p.version, askId: ask.id })).rejects.toMatchObject({ statusCode: 409 });
      expect(getAsk(remote, ask.id).status).toBe("pending");
      expect(one(local.db, "select value from kv where key=?", `test-proposal:${p.ref.id}`)).toBeUndefined();
    } finally { if (fetched) cleanupFetched(fetched.dbDir); remote.db.close(); local.db.close(); }
  });

  it("覆盖拉取保留提议记录，旧卡同样不可答", async () => {
    const remote = testApp(), initial = testApp();
    proposalUsers(remote);
    let fetched: Fetched | undefined;
    let local: ReturnType<typeof testApp> | undefined;
    try {
      const p = await submitProposal(remote, { userId: "author", runId: null }, { kind: kind.id, input: promotionInput() });
      const ask = openProposalAsk(remote, p.ref)!;
      fetched = snapshot(remote);
      initial.db.close();
      overwriteLocal(initial.home, fetched);
      local = openHome(initial.home);
      expect(all(local.db, "select id from proposals where id=?", p.ref.id)).toHaveLength(1);
      expect(getAsk(local, ask.id).status).toBe("cancelled");
      await expect(answerAsk(local, ask.id, { by: "manager", choice: 0 })).rejects.toMatchObject({ status: 409 });
    } finally { if (fetched) cleanupFetched(fetched.dbDir); remote.db.close(); local?.db.close(); }
  });
});
