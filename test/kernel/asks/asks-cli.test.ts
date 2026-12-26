import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { asksBackfillCommand } from "../../../src/app/cli/asks.ts";
import { all } from "../../../src/core/db.ts";
import { ensureDefaultSchedules } from "../../../src/kernel/runs/scheduler.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { testApp, writeHomeConfig } from "../../helpers.ts";

it("passes the object limit and space through the command, including the default 20 and daily cap", async () => {
  const app = await testApp();
  await ensureDefaultSchedules(app);
  await createSpace(app, { id: "team", name: "项目 A" });
  for (let i = 0; i < 105; i++) await remember(app, { spaceId: "team", kind: "experience", content: `检查协议第 ${i} 项`, createdBy: "user" });
  await remember(app, { spaceId: "personal", kind: "experience", content: "核对连接协议", createdBy: "user" });
  const runJobs = vi.fn(async (make: Parameters<Parameters<typeof asksBackfillCommand>[2]>[0]) => await make(app));
  const parse = (args: string[]) => {
    const command = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    asksBackfillCommand(command, () => app, runJobs);
    return command.parseAsync(args, { from: "user" });
  };
  await parse(["--space", "team", "--limit", "5"]);
  expect(runJobs.mock.results).toHaveLength(1);
  expect(await all(app.db, "select space_id from runs where kind='asks-backfill'")).toEqual([{ space_id: "team" }]);
  expect(await all(app.db, "select json_array_length(json_extract(input, '$.targets')) n from runs where kind='asks-backfill' order by rowid")).toEqual([{ n: 5 }]);
  await parse(["--space", "team"]);
  expect(await all(app.db, "select id from runs where kind='asks-backfill'")).toHaveLength(2);
  expect(await all(app.db, "select json_array_length(json_extract(input, '$.targets')) n from runs where kind='asks-backfill' order by rowid")).toEqual([{ n: 5 }, { n: 20 }]);
  await parse(["--space", "team", "--limit", "1000"]);
  expect(await all(app.db, "select id from runs where kind='asks-backfill'")).toHaveLength(5);
  expect(await all(app.db, "select json_array_length(json_extract(input, '$.targets')) n from runs where kind='asks-backfill' order by rowid")).toEqual([{ n: 5 }, { n: 20 }, { n: 20 }, { n: 20 }, { n: 20 }]);
  for (const value of ["0", "-1", "1.5", "abc", "Infinity", "9007199254740992"]) await expect(parse(["--limit", value])).rejects.toThrow("对象数须为正整数");
  expect(runJobs).toHaveBeenCalledTimes(3);
  app.db.close();
});

it("本机 Wiki 命令把调用者写进运行，空目录也不借用父运行", async () => {
  const app = await testApp();
  writeHomeConfig(app.home, { port: 0, agents: { restartHold: { enabled: false } },
    search: { embeddings: { provider: "none" }, rerank: { enabled: false } } });
  const child = execFile(process.execPath, ["src/cli.ts", "--home", app.home, "wiki", "lint", "personal"], {
    encoding: "utf8", timeout: 45_000, env: { ...process.env, OMEM_URL: "", OMEM_TOKEN: "" },
  });
  const exited = new Promise<void>(done => child.once("exit", () => done()));
  try {
    await new Promise<void>((done, fail) => {
      let output = "";
      child.stdout!.on("data", text => {
        output += text;
        if (output.includes("没有受影响的页面")) done();
      });
      child.once("error", fail);
      child.once("close", code => fail(new Error(`CLI 提前退出 (${code}) ${output}`)));
    });
    expect(await all(app.db, "select user_id,beneficiary_id,identity_id,status from runs where kind='wiki-lint'")).toEqual([
      { user_id: "owner", beneficiary_id: "owner", identity_id: "owner", status: "done" },
    ]);
  } finally {
    child.kill();
    await exited;
    app.db.close();
  }
}, 60_000);

it("reports completion only after every requested batch finishes (fake ACP)", async () => {
  const app = await testApp();
  writeHomeConfig(app.home, {
    port: 0,
    agents: { default: "fake", restartHold: { enabled: false }, profiles: [{
      id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_DELAY: "300" },
    }] },
    search: { embeddings: { provider: "none" }, rerank: { enabled: false } },
  });
  for (let i = 0; i < 21; i++) await remember(app, { spaceId: "personal", kind: "experience", content: `核对协议第 ${i} 项`, createdBy: "user" });
  const child = execFile(process.execPath, ["src/cli.ts", "--home", app.home, "wiki", "asks-backfill", "--limit", "21"], {
    encoding: "utf8", timeout: 45_000, env: { ...process.env, OMEM_URL: "", OMEM_TOKEN: "" },
  });
  const exited = new Promise<void>(done => child.once("exit", () => done()));
  try {
    await new Promise<void>((done, fail) => {
      let output = "";
      child.stderr!.on("data", text => {
        output += text;
        if (output.includes("✓ 补写问法：1 个对象")) done();
      });
      child.once("error", fail);
      child.once("exit", code => fail(new Error(`CLI exited before completing the batches (${code}): ${output}`)));
    });
    expect(await all(app.db, "select status from runs where kind='asks-backfill'")).toEqual([{ status: "done" }, { status: "done" }]);
  } finally {
    // The CLI can keep background cleanup handles after printing; stop only this test's process.
    child.kill();
    await exited;
  }
  app.db.close();
}, 60_000);

