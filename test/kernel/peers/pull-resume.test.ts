import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { recipient } from "../../../src/kernel/peers/secure/blocks.ts";
import { Command } from "commander";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { all, SCHEMA_VERSION, sqliteExec } from "../../../src/core/db.ts";
import { peerCommands } from "../../../src/kernel/peers/cli/peers.ts";
import { addPeer, invite, peerFetch } from "../../../src/kernel/peers/peers.ts";
import { cleanupFetched, fetchPeer } from "../../../src/kernel/peers/pull.ts";
import { sweepReceived } from "../../../src/kernel/peers/secure/resume.ts";
import { byteRange, clearHeldSnapshots, closeHeldSnapshots, sweepHeldSnapshotsForTests } from "../../../src/kernel/peers/pull-held.ts";
import { boot } from "../../../src/main.ts";
import { readyHome, sqliteOnly, testApp } from "../../helpers.ts";
import { importText } from "../../../src/context/sources/import.ts";

const vault = vi.hoisted(() => new Map<string, string>());
vi.mock("keytar", () => ({ default: {
  async getPassword(_service: string, account: string) { return vault.get(account) ?? null; },
  async setPassword(_service: string, account: string, password: string) { vault.set(account, password); },
  async deletePassword(_service: string, account: string) { return vault.delete(account); },
} }));

const pullIt = it.skipIf(sqliteOnly("设备间拉取使用 SQLite 读事务和内存合并"));

/**
 * A pull over a link that breaks: the other side keeps the
 * snapshot on disk, the puller takes it in pieces and goes on from the byte a broken piece stopped at.
 * The receiver simulates a cut response at a known offset.
 */
