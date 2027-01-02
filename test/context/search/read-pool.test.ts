import { fork, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { availableParallelism } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeReadProcess, readCrashes, readProcess, SearchTimeout, type ReadJob } from "../../../src/context/search/read-process.ts";
import { fitRerankProcesses, rerankScores, rerankStatus, roomFor } from "../../../src/context/search/rerank.ts";
import { vectorChanges } from "../../../src/context/search/vectors/vectors.ts";
import { sqliteTestApp } from "../../helpers.ts";

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(), fork: vi.fn(),
}));

class Worker extends EventEmitter {
  pid: number;
  connected = true;
  jobs: { id: number; job: ReadJob; left: number }[] = [];
  unref() {}
  kill = vi.fn(() => { this.connected = false; });
  send = vi.fn((message: { id: number; job: ReadJob; left: number }) => {
    if (message.job) this.jobs.push(message);
  });

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  /** The database is open: it takes work. */
  ready() { this.emit("message", { ready: true }); }

  reply(result?: unknown) {
    const request = this.jobs.shift();
    expect(request).toBeDefined();
    this.emit("message", { id: request!.id, result });
  }
}

let app: Awaited<ReturnType<typeof sqliteTestApp>>;
let workers: Worker[];
/** Processes are up as soon as they are started; off, a test says when. */
let quick: boolean;
const sql = (n: number) => ({ op: "sql" as const, sql: "select ? as n", params: [n] });
const tick = () => vi.advanceTimersByTimeAsync(0);
const sqlSize = Math.min(4, Math.max(2, Math.floor(availableParallelism() / 16)));

beforeEach(async () => {
  app = await sqliteTestApp();
  workers = [];
  quick = true;
  vi.useFakeTimers();
  vi.mocked(fork).mockReset().mockImplementation(() => {
    const worker = new Worker(workers.length + 10000);
    workers.push(worker);
    if (quick) queueMicrotask(() => worker.ready());
    return worker as unknown as ChildProcess;
  });
});

afterEach(() => {
  closeReadProcess(app);
  vi.useRealTimers();
  app.db.close();
});

it("starts lazily and reuses a live idle worker while another worker is busy", async () => {
  const pool = readProcess(app);
  expect(pool.pids).toEqual([]);
  const cold = pool.request(sql(1));
  await tick();
  expect(pool.pids).toEqual([workers[0].pid]);
  workers[0].reply(1);
  await expect(cold).resolves.toBe(1);

  const slow = pool.request(sql(2));
  const fast = pool.request(sql(3));
  await tick();
  expect(workers.map(w => w.jobs[0]?.job)).toEqual([sql(2), sql(3)]);
  workers[1].reply(3);
  await expect(fast).resolves.toBe(3);

  const next = pool.request(sql(4));
  await tick();
  expect(workers).toHaveLength(2);
  expect(workers[1].jobs[0].job).toEqual(sql(4));
  workers[1].reply(4);
  workers[0].reply(2);
  await expect(Promise.all([slow, next])).resolves.toEqual([2, 4]);
});

it("uses the shortest queue at capacity and counts waiting against the deadline", async () => {
  const pool = readProcess(app);
  const busy = Array.from({ length: sqlSize }, (_, i) => pool.request(sql(i)));
  const expires = expect(pool.request(sql(10), 20)).rejects.toBeInstanceOf(SearchTimeout);
  const next = pool.request(sql(11));
  await vi.advanceTimersByTimeAsync(20);
  await expires;
  expect(workers).toHaveLength(sqlSize);
  expect(workers.every(w => w.jobs.length === 1 && !w.kill.mock.calls.length)).toBe(true);

  for (const worker of workers) worker.reply();
  await Promise.all(busy);
  await tick();
  expect(workers[0].jobs).toEqual([]);
  expect(workers[1].jobs[0].job).toEqual(sql(11));
  workers[1].reply(11);
  await expect(next).resolves.toBe(11);
});

