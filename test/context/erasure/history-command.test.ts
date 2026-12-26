import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../../src/core/app.ts";
import { eraseHistoryCommand } from "../../../src/context/erasure/history/cli.ts";
import { findErased } from "../../../src/context/erasure/history/find.ts";
import { devicesBehind } from "../../../src/context/erasure/history/others.ts";
import { goOn } from "../../../src/context/erasure/service.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { peerCommands } from "../../../src/kernel/peers/cli/peers.ts";
import { addPeer, invite } from "../../../src/kernel/peers/peers.ts";
import { boot } from "../../../src/main.ts";
import { readyHome, sqliteOnly } from "../../helpers.ts";
import { erase, files, gitWith, MARK, SPACE, written } from "./history-fixture.ts";

/** What a person types at the prompts, in order: given the question, the answer. */
let answers: ((question: string) => string)[] = [];
vi.mock("@inquirer/prompts", async (original) => ({ ...await original<object>(), input: async (q: { message: string }) => answers.shift()!(q.message) }));

/** The command itself, and the other devices as it finds them over HTTP. */
describe.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("omem erase-history", async () => {
  const start = async (id: string) => {
    const home = mkdtempSync(join(tmpdir(), `omem-history-${id}-`));
    writeFileSync(join(home, "config.json"), JSON.stringify({ node: { id }, timezone: "UTC", members: { ownerSeesPersonal: false } }));
    const s = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    s.app.config.token = `owner-${id}`;
    return s;
  };
  const a = await start("server"), b = await start("laptop"), A = a.app, B = b.app;
  stopWorker();
  await addPeer(B, (await invite(A, { userId: "owner", url: A.baseUrl! })).code);
  await addPeer(A, (await invite(B, { userId: "owner", url: B.baseUrl! })).code);
  await written(A);
  afterAll(async () => {
    for (const s of [a, b]) { await goOn(s.app); await s.server.close(); }
  });
  afterEach(() => { vi.restoreAllMocks(); process.exitCode = 0; });
  /** Runs a command as typed; what it printed. */
  const type = async (home: string, ...args: string[]) => {
    const said: string[] = [], program = new Command().exitOverride(), opened: App[] = [], at = async (dir: string) => { const app = await App.open(dir); opened.push(app); return app; };
    for (const k of ["log", "error"] as const) vi.spyOn(console, k).mockImplementation((...x) => void said.push(x.join(" ")));
    eraseHistoryCommand(program, (dir) => at(dir ?? home), async () => (up-- > 0 ? "http://127.0.0.1" : null));
    peerCommands(program, () => at(home), async () => null);
    // The process that ran it would be gone.
    try { await program.parseAsync(args, { from: "user" }); } finally { for (const app of opened) if (app.db.isOpen) app.db.close(); }
    return said.join("\n");
  };
  /** How many more times the service is found running. */
  let up = 0;
  const code = () => { const c = process.exitCode; process.exitCode = 0; return c ?? 0; };

  it("别的设备有没同步的改动、没做完删除、连不上时说得出来；都同步过才没有问题", async () => {
    const behind = async () => devicesBehind(A, await findErased(A, A.libraryDir));
    await type(B.home, "peer", "pull", "server", "--only", "library", "-y");
    await writePage(B, SPACE, "laptop", { meta: { title: "笔记本上写的" }, body: "还没同步的一页" });
    await erase(A);
    expect(await behind()).toEqual([expect.stringMatching(/laptop 有还没同步过来的改动/), expect.stringMatching(/laptop 还没做完其中 1 次删除/)]);
    await type(B.home, "peer", "pull", "server", "--only", "library", "-y");
    await goOn(B);
    await type(A.home, "peer", "pull", "laptop", "--only", "library", "-y");
    expect(await behind()).toEqual([]);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("connect ECONNREFUSED"));
    expect(await behind()).toEqual([expect.stringMatching(/连不上 laptop.*omem peer remove laptop/)]);
  });

  it("不带参数只列出来，什么都不改；真的改写不在终端里不做", async () => {
    const before = files(A.libraryDir), said = await type(A.home, "erase-history");
    expect(said).toContain("以上只是列出来，什么都没有改");
    expect(said).toContain("别人的个人空间，不列名字");
    // It is somebody else's space: how much, not what it is called.
    expect(said).not.toContain(MARK);
    expect(said).toMatch(/一共要改写 \d+ 个提交/);
    await expect(type(A.home, "erase-history", "--apply")).rejects.toThrow("由本人在这台机器的终端里运行");
    await expect(type(A.home, "erase-history", "--restore")).rejects.toThrow("由本人在这台机器的终端里运行");
    expect(files(A.libraryDir)).toEqual(before);
  });

  it("在终端里：输错数不做，服务没停不做，输对了才改写", async () => {
    const tty = [process.stdin.isTTY, process.stdout.isTTY], before = files(A.libraryDir), number = (q: string) => /提交数 (\d+)/.exec(q)![1];
    process.stdin.isTTY = process.stdout.isTTY = true;
    try {
      answers = [() => "1"];
      expect(await type(A.home, "erase-history", "--apply")).toContain("没有改。");
      up = 2;
      answers = [() => ""];
      await expect(type(A.home, "erase-history", "--apply")).rejects.toThrow("服务还在运行，没有改");
      expect(files(A.libraryDir)).toEqual(before);
      up = 1;
      answers = [() => "", number];
      const said = await type(A.home, "erase-history", "--apply");
      expect(said).toMatch(/服务停了，再看一遍[^]*清理好了：改写了 \d+ 个提交/);
      expect(said).toContain("laptop 还是旧的历史");
      expect(gitWith(join(/备份在 (.+?)，里面/.exec(said)![1], "library"), MARK).length).toBeGreaterThan(0);
      expect(gitWith(A.libraryDir, MARK)).toEqual([]);
    } finally { [process.stdin.isTTY, process.stdout.isTTY] = tty; }
  });

  it("清理以后：没换历史的设备来拉取，知识库不合并、说清楚怎么换；旧版本来拉取直接拒绝", async () => {
    const refused = await type(B.home, "peer", "pull", "server", "--only", "library", "-y");
    expect(refused).toMatch(/知识库没有合并：server 清理过知识库的历史（代号 [0-9a-f]{8}）.*omem erase-history --from server/);
    expect(code()).toBe(1);
    expect(await type(B.home, "erase-history", "--from", "server")).toMatch(/换成对方清理过的历史：\d+ 个提交用对方改写好的/);
    expect(gitWith(B.libraryDir, MARK).length).toBeGreaterThan(0);
    expect(await type(A.home, "peer", "pull", "laptop", "--only", "library", "-y")).toMatch(/laptop 还是清理之前的/);
    expect(code()).toBe(1);

    const ask = (body: object) => fetch(`${A.baseUrl}/api/peer/snapshot`, { method: "POST", headers: { authorization: "Bearer owner-server", "content-type": "application/json" }, body: JSON.stringify(body) });
    const old = await ask({ parts: "library", strip: true, files: "separate" });
    expect([old.status, (await old.json() as { error: string }).error]).toEqual([409, expect.stringContaining("omem 版本旧")]);
    expect((await fetch(`${A.baseUrl}/api/peer/snapshot?parts=library&strip=1`, { headers: { authorization: "Bearer owner-server" } })).status).toBe(409);
    expect((await ask({ parts: "", strip: true, files: "separate" })).status).toBe(200);
    expect((await ask({ parts: "library", strip: true, files: "separate", history: true })).status).toBe(200);
  });
});
