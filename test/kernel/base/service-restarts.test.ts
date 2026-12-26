import { afterEach, beforeEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { recordIncident } from "../../../src/kernel/base/diagnostics/incidents.ts";
import { noteServiceStarted, noteServiceStopping, restartSummary, unplannedRestarts } from "../../../src/kernel/base/diagnostics/service-restarts.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); });
afterEach(() => { app.db.close(); });
const UP = 30 * 86400_000; // the machine has been up for a month
const cards = () => all<{ title: string; body: string }>(app.db, "select title, body from notifications order by at, rowid");
const counted = async () => (await all<{ m: string; value: number }>(app.db, "select json_extract(dims,'$.m') m, value from metric_points where metric_id='omem.health.restarts' and length(at)=10 order by m")).map(r => ({ ...r }));

it("a planned stop is counted and not told; the first start has nothing to say", async () => {
  expect(await noteServiceStarted(app, Date.now(), UP)).toBeNull();
  await noteServiceStopping(app);
  expect(await noteServiceStarted(app, Date.now(), UP)).toMatchObject({ cause: "planned" });
  expect(await cards()).toEqual([]);
  expect(await counted()).toEqual([{ m: "planned", value: 1 }]);
  expect(await unplannedRestarts(app, 7)).toBe(0);
});

it("a crash is told at once with its reason and the runs it cut off", async () => {
  await noteServiceStarted(app, Date.now() - 60_000, UP);
  await recordIncident(app, { area: "host", code: "uncaught", severity: "fatal", message: "示例：写到已关闭的流" });
  const cut = await createRun(app, { userId: "owner", kind: "ask", title: "整理周报", spaceId: "personal", input: {} });
  await createRun(app, { userId: "owner", kind: "ask", title: "没被打断的", spaceId: "personal", input: {} });
  const bootAt = Date.now();
  await run(app.db, "update runs set input = json_set(input, '$.restarted', json(?)) where id = ?", JSON.stringify({ at: new Date(bootAt + 1).toISOString() }), cut.id);
  expect(await noteServiceStarted(app, bootAt, UP)).toMatchObject({ cause: "crash" });
  expect(await cards()).toHaveLength(1);
  expect((await cards())[0].title).toBe("omem 服务异常退出，已自动重启");
  expect((await cards())[0].body).toContain("示例：写到已关闭的流");
  expect((await cards())[0].body).toContain("打断了 1 个运行（其中 1 个在答话），已重新排队：整理周报");
  expect((await cards())[0].body).not.toContain("没被打断的");
  expect(await restartSummary(app)).toMatchObject({ days14: 1, last: { reason: "示例：写到已关闭的流" } });
});

it("an end that left no error is a kill, or the machine starting again", async () => {
  await noteServiceStarted(app, Date.now(), UP);
  expect(await noteServiceStarted(app, Date.now(), UP)).toMatchObject({ cause: "killed" });
  const alive = new Date(Date.now() - 600_000).toISOString();
  await run(app.db, "update kv set value = json_set(value, '$.aliveAt', ?) where key = 'service:session'", alive);
  expect(await noteServiceStarted(app, Date.now(), 60_000)).toMatchObject({ cause: "reboot", at: alive });
  expect(await counted()).toEqual([{ m: "killed", value: 1 }, { m: "reboot", value: 1 }]);
  expect((await one<{ n: number }>(app.db, "select count(*) n from incidents where severity='fatal'"))!.n).toBe(2);
});

it("crashes in a row update one card with the count", async () => {
  await noteServiceStarted(app, Date.now(), UP);
  for (let i = 0; i < 3; i++) await noteServiceStarted(app, Date.now(), UP);
  const shown = await all<{ title: string; body: string }>(app.db, "select title, body from notifications where json_extract(context,'$.replacedBy') is null");
  expect(shown).toHaveLength(1);
  expect(shown[0].title).toContain("第 3 次");
  expect(shown[0].body).toContain("最近 7 天共 3 次");
});