it.skipIf(process.platform === "win32").each([21, 41])("one SIGINT cancels %i objects in running and queued batches through the service (fake ACP)", async limit => {
  const app = await testApp();
  const port = await new Promise<number>((done, fail) => {
    const server = createServer();
    server.once("error", fail).listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => done(port));
    });
  });
  const token = "test-cli-token";
  writeHomeConfig(app.home, {
    port, token,
    agents: { default: "fake", restartHold: { enabled: false }, profiles: [{
      id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_DELAY: "30000" },
    }] },
    search: { embeddings: { provider: "none" }, rerank: { enabled: false } },
  });
  for (let i = 0; i < limit; i++) await remember(app, { spaceId: "personal", kind: "experience", content: `核对协议第 ${i} 项`, createdBy: "user" });
  const env = { ...process.env, OMEM_URL: "", OMEM_TOKEN: "" };
  const service = execFile(process.execPath, ["src/cli.ts", "--home", app.home, "serve", "--no-background"], { env, timeout: 60_000 });
  const serviceExited = new Promise<void>(done => service.once("exit", () => done()));
  try {
    await vi.waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/settings`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      expect((await res.json()).home).toBe(app.home);
    }, { timeout: 25_000, interval: 100 });
    const child = execFile(process.execPath, ["src/cli.ts", "--home", app.home, "wiki", "asks-backfill", "--limit", String(limit)], { env, timeout: 45_000 });
    const exited = new Promise<void>(done => child.once("exit", () => done()));
    try {
      const batchCount = Math.ceil(limit / 20);
      await vi.waitFor(async () => {
        const statuses = (await all<{ status: string }>(app.db, "select status from runs where kind='asks-backfill'")).map(r => r.status);
        expect(statuses.filter(s => s === "running")).toHaveLength(2);
        expect(statuses.filter(s => s === "queued")).toHaveLength(batchCount - 2);
      }, { timeout: 25_000, interval: 100 });
      child.kill("SIGINT");
      await vi.waitFor(async () => {
        expect(await all(app.db, "select status from runs where kind='asks-backfill'")).toEqual(Array.from({ length: batchCount }, () => ({ status: "cancelled" })));
        expect(child.exitCode).toBe(0);
      }, { timeout: 10_000, interval: 100 });
      expect(await all(app.db, "select distinct coalesce(json_extract(value,'$.attempts'),0) attempts from kv where key like 'asks_backfill:%'"))
        .toEqual([{ attempts: 0 }]);
      expect(service.exitCode).toBeNull();
    } finally {
      child.kill();
      await exited;
    }
  } finally {
    service.kill();
    await serviceExited;
    app.db.close();
  }
}, 75_000);

it.skipIf(process.platform === "win32").each([1, 2])("one SIGINT cancels all requested batches with concurrency %i (fake ACP)", async concurrency => {
  // Windows process.kill cannot deliver a catchable SIGINT to this CLI subprocess.
  const app = await testApp();
  writeHomeConfig(app.home, {
    port: 0, concurrency,
    agents: { default: "fake", restartHold: { enabled: false }, profiles: [{
      id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_DELAY: "30000" },
    }] },
    search: { embeddings: { provider: "none" }, rerank: { enabled: false } },
  });
  for (let i = 0; i < 21; i++) await remember(app, { spaceId: "personal", kind: "experience", content: `检查协议第 ${i} 项`, createdBy: "user" });
  const child = execFile(process.execPath, ["src/cli.ts", "--home", app.home, "wiki", "asks-backfill", "--limit", "21"], {
    encoding: "utf8", timeout: 45_000, env: { ...process.env, OMEM_URL: "", OMEM_TOKEN: "" },
  });
  const exited = new Promise<void>(done => child.once("exit", () => done()));
  try {
    await vi.waitFor(async () => {
      const statuses = (await all<{ status: string }>(app.db, "select status from runs where kind='asks-backfill'")).map(r => r.status);
      expect(statuses.filter(s => s === "running")).toHaveLength(concurrency);
      expect(statuses.filter(s => s === "queued")).toHaveLength(2 - concurrency);
    }, { timeout: 25_000, interval: 100 });
    child.kill("SIGINT");
    await vi.waitFor(async () => {
      expect(await all(app.db, "select status from runs where kind='asks-backfill'")).toEqual([{ status: "cancelled" }, { status: "cancelled" }]);
    }, { timeout: 10_000, interval: 100 });
    expect(await all(app.db, "select distinct coalesce(json_extract(value,'$.attempts'),0) attempts from kv where key like 'asks_backfill:%'"))
      .toEqual([{ attempts: 0 }]);
  } finally {
    child.kill();
    await exited;
    app.db.close();
  }
}, 60_000);