it("puts a query behind the one that began last: one at it for long may stay there until its deadline", async () => {
  const pool = readProcess(app);
  const stuck = expect(pool.request(sql(0), 5000)).rejects.toBeInstanceOf(SearchTimeout);
  await vi.advanceTimersByTimeAsync(100);
  const busy = Array.from({ length: sqlSize - 1 }, (_, i) => pool.request(sql(i + 1)));
  await vi.advanceTimersByTimeAsync(10);
  const next = pool.request(sql(11));
  await tick();
  for (const worker of workers.slice(1)) worker.reply();
  await Promise.all(busy);
  await tick();
  const taken = workers.slice(1).find(w => w.jobs.length)!;
  expect(taken.jobs[0].job).toEqual(sql(11));
  taken.reply(11);
  await expect(next).resolves.toBe(11);
  await vi.advanceTimersByTimeAsync(5000);
  await stuck;
});

it("没写明期限的查询线上等 5 秒，测试里放宽到 15 秒", async () => {
  const waited = async (setting: string | undefined) => {
    vi.stubEnv("OMEM_READ_WAIT_MS", setting); vi.resetModules();
    const { ReadProcess } = await import("../../../src/context/search/read-process.ts");
    const reader = new ReadProcess("/tmp/示例.db"), at = Date.now();
    let ms = 0;
    const done = reader.request(sql(1)).catch(() => { ms = Date.now() - at; });
    await vi.advanceTimersByTimeAsync(60_000);
    await done; reader.stop();
    return ms;
  };
  const inTests = process.env.OMEM_READ_WAIT_MS;
  try { expect([await waited(undefined), await waited(inTests)]).toEqual([5000, 15_000]); }
  finally { vi.unstubAllEnvs(); }
});

it("keeps a different worker's queued read after an active read times out", async () => {
  const pool = readProcess(app);
  const timedOut = expect(pool.request(sql(0), 20)).rejects.toBeInstanceOf(SearchTimeout);
  const busy = Array.from({ length: sqlSize - 1 }, (_, i) => pool.request(sql(i + 1)));
  const cancelled = expect(pool.request(sql(10))).rejects.toBeInstanceOf(SearchTimeout);
  const next = pool.request(sql(11));
  await vi.advanceTimersByTimeAsync(20);
  await Promise.all([timedOut, cancelled]);
  expect(workers[0].kill).toHaveBeenCalledWith("SIGKILL");
  expect(pool.pids).toEqual(workers.slice(1).map(w => w.pid));

  for (const worker of workers.slice(1)) worker.reply();
  await Promise.all(busy);
  await tick();
  expect(workers[1].jobs[0].job).toEqual(sql(11));
  workers[1].reply(11);
  await expect(next).resolves.toBe(11);
});

it("does not take the start out of a query's time, nor stop a process that is still starting", async () => {
  quick = false;
  const limit = Number(process.env.OMEM_READ_WAIT_MS);
  const pool = readProcess(app);
  const hurried = expect(pool.request(sql(1), 20)).rejects.toBeInstanceOf(SearchTimeout);
  await vi.advanceTimersByTimeAsync(20);
  await hurried;
  expect(workers).toHaveLength(1);
  expect(workers[0].kill).not.toHaveBeenCalled();
  // The next one waits for the same process: longer than a query may take.
  const patient = pool.request(sql(2));
  await vi.advanceTimersByTimeAsync(12_000);
  expect(workers).toHaveLength(1);
  expect(workers[0].jobs).toEqual([]);
  workers[0].ready();
  await tick();
  // What was given up is not run.
  expect(workers[0].jobs).toEqual([{ id: expect.any(Number), job: sql(2), left: limit }]);
  await vi.advanceTimersByTimeAsync(limit - 100);
  workers[0].reply(2);
  await expect(patient).resolves.toBe(2);

  // Once it is up, a query has its own time and no more.
  const slow = expect(pool.request(sql(3))).rejects.toBeInstanceOf(SearchTimeout);
  await vi.advanceTimersByTimeAsync(limit);
  await slow;
  expect(workers[0].kill).toHaveBeenCalledWith("SIGKILL");
});

