import { afterAll, describe, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { boot } from "../src/main.ts";
import { stopWorker } from "../src/agents/runs.ts";

describe("question fields through the existing editor API", async () => {
  const fixture = testApp();
  const home = fixture.home;
  fixture.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  afterAll(async () => { await server.close(); stopWorker(); app.db.close(); });
  const ask = "按钮点了没有反应";
  it("roundtrips page metadata and explicitly clears it without losing the body", async () => {
    const url = "/api/wiki/personal/page/guides/protocol";
    const payload = { title: "协议校验", body: "检查协议声明", asks: [ask] };
    const write = await server.inject({ method: "PUT", url, payload });
    expect(write.statusCode).toBe(200);
    expect(write.json().meta.asks).toEqual([ask]);
    expect((await server.inject({ method: "GET", url })).json().meta.asks).toEqual([ask]);
    const clear = await server.inject({ method: "PUT", url, payload: { ...payload, asks: [], replaceAsks: true } });
    expect(clear.json()).toMatchObject({ meta: { asks: [] }, body: write.json().body });
  });
  it("writes, replaces and inherits memory questions through the editor routes", async () => {
    const saved = await server.inject({ method: "POST", url: "/api/memories", payload: { kind: "experience", content: "检查协议声明", asks: [ask] } });
    expect(saved.statusCode).toBe(200);
    const m = saved.json();
    expect(m.asks).toEqual([ask]);
    const next = await server.inject({ method: "POST", url: `/api/memories/${m.id}/supersede`, payload: { content: "核对协议版本" } });
    expect(next.json().asks).toEqual([ask]);
    const clear = await server.inject({ method: "PATCH", url: `/api/memories/${next.json().id}`, payload: { asks: [] } });
    expect(clear.json()).toMatchObject({ id: next.json().id, content: "核对协议版本", asks: [] });
  });
});