describe("pulling a snapshot over a link that breaks", async () => {
  const homeA = mkdtempSync(join(tmpdir(), "omem-resume-server-"));
  const homeB = mkdtempSync(join(tmpdir(), "omem-resume-laptop-"));
  writeFileSync(join(homeA, "config.json"), JSON.stringify({ node: { id: "server" } }));
  writeFileSync(join(homeB, "config.json"), JSON.stringify({ node: { id: "laptop" } }));
  const a = await boot(await readyHome(homeA), { port: 0, quiet: true, background: false });
  const b = await boot(await readyHome(homeB), { port: 0, quiet: true, background: false });
  const A = a.app;
  const B = b.app;
  A.config.token = "owner-server";
  // Enough text that the snapshot is several pieces long.
  for (let i = 0; i < 40; i++) await importText(A, "personal", { title: `报销制度 ${i}`, text: `# 报销制度 ${i}\n\n${`差旅报销在出差结束后 ${i + 1} 天内提交。`.repeat(400)}`, kind: "doc" });

  const payload = randomBytes(1_300_000);
  writeFileSync(join(A.libraryDir, "example.bin"), payload);
  // What the link does to the next responses.
  const link = { cutDataAfter: -1, dataGone: 0, oldServer: false, corrupt: false };
  const seen: string[] = [];
  afterAll(async () => {
    await b.server.close();
    await a.server.close();
  });
  await addPeer(B, (await invite(A, { userId: "owner", url: A.baseUrl! })).code);
  // Between devices even the request paths are now encrypted. Cut the stream on the
  // receiving side of the real TLS connection, before the downloader sees the bytes.
  const send = globalThis.fetch;
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vault.clear(); });
  beforeEach(() => {
    Object.assign(link, { cutDataAfter: -1, dataGone: 0, oldServer: false, corrupt: false });
    seen.length = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = String(url).replace("https://device.invalid", "");
      if (!path.startsWith("/api/peer/")) return send(url, init);
      const method = init?.method ?? "GET";
      const data = method === "GET" && path.endsWith("/data");
      seen.push(method + " " + path + (data ? " " + new Headers(init?.headers).get("range") : ""));
      if (link.oldServer && method === "POST" && path === "/api/peer/snapshot") return Response.json({}, { status: 404 });
      if (data && link.dataGone > 0) {
        link.dataGone--;
        return Response.json({}, { status: 404 });
      }
      const up = await send(url, init);
      if (data && link.corrupt) {
        const bytes = new Uint8Array(await up.arrayBuffer());
        bytes[bytes.length - 1] ^= 1;
        return new Response(bytes, { status: up.status, headers: up.headers });
      }
      if (!data || link.cutDataAfter < 0) return up;
      const reader = up.body!.getReader();
      let room = link.cutDataAfter;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (!room) {
            await reader.cancel();
            controller.error(new Error("连接中断"));
            return;
          }
          const chunk = await reader.read();
          if (chunk.done) return controller.close();
          const part = chunk.value.subarray(0, room);
          controller.enqueue(part);
          room -= part.length;
        },
      }), { status: up.status, headers: up.headers });
    });
  });
  const titles = (f: Awaited<ReturnType<typeof fetchPeer>>) => all(f.database!.db, "select title from sources where kind = 'doc'");
  const quick = { chunkBytes: 256 * 1024, retryMs: 5, pollMs: 20 };
  const heldOnDisk = () => (existsSync(join(A.home, "tmp", "pull-held")) ? readdirSync(join(A.home, "tmp", "pull-held")) : []);

  pullIt.each([false, true])("rejects a pre-baseline snapshot and cleans both copies (overwrite=%s)", async overwrite => {
    const command = new Command();
    peerCommands(command, () => B, async () => null);
    const target = overwrite ? join(homeB, "replacement") : homeB;
    const options = overwrite ? ["--overwrite", "--to", target] : ["--only", "files"];
    const file = "0123456789abcdef.pdf";
    writeFileSync(join(A.filesDir, file), "pdf");
    const downloads = mkdtempSync(join(homeB, "downloads-"));
    vi.stubEnv("TEMP", downloads).stubEnv("TMPDIR", downloads);
    try {
      expect(tmpdir()).toBe(downloads);
      await sqliteExec(A.db, "pragma user_version = 295");
      await expect(command.parseAsync(["peer", "pull", "server", ...options], { from: "user" }))
        .rejects.toThrow("这份库是第 295 版，比基线（296）旧；先用并基线之前的版本（dbece9793）打开一次升到 296");
      expect(existsSync(join(target, "files", file))).toBe(false);
      expect(readdirSync(downloads)).toEqual([]);
      expect(heldOnDisk()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await sqliteExec(A.db, `pragma user_version = ${SCHEMA_VERSION}`);
      rmSync(join(A.filesDir, file));
    }
  }, 60_000);

  pullIt("goes on from the byte a broken piece stopped at, and the other side drops its copy afterwards", async () => {
    link.cutDataAfter = 100 * 1024;
    const said: string[] = [];
    const fetched = await fetchPeer(B, "server", { selection: { parts: ["library"], strip: true }, log: (s) => said.push(s), ...quick });
    try {
      expect(await titles(fetched)).toHaveLength(40);
      expect(await fetched.database!.assets.get("library-history/info")).toBeDefined();
      expect(existsSync(fetched.libraryDir)).toBe(false);
    } finally { cleanupFetched(fetched); }
    // Resume exactly where the previous ciphertext range was cut.
    const starts = seen.filter((s) => s.includes("/data ")).map((s) => Number(/bytes=(\d+)-/.exec(s)![1]));
    expect(starts.length).toBeGreaterThan(3);
    expect(starts[0]).toBe(0);
    for (let i = 1; i < starts.length; i++) {
      const got = starts[i - 1] + 100 * 1024;
      expect(starts[i]).toBeLessThanOrEqual(got);
      expect(starts[i]).toBeGreaterThan(starts[i - 1]);
    }
    expect(seen.filter((s) => s === "POST /api/peer/snapshot")).toHaveLength(1);
    expect(said.join("\n")).toMatch(/分块取/);
    expect(said.join("\n")).toMatch(/时断了.*接着传/);
    expect(seen.at(-1)).toMatch(/^DELETE \/api\/peer\/snapshot\/[a-f0-9]+$/);
    expect(heldOnDisk()).toEqual([]);
  }, 60_000);

  const receiveDir = join(B.home, "tmp", "pull-receive");
  const allowVault = () => vi.stubEnv("OMEM_SYNC_MEMORY_ONLY", "0").stubEnv("DBUS_SESSION_BUS_ADDRESS", "test");
  const pause = async () => {
    allowVault();
    link.cutDataAfter = 100 * 1024;
    await expect(fetchPeer(B, "server", {
      ...quick, selection: { parts: ["library"], strip: true }, stallMs: 500,
      log: line => { if (line.includes("时断了")) link.cutDataAfter = 0; },
    })).rejects.toThrow(/没再收到数据/);
    link.cutDataAfter = -1;
    const [id] = heldOnDisk();
    const dir = join(A.home, "tmp", "pull-held", id);
    await vi.waitFor(() => expect(readdirSync(dir).sort()).toEqual(["complete", "data.enc"]), { timeout: 10_000 });
    const local = readdirSync(receiveDir);
    expect(local).toHaveLength(1);
    const file = join(receiveDir, local[0]);
    expect(statSync(file).size).toBe(100 * 1024);
    expect(vault.size).toBe(1);
    return { file, dir };
  };

  pullIt("resumes from ciphertext after restarting the sender and reopening the receiving cache", async () => {
    const { file, dir } = await pause();
    const encrypted = readFileSync(join(dir, "data.enc"));
    expect(readFileSync(file).equals(encrypted.subarray(0, 100 * 1024))).toBe(true);
    expect(encrypted.includes(payload.subarray(0, 64))).toBe(false);
    expect(encrypted.includes("SQLite format")).toBe(false);
    const marker = readFileSync(join(dir, "complete"), "utf8");
    expect(Object.keys(JSON.parse(marker)).sort()).toEqual(["bytes", "owner"]);
    expect(marker).not.toContain([...vault.values()][0]);
    closeHeldSnapshots(A);
    clearHeldSnapshots(A);
    const start = seen.length;
    const fetched = await fetchPeer(B, "server", { ...quick, selection: { parts: ["library"], strip: true } });
    try {
      expect(seen.slice(start).find(s => s.includes("/data "))).toContain("bytes=102400-");
      expect(seen.filter(s => s === "POST /api/peer/snapshot")).toHaveLength(1);
      let offset = 0;
      for await (const bytes of fetched.database!.assets.read("library/example.bin")) {
        expect(bytes.equals(payload.subarray(offset, offset + bytes.length))).toBe(true);
        offset += bytes.length;
      }
      expect(offset).toBe(payload.length);
      expect(readdirSync(fetched.dbDir)).toEqual([expect.stringMatching(/\.enc$/)]);
      expect(existsSync(join(fetched.dbDir, "omem.db"))).toBe(false);
      expect(await titles(fetched)).toHaveLength(40);
      expect(heldOnDisk()).toEqual([]);
      expect(readdirSync(receiveDir)).toEqual([]);
      expect(vault.size).toBe(0);
    } finally { cleanupFetched(fetched); }
  }, 30_000);

  pullIt("第二批附件断网后复用已收完的密文，重启只接着拿中断的那一批", async () => {
    allowVault();
    const names = [...Array.from({ length: 500 }, (_, i) => i.toString(16).padStart(16, "0") + ".png"), "ffffffffffffffff.bin"];
    const large = randomBytes(1024 * 1024 + 250_000);
    for (const name of names) writeFileSync(join(A.filesDir, name), name.endsWith(".bin") ? large : "sample");
    const opts = { ...quick, selection: { parts: ["files" as const], strip: true } };
    try {
      await expect(fetchPeer(B, "server", { ...opts, stallMs: 400, log: line => {
        if (line.includes("500/501")) link.cutDataAfter = 100_000;
        if (line.includes("时断了")) link.cutDataAfter = 0;
      } })).rejects.toThrow(/没再收到数据/);
      expect(readdirSync(receiveDir).filter(n => n.endsWith(".done.enc"))).toHaveLength(2);
      expect(vault.size).toBe(3);
      expect(readdirSync(join(B.home, "tmp", "pull-import"))).toEqual([]);
      link.cutDataAfter = -1;
      const [last] = heldOnDisk();
      await vi.waitFor(() => expect(existsSync(join(A.home, "tmp", "pull-held", last, "complete"))).toBe(true), { timeout: 10_000 });
      closeHeldSnapshots(A);
      clearHeldSnapshots(A);
      const at = seen.length;
      const copy = await fetchPeer(B, "server", opts);
      try {
        expect(seen.slice(at).some(s => s.startsWith("POST"))).toBe(false);
        expect(seen.slice(at).find(s => s.includes("/data "))).toContain("bytes=100000-");
        expect(copy.fetchedFiles).toHaveLength(501);
        expect(existsSync(copy.filesDir)).toBe(false);
        const contents: Buffer[] = [];
        for await (const chunk of copy.database!.assets.read("files/ffffffffffffffff.bin")) contents.push(chunk);
        expect(Buffer.concat(contents).equals(large)).toBe(true);
        expect(vault.size).toBe(0);
        expect(readdirSync(receiveDir)).toHaveLength(0);
      } finally { cleanupFetched(copy); }
    } finally { for (const name of names) rmSync(join(A.filesDir, name), { force: true }); }
  }, 45_000);

  pullIt("expires a stopped download, discards ciphertext even while locked and retries key removal", async () => {
    const { file } = await pause();
    const old = new Date(Date.now() - 31 * 60_000);
    utimesSync(file, old, old);
    await sweepReceived(B, true);
    expect(existsSync(file)).toBe(false);
    expect(statSync(file.replace(/\.enc$/, ".discard")).size).toBe(0);
    expect(vault.size).toBe(1);
    await sweepReceived(B);
    expect(vault.size).toBe(0);
    expect(readdirSync(receiveDir)).toEqual([]);
    expect(sweepHeldSnapshotsForTests(Date.now() + 31 * 60_000)).toBe(0);
  }, 30_000);

  pullIt("refuses altered ciphertext and forgets the download instead of importing it", async () => {
    allowVault();
    link.corrupt = true;
    await expect(fetchPeer(B, "server", { ...quick, selection: { parts: ["library"], strip: true } })).rejects.toThrow("块校验失败");
    expect(heldOnDisk()).toEqual([]);
    expect(readdirSync(receiveDir)).toEqual([]);
    expect(vault.size).toBe(0);
    expect(existsSync(join(B.libraryDir, "example.bin"))).toBe(false);
  });

  pullIt("keeps no recovery key after a failed memory-only pull, even with an unlocked keyring", async () => {
    allowVault();
    link.cutDataAfter = 0;
    await expect(fetchPeer(B, "server", { ...quick, selection: { parts: [] }, memoryOnly: true, stallMs: 200 })).rejects.toThrow(/没再收到数据/);
    expect(vault.size).toBe(0);
    expect(readdirSync(receiveDir)).toEqual([]);
    expect(heldOnDisk()).toEqual([]);
  });

  pullIt("previews the database without exporting or writing any library, attachment or manifest files", async () => {
    const fetched = await fetchPeer(B, "server", { ...quick, selection: { parts: ["library", "files", "repos", "runs"], strip: true }, dryRun: true });
    try {
      expect(await titles(fetched)).toHaveLength(40);
      expect(fetched.database!.manifest.takenAt).toBeTruthy();
      expect(readdirSync(fetched.dbDir).filter(name => name !== "files")).toEqual([expect.stringMatching(/^[a-f\d-]+\.enc$/)]);
      expect(existsSync(fetched.filesDir)).toBe(false);
      expect(seen.filter(s => s.includes("/data "))).toHaveLength(1);
    } finally { cleanupFetched(fetched); }
  });

  pullIt("rejects an incomplete batch when a listed attachment disappears before it is packed", async () => {
    const present = "1111111111111111.pdf", gone = "2222222222222222.pdf";
    for (const name of [present, gone]) writeFileSync(join(A.filesDir, name), name);
    const haveFile = vi.fn((name: string) => name === present);
    try {
      const pull = fetchPeer(B, "server", {
        selection: { parts: ["files"], strip: true }, ...quick, haveFile,
        log(line) { if (line.startsWith("附件：")) rmSync(join(A.filesDir, gone)); },
      });
      await expect(pull.then(cleanupFetched)).rejects.toThrow(/附件.*缺少 1 个/);
      expect(haveFile).toHaveBeenCalledTimes(2);
      expect(heldOnDisk()).toEqual([]);
    } finally {
      for (const name of [present, gone]) rmSync(join(A.filesDir, name), { force: true });
    }
  });

  pullIt("gives up once nothing has got through for the time allowed, saying how far it came", async () => {
    link.cutDataAfter = 0;
    await expect(fetchPeer(B, "server", { selection: { parts: [], strip: true }, ...quick, stallMs: 300 })).rejects.toThrow(/快照传到 0\.0 MB \/ .* MB 后 .*没再收到数据/);
    expect(heldOnDisk()).toEqual([]);
  }, 60_000);

  pullIt("asks for a new snapshot when the other side lost the one it kept (a restart)", async () => {
    link.dataGone = 1;
    const said: string[] = [];
    const fetched = await fetchPeer(B, "server", { selection: { parts: [], strip: true }, log: (s) => said.push(s), ...quick });
    try { expect(await titles(fetched)).toHaveLength(40); } finally { cleanupFetched(fetched); }
    expect(seen.filter((s) => s === "POST /api/peer/snapshot")).toHaveLength(2);
    expect(said.join("\n")).toMatch(/重新要一份/);
  }, 60_000);

  pullIt("never falls back to a plaintext stream from an older device", async () => {
    link.oldServer = true;
    await expect(fetchPeer(B, "server", { selection: { parts: [], strip: true }, ...quick })).rejects.toThrow("不支持加密快照");
    expect(seen.some(s => s.startsWith("GET /api/peer/snapshot?"))).toBe(false);
  });

  pullIt("serves a kept snapshot by byte range, keeps two at most, and removes one nobody asked about for half an hour", async () => {
    const ask = async () => ((await (await peerFetch(B, "server", "/api/peer/snapshot", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ parts: "", strip: true, protocol: 2, publicKey: (await recipient()).publicKey }) })).json()) as { id: string }).id;
    const info = async (id: string) => {
      const res = await peerFetch(B, "server", `/api/peer/snapshot/${id}`);
      return res.ok ? ((await res.json()) as { state: string; size?: number }) : { state: `${res.status}` };
    };
    const first = await ask();
    let ready = await info(first);
    for (let i = 0; ready.state === "building" && i < 500; i++) {
      await new Promise((r) => setTimeout(r, 20));
      ready = await info(first);
    }
    expect(ready).toMatchObject({ state: "ready", size: expect.any(Number) });
    const size = ready.size!;
    const piece = await peerFetch(B, "server", `/api/peer/snapshot/${first}/data`, { headers: { range: "bytes=512-1023" } });
    expect(piece.status).toBe(206);
    expect(piece.headers.get("content-range")).toBe(`bytes 512-1023/${size}`);
    expect((await piece.arrayBuffer()).byteLength).toBe(512);
    const past = await peerFetch(B, "server", `/api/peer/snapshot/${first}/data`, { headers: { range: `bytes=${size}-` } });
    expect(past.status).toBe(416);
    // Even another device of the same user cannot read or remove this download.
    const another = await testApp();
    try {
      await addPeer(another, (await invite(A, { userId: "owner", url: A.baseUrl! })).code);
      const path = "/api/peer/snapshot/" + first;
      expect((await peerFetch(another, "server", path)).status).toBe(404);
      expect((await peerFetch(another, "server", path + "/data")).status).toBe(404);
      expect(await (await peerFetch(another, "server", path, { method: "DELETE" })).json()).toEqual({ dropped: false });
    } finally { another.db.close(); }
    // A request without a device cannot get the file either.
    expect((await fetch(`${A.baseUrl}/api/peer/snapshot/${first}`, { headers: { authorization: "Bearer nobody" } })).status).toBeGreaterThanOrEqual(401);
    // A third one pushes out the one used longest ago.
    const second = await ask();
    await info(first);
    const third = await ask();
    expect((await info(second)).state).toBe("404");
    expect((await info(first)).state).toBe("ready");
    expect((await info(third)).state).not.toBe("404");
    expect(sweepHeldSnapshotsForTests(Date.now() + 31 * 60_000)).toBe(0);
    expect((await info(first)).state).toBe("404");
    await new Promise((r) => setTimeout(r, 300));
    sweepHeldSnapshotsForTests(Date.now());
  }, 60_000);

  it("encrypted attachment batches need no extra leading file for a name beginning with 80", async () => {
    const { fileBatches } = await import("../../../src/kernel/peers/pull-transfer.ts");
    const names = Array.from({ length: 1001 }, (_, i) => "80" + String(i).padStart(14, "0") + ".png");
    const batches = fileBatches(names);
    expect(batches.map(batch => batch.length)).toEqual([500, 500, 1]);
    expect(batches.flat()).toEqual(names);
  });

  it("reads a Range header", () => {
    expect(byteRange(undefined, 100)).toEqual({ start: 0, end: 99, partial: false });
    expect(byteRange("bytes=10-19", 100)).toEqual({ start: 10, end: 19, partial: true });
    expect(byteRange("bytes=90-", 100)).toEqual({ start: 90, end: 99, partial: true });
    expect(byteRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99, partial: true });
    expect(byteRange("bytes=100-", 100)).toBeNull();
  });
});
