import { rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { openSqliteFile } from "../../../../src/core/db.ts";
import {
  bindHostVerifiedPortableV2, choosePortableSource, portableScope,
  type BoundPortablePull, type PortableTarget, type PortableSourceIdentity, type PortableV2Ticket, type RequiredPortableV2,
} from "../../../../src/kernel/peers/portable/source-gate.ts";
import { fetchPeer, fetchRemote, type Fetched, type FetchOptions, type PullSelection } from "../../../../src/kernel/peers/pull-transfer.ts";

const mock = vi.hoisted(() => ({ http: vi.fn(), process: vi.fn(), verify: vi.fn() }));
vi.mock("../../../../src/kernel/peers/portable/package-proof.ts", () => ({ verifyPortableSqlitePackage: mock.verify }));
vi.mock("../../../../src/kernel/peers/peers.ts", () => ({ peerFetch: mock.http }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawnSync: mock.process,
}));

const app = {} as App;
const http: PortableTarget = { transport: "http", peerId: "fixture-peer" };
const ssh: PortableTarget = { transport: "ssh", host: "fixture-ssh", home: "~/fixture-home" };
const targets = [http, ssh] as const;
const selected: PullSelection = { parts: [] };
const result: Fetched = { dbDir: "fixture", libraryDir: "fixture/library", filesDir: "fixture/files", fetchedFiles: [], parts: [] };
const oldCalls: string[] = [];
const identityFor = (target: PortableTarget): PortableSourceIdentity => target.transport === "http"
  ? { transport: "http", origin: "https://fixture.example.invalid", peerIdentity: "fixture-peer-fingerprint" }
  : { transport: "ssh", account: "fixture-reader", hostKey: "fixture-host-pin", scriptDigest: "a".repeat(64) };
function fetchVia(target: PortableTarget, portableV2?: RequiredPortableV2<Fetched>, selection = selected, dryRun?: boolean, host = app) {
  const options: FetchOptions = { selection, dryRun, ...(portableV2 === undefined ? {} : { portableV2 }) };
  return target.transport === "http" ? fetchPeer(host, target.peerId, options) : fetchRemote(host, target.host, target.home, options);
}
function verifiedFor(
  target: PortableTarget, fetchV2Only: (request: BoundPortablePull, signal?: AbortSignal) => Promise<Fetched>, selection = selected, dryRun?: boolean,
  identity = identityFor(target),
) {
  const ticket = bindHostVerifiedPortableV2(app, { target, identity, selection, dryRun, fetchV2Only,
    verifiedBy: target.transport === "http" ? "http-source-prepared" : "ssh-v2-program-pinned" });
  if (!ticket) throw new Error("invalid fixture v2 proof");
  return { ticket, expectedIdentity: identity };
}
beforeEach(() => {
  oldCalls.length = 0;
  mock.verify.mockReset().mockImplementation(async () => {});
  mock.http.mockReset().mockImplementation(async (_app, _peer, path: string, init?: { method?: string }) => {
    if (path === "/api/peer/snapshot" && init?.method === "POST") {
      oldCalls.push("http-held");
      return new Response(null, { status: 404 });
    }
    if (path.startsWith("/api/peer/snapshot?") && !init?.method) {
      oldCalls.push("http-stream-fallback");
      return new Response("synthetic-stream");
    }
    throw new Error("unplanned fixture HTTP");
  });
  mock.process.mockReset().mockImplementation((command: string, args: string[], options?: { cwd?: string; stdio?: unknown[] }) => {
    const ok = { status: 0, stdout: "", stderr: "" };
    if (command === "ssh") {
      oldCalls.push("ssh-legacy");
      writeSync(options!.stdio![1] as number, "synthetic-ssh-output");
      return ok;
    }
    if (command === "tar") {
      if (args.includes("--version")) return { ...ok, stdout: "tar (GNU tar) fixture" };
      if (args.includes("-tf")) return { ...ok, stdout: "omem.db\npull-manifest.json\n" };
      if (args.includes("-xf")) {
        oldCalls.push("unpack");
        openSqliteFile(join(options!.cwd!, "omem.db")).close();
        writeFileSync(join(options!.cwd!, "pull-manifest.json"), JSON.stringify({ parts: [] }));
        return ok;
      }
    }
    throw new Error("unplanned fixture subprocess");
  });
});