it("stops a process that never comes up, and counts it for the service status", async () => {
  quick = false;
  readCrashes.splice(0);
  const pool = readProcess(app);
  const given = expect(pool.request(sql(1))).rejects.toBeInstanceOf(SearchTimeout);
  await vi.advanceTimersByTimeAsync(15_000);
  await given;
  expect(workers[0].kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(45_000);
  expect(workers[0].kill).toHaveBeenCalledWith("SIGKILL");
  expect(readCrashes.splice(0)).toEqual([{ at: expect.any(Number), why: "60 秒还没有启动完" }]);
  quick = true;
  const next = pool.request(sql(2));
  await tick();
  expect(workers).toHaveLength(2);
  workers[1].reply(2);
  await expect(next).resolves.toBe(2);
});

it("starts the whole lane ahead of the first search", async () => {
  readProcess(app).warm();
  await tick();
  expect(workers).toHaveLength(sqlSize);
  const answers = Array.from({ length: sqlSize }, (_, i) => readProcess(app).request(sql(i)));
  await tick();
  expect(workers.map(w => w.jobs.length)).toEqual(workers.map(() => 1));
  for (const w of workers) w.reply();
  await Promise.all(answers);
  expect(workers).toHaveLength(sqlSize);
});

it("stops active and waiting reads across lanes when the app closes", async () => {
  const pool = readProcess(app);
  const result = Promise.allSettled([
    ...Array.from({ length: sqlSize + 1 }, (_, i) => pool.request(sql(i))),
    readProcess(app, "vector").request({ op: "prepare" }),
  ]);
  await tick();
  await app.events.emit("close");
  expect(pool.pids).toEqual([]);
  expect(workers).toHaveLength(sqlSize + 1);
  for (const worker of workers) expect(worker.kill).toHaveBeenCalledWith("SIGKILL");
  expect((await result).every(r => r.status === "rejected")).toBe(true);
});

it("keeps one vector worker alive through a timeout and forwards invalidation", async () => {
  const pool = readProcess(app, "vector");
  const timedOut = expect(pool.request({ op: "prepare" }, 20)).rejects.toBeInstanceOf(SearchTimeout);
  const next = pool.request({ op: "prepare" });
  await vi.advanceTimersByTimeAsync(20);
  await timedOut;
  expect(workers).toHaveLength(1);
  const [worker] = workers;
  expect(worker.kill).not.toHaveBeenCalled();
  expect(worker.jobs).toHaveLength(1);
  expect(vi.mocked(fork).mock.calls[0][1]).toEqual([expect.any(String), "1800000"]);
  const change = { op: "clear" };
  vectorChanges.emit("change", change);
  expect(worker.send).toHaveBeenCalledWith({ op: "invalidate", change }, expect.any(Function));
  worker.reply();
  await tick();
  worker.reply();
  await next;
});

it("lets a reranking worker finish loading after a timeout, and stops it only when it has hung", async () => {
  const pool = readProcess(app, "rerank");
  const job = { op: "rerank" as const, query: "退款", passages: ["申请退款"], config: { rerank: app.config.rerank }, timeoutMs: 20, partial: true };
  const timedOut = expect(pool.request(job, 20)).rejects.toBeInstanceOf(SearchTimeout);
  await vi.advanceTimersByTimeAsync(20);
  await timedOut;
  expect(workers[0].kill).not.toHaveBeenCalled();
  // Loaded by now: the next question goes to the same process.
  workers[0].reply(null);
  await tick();
  const next = pool.request(job, 20);
  await tick();
  expect(workers).toHaveLength(1);
  workers[0].reply([0.9]);
  await expect(next).resolves.toEqual([0.9]);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(workers[0].kill).not.toHaveBeenCalled();

  const hung = expect(pool.request(job, 20)).rejects.toBeInstanceOf(SearchTimeout);
  await vi.advanceTimersByTimeAsync(20);
  await hung;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(workers[0].kill).toHaveBeenCalledWith("SIGKILL");
});

it("splits auto reranking threads between two workers and keeps explicit thread counts", async () => {
  const pool = readProcess(app, "rerank");
  const config = app.config.rerank;
  const job = { op: "rerank" as const, query: "退款", passages: ["申请退款"], config: { rerank: config }, timeoutMs: 1000 };
  const auto = pool.request(job);
  const manual = pool.request({ ...job, config: { rerank: { ...config, threads: 3 } } });
  await tick();
  expect(workers).toHaveLength(2);
  expect(workers[0].jobs[0].job).toMatchObject({ config: { rerank: { threads: Math.max(1, Math.min(16, Math.floor(availableParallelism() / 2))) } } });
  expect(workers[1].jobs[0].job).toMatchObject({ config: { rerank: { threads: 3 } } });
  expect(config.threads).toBe(0);
  for (const worker of workers) worker.reply([1]);
  await Promise.all([auto, manual]);
});

describe("reranking processes kept in memory", () => {
  const rerank = (patch: object = {}) => (app.config.rerank = { ...app.config.rerank, enabled: true, model: app.home, threads: 2, ...patch });
  const kept = (w: Worker) => w.send.mock.calls.map(([m]) => m as { op?: string; on?: boolean }).filter((m) => m.op === "keep").at(-1)?.on;
  /** Answers every load the pool asks for, one after the other. */
  const load = async (go: Promise<void>, answers = 8) => {
    for (let i = 0; i < answers; i++) { await tick(); for (const w of workers) if (w.connected && w.jobs[0]?.job.op === "rerank-load") w.reply(); }
    await go;
  };
  const question = { op: "rerank" as const, query: "退款", passages: ["申请退款"], timeoutMs: 1000 };

  it("loads the model in as many processes as set, and asks a loaded one first", async () => {
    rerank();
    const go = fitRerankProcesses(app);
    await tick();
    // One at a time: the first load may be a download.
    expect(workers.map((w) => w.jobs[0]?.job.op)).toEqual(["rerank-load"]);
    const pool = readProcess(app, "rerank");
    await load(go);
    expect(workers).toHaveLength(2);
    expect(workers.map(kept)).toEqual([true, true]);
    expect(rerankStatus(app)).toMatchObject({ state: "ready", processes: { loaded: 2 } });
    await fitRerankProcesses(app);
    expect(workers.every((w) => !w.jobs.length)).toBe(true);

    // The first one goes: the question takes the other, not a cold start.
    workers[0].connected = false;
    workers[0].emit("exit", 0, null);
    const asked = pool.request({ ...question, config: { rerank: app.config.rerank } });
    await tick();
    expect(workers[1].jobs[0].job.op).toBe("rerank");
    workers[1].reply([1]);
    await asked;
    await load(fitRerankProcesses(app));
    expect(workers).toHaveLength(3);
    expect(rerankStatus(app)).toMatchObject({ processes: { loaded: 2 } });
  });

  it("shares each question out between the processes, busy or not, and puts the scores back in the order given", async () => {
    rerank();
    await load(fitRerankProcesses(app));
    // 退, 退退, … : the length says which passage it is.
    const passages = Array.from({ length: 20 }, (_, i) => "退".repeat(((i * 7) % 20) + 1));
    const candidates = passages.map((text, i) => ({ type: "chunk" as const, id: String(i), spaceId: "personal", text }));
    const ask = (partial = false) => rerankScores(app, "退款", candidates, { userId: "owner", partial });
    const given = (w: Worker) => (w.jobs[0]!.job as { passages: string[] }).passages;
    const answer = (w: Worker) => w.reply(given(w).map((p) => p.length / 100));

    const both = ask();
    await tick();
    expect(workers.map((w) => given(w).length)).toEqual([10, 10]);
    // The long ones are not all in one of them.
    const chars = workers.map((w) => given(w).join("").length);
    expect(Math.abs(chars[0] - chars[1])).toBeLessThanOrEqual(10);
    for (const w of workers) answer(w);
    await expect(both).resolves.toMatchObject({ scores: passages.map((p) => p.length / 100) });

    // An answer that may stop halfway stays whole. The next question's other share waits behind it.
    const first = ask(true);
    await tick();
    expect(given(workers[0])).toEqual(passages);
    const second = ask();
    await tick();
    expect(given(workers[1])).toHaveLength(10);
    for (const w of workers) answer(w);
    await tick();
    expect(given(workers[0])).toHaveLength(10);
    answer(workers[0]);
    await first;
    await expect(second).resolves.toMatchObject({ scores: passages.map((p) => p.length / 100) });

    // One share out of time: no scores at all, the search keeps its order.
    const late = ask();
    await tick();
    answer(workers[0]);
    workers[1].reply(null);
    await expect(late).resolves.toMatchObject({ scores: null });
  });

  it("gives a question the passages that fit in the time behind what is waiting, and fewer when nobody waits for it", async () => {
    rerank();
    await load(fitRerankProcesses(app));
    const candidates = Array.from({ length: 40 }, (_, i) => ({ type: "chunk" as const, id: String(i), spaceId: "personal", text: "退".repeat(i + 1) }));
    const ask = (aside = false) => rerankScores(app, "退款", candidates, { userId: "owner", aside });
    const answer = () => { for (const w of workers) if (w.jobs[0]) w.reply((w.jobs[0].job as { passages: string[] }).passages.map((p) => p.length / 100)); return tick(); };
    // The first answers say how long one takes: 20 in each process, 200 ms a passage.
    for (let i = 0; i < 8; i++) {
      const timed = ask();
      await vi.advanceTimersByTimeAsync(4000);
      await answer();
      expect((await timed).scores).toHaveLength(40);
    }
    // Seven of the ten seconds hold 70 passages: all of one question, 30 of the next, and for a third there is no point in waiting.
    const whole = ask(), rest = ask(), none = ask();
    await expect(none).resolves.toEqual({ scores: null, provider: null });
    for (let i = 0; i < 4; i++) await answer();
    expect((await whole).scores).toHaveLength(40);
    expect((await rest).scores).toEqual(Array.from({ length: 30 }, (_, i) => (i + 1) / 100));
    expect(rerankStatus(app)).toMatchObject({ cut: 2 });
    const busy = { ahead: 20, each: 200 }, o = { budgetMs: 10_000, processes: 2 };
    expect([roomFor(40, o, busy), roomFor(40, { ...o, aside: true }, busy), roomFor(40, { ...o, aside: true }, { ...busy, ahead: 40 })]).toEqual([40, 20, 0]);
    // A short list costs little and always goes in, and with nothing waiting a batch does.
    expect([roomFor(8, o, { ...busy, ahead: 500 }), roomFor(40, o, { ahead: 0, each: 5000 }), roomFor(40, o, { ahead: 8, each: 5000 })]).toEqual([8, 8, 0]);
  });

  it("drops to the number set, keeping one that is loaded, and lets them go when switched off", async () => {
    rerank();
    await load(fitRerankProcesses(app));
    workers[0].connected = false;
    workers[0].emit("exit", 0, null);
    rerank({ processes: 1 });
    await load(fitRerankProcesses(app));
    expect(workers).toHaveLength(2);
    expect(workers[1].kill).not.toHaveBeenCalled();
    expect(rerankStatus(app)).toMatchObject({ processes: { loaded: 1 } });
    rerank({ keepLoaded: false });
    await fitRerankProcesses(app);
    expect(kept(workers[1])).toBe(false);
    expect(workers[1].kill).not.toHaveBeenCalled();
    rerank({ keepLoaded: true, provider: "api" });
    await fitRerankProcesses(app);
    expect(kept(workers[1])).toBe(false);
  });

  it("starts nothing ahead when reranking is off or not kept", async () => {
    rerank({ enabled: false });
    await fitRerankProcesses(app);
    rerank({ enabled: true, keepLoaded: false });
    await fitRerankProcesses(app);
    expect(workers).toEqual([]);
  });

  it("takes a fresh process for other settings of the model, and leaves one that is scoring for the next time", async () => {
    rerank({ processes: 1 });
    await load(fitRerankProcesses(app));
    const asked = readProcess(app, "rerank").request({ ...question, config: { rerank: app.config.rerank } });
    await tick();
    rerank({ maxTokens: 256 });
    await fitRerankProcesses(app);
    expect(workers).toHaveLength(1);
    workers[0].reply([1]);
    await asked;
    await load(fitRerankProcesses(app));
    expect(workers[0].kill).toHaveBeenCalledWith("SIGKILL");
    expect(workers).toHaveLength(2);
    expect(rerankStatus(app)).toMatchObject({ processes: { loaded: 1 } });
  });

  it("waits longer each time before replacing one that keeps dying", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    rerank({ processes: 1 });
    const die = async () => {
      const go = fitRerankProcesses(app);
      await tick();
      workers.at(-1)!.connected = false;
      workers.at(-1)!.emit("exit", null, "SIGKILL");
      await go;
    };
    await die();
    await fitRerankProcesses(app);
    expect(workers).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await die();
    expect(workers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    await fitRerankProcesses(app);
    expect(workers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    await load(fitRerankProcesses(app));
    expect(workers).toHaveLength(3);
    expect(rerankStatus(app)).toMatchObject({ processes: { loaded: 1 } });
  });
});