for (const endpoint of targets) describe(endpoint.transport, () => {
  it("旧、未知或只宣称 v2 的源一律在触发打包、下载和旧版回退前拒绝", async () => {
    const fetchV2Only = vi.fn(async () => result);
    for (const [gate, reason] of [
      [{ announcedVersion: 1 }, "old-version"],
      [{}, "unknown-version"],
      [{ announcedVersion: "2" }, "unknown-version"],
      [{ announcedVersion: 3 }, "unknown-version"],
      [{ announcedVersion: 2 }, "unverified-source"],
    ] as const) {
      expect(choosePortableSource(app, endpoint, portableScope(selected), gate)).toEqual({ kind: "refused", reason });
      await expect(fetchVia(endpoint, gate)).rejects.toMatchObject({ name: "PortableV2RequiredError", reason });
    }
    // A serialized peer reply cannot supply the local v2-only adapter.
    const gate = verifiedFor(endpoint, fetchV2Only);
    const jsonTicket = JSON.parse(JSON.stringify(gate.ticket)) as PortableV2Ticket<Fetched>;
    await expect(fetchVia(endpoint, { ...gate, ticket: jsonTicket, announcedVersion: 2 })).rejects.toMatchObject({ reason: "unverified-source" });
    await expect(fetchVia(endpoint, gate, selected, undefined, {} as App)).rejects.toMatchObject({ reason: "unverified-source" });
    expect(fetchV2Only).not.toHaveBeenCalled();
    expect(mock.http).not.toHaveBeenCalled();
    expect(mock.process).not.toHaveBeenCalled();
    expect(oldCalls).toEqual([]);
  });

  it("源端证明须与当前途径和目标完全匹配，仅调用已核实的 v2 运输", async () => {
    const effects: string[] = [];
    const fetchV2Only = vi.fn(async () => { effects.push("pack-v2", "download-v2"); return result; });
    const gate = verifiedFor(endpoint, fetchV2Only);
    const other = endpoint.transport === "http" ? { ...endpoint, peerId: "different-fixture" } : { ...endpoint, home: "~/other-home" };
    await expect(fetchVia(other, gate)).rejects.toMatchObject({ reason: "different-target" });
    const wrongRoute = verifiedFor(endpoint.transport === "http" ? ssh : http, fetchV2Only);
    await expect(fetchVia(endpoint, wrongRoute)).rejects.toMatchObject({ reason: "different-target" });
    const identity = gate.expectedIdentity;
    const wrongIdentity = identity.transport === "http"
      ? [{ ...identity, origin: "https://alternate.example.invalid" }, { ...identity, peerIdentity: "wrong-fixture-peer" }]
      : [{ ...identity, hostKey: "different-fixture-key" }, { ...identity, account: "different-fixture-user" }, { ...identity, scriptDigest: "b".repeat(64) }];
    for (const expectedIdentity of [undefined, ...wrongIdentity])
      await expect(fetchVia(endpoint, { ...gate, expectedIdentity })).rejects.toMatchObject({ reason: "different-identity" });
    expect(effects).toEqual([]);
    const expectedIdentity = identity.transport === "http" ? { ...identity, origin: "https://FIXTURE.example.invalid:443/" } : identity;
    await expect(fetchVia(endpoint, { ...gate, expectedIdentity })).resolves.toEqual(result);
    expect(fetchV2Only).toHaveBeenCalledTimes(1);
    expect(effects).toEqual(["pack-v2", "download-v2"]);
    expect(mock.verify).toHaveBeenCalledTimes(1);
    expect(mock.http).not.toHaveBeenCalled();
    expect(mock.process).not.toHaveBeenCalled();
  });

  it("只允许批准的 parts/strip/since/dryRun，非法增量不能变全量", async () => {
    const fetchV2Only = vi.fn(async ({ scope }: BoundPortablePull) => {
      expect(scope).toEqual({ parts: [], strip: true, since: "2026-01-01T00:00:00.000Z", dryRun: true });
      expect(Object.isFrozen(scope.parts)).toBe(true);
      return result;
    });
    const selection = { parts: [], strip: true, since: "2026-01-01T00:00:00Z" } satisfies PullSelection;
    const gate = verifiedFor(endpoint, fetchV2Only, selection, true);
    for (const [changed, dryRun] of [
      [{ ...selection, parts: ["library"] }, true],
      [{ ...selection, parts: Array<PullSelection["parts"][number]>(1) }, true],
      [{ ...selection, strip: false }, true],
      [{ ...selection, since: undefined }, true],
      [{ ...selection, since: "not-a-date" }, true],
      [{ ...selection, since: "2026-01-02T00:00:00Z" }, true],
      [selection, false],
    ] as [PullSelection, boolean][]) {
      await expect(fetchVia(endpoint, gate, changed, dryRun)).rejects.toMatchObject({ reason: "different-scope" });
    }
    expect(fetchV2Only).not.toHaveBeenCalled();
    expect(mock.http).not.toHaveBeenCalled();
    expect(mock.process).not.toHaveBeenCalled();
    const equivalent: PullSelection = { ...selection, since: "2026-01-01T08:00:00+08:00" };
    await expect(fetchVia(endpoint, gate, equivalent, true)).resolves.toEqual(result);
    expect(fetchV2Only).toHaveBeenCalledTimes(1);
  });

  it("打包业务失败保留原错误，不下载、不重试、不降级", async () => {
    const business = new Error("fixture v2 producer could not build");
    const pack = vi.fn(async () => { throw business; });
    const download = vi.fn(async () => result);
    const gate = verifiedFor(endpoint, async () => { await pack(); return download(); });
    await expect(fetchVia(endpoint, gate)).rejects.toBe(business);
    expect(pack).toHaveBeenCalledTimes(1);
    expect(download).not.toHaveBeenCalled();
    expect(mock.http).not.toHaveBeenCalled();
    expect(mock.process).not.toHaveBeenCalled();
  });

  it("开始前取消不触发，途中取消向 v2 适配器传递且不回退", async () => {
    const cancel = new AbortController();
    const reason = new Error("fixture cancelled");
    let finish!: (value: Fetched) => void;
    const download = vi.fn((_bound: BoundPortablePull, signal?: AbortSignal) => {
      expect(signal).toBe(cancel.signal);
      return new Promise<Fetched>(resolve => { finish = resolve; });
    });
    const before = new AbortController();
    before.abort(reason);
    const gate = verifiedFor(endpoint, download);
    await expect(fetchVia(endpoint, { ...gate, signal: before.signal })).rejects.toBe(reason);
    expect(download).not.toHaveBeenCalled();
    const underway = fetchVia(endpoint, { ...gate, signal: cancel.signal });
    expect(download).toHaveBeenCalledTimes(1);
    cancel.abort(reason);
    finish(result); // Even a late success from the test adapter cannot turn a cancellation into acceptance.
    await expect(underway).rejects.toBe(reason);
    expect(mock.http).not.toHaveBeenCalled();
    expect(mock.process).not.toHaveBeenCalled();
  });

  it("未要求 v2 的普通老库保持原策略", async () => {
    expect(choosePortableSource(app, endpoint, portableScope(selected))).toEqual({ kind: "legacy" });
    const fetched = await fetchVia(endpoint);
    try {
      expect(fetched.parts).toEqual([]);
      expect(oldCalls).toEqual(endpoint.transport === "http"
        ? ["http-held", "http-stream-fallback", "unpack"] : ["ssh-legacy", "unpack"]);
    } finally { rmSync(fetched.dbDir, { recursive: true, force: true }); }
  });
});
