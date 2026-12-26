import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { scoreSentences, type Samples } from "../../../../scripts/eval/capture-sentences.ts";
import type { App } from "../../../../src/core/app.ts";
import { decisionOn } from "../../../../src/kernel/identity/capture/checks.ts";
import { judgeWhole, outdated } from "../../../../src/kernel/identity/capture/judge.ts";
import { captureBook, saveCaptureRule, type CaptureCondition } from "../../../../src/kernel/identity/capture/rules.ts";
import { testApp } from "../../../helpers.ts";
import { fakeJudge } from "./fake-judge.ts";

/** 一句话规则：核对用的 200 条样本，和哪几条规则还要问（src/kernel/identity/capture/{judge,rules}.ts）。 */
const samples = JSON.parse(readFileSync(new URL("../../../fixtures/capture-sentences.json", import.meta.url), "utf8")) as Samples;
let app: App;
let model: ReturnType<typeof fakeJudge>;
beforeEach(async () => { app = await testApp(); });
afterEach(() => { model?.stop(); app.db.close(); });

it("样本是 200 条虚构的消息，每句话都有符合的和不符合的", () => {
  const lines = samples.flatMap((s) => s.chats.flatMap((c) => c.lines));
  expect(lines).toHaveLength(200);
  expect(new Set(lines.map(([, text]) => text)).size).toBeGreaterThan(190);
  for (const s of samples) for (const fits of [0, 1]) expect(s.chats.flatMap((c) => c.lines).filter((l) => l[2] === fits).length, s.says).toBeGreaterThan(5);
});

it("算漏掉和误伤：全答对是零，全说不符合就全漏；每次最多问八条，后面的带着前几条当背景", async () => {
  const fits = new Map<string, number>(samples.flatMap((s) => s.chats.flatMap((c) => c.lines.map(([sender, text, yes]) => [`${s.says}${sender}：${text}`, yes] as const))));
  model = fakeJudge(app, (text, says) => fits.get(`${says}${text}`)!);
  const right = Object.values(await scoreSentences(app, samples));
  expect(right.flatMap((s) => [...s.missed, ...s.wrong, ...s.unsure])).toEqual([]);
  expect(right.reduce((n, s) => n + s.fits + s.not, 0)).toBe(200);
  expect(Math.max(...model.asked.map((a) => a.asked.length))).toBe(8);
  const second = JSON.parse(model.asked.find((a) => a.asked.length === 2)!.read);
  expect(second["前面的消息（只是背景，不用判断）"]).toHaveLength(5);
  model.stop();
  model = fakeJudge(app, () => 0.1);
  const [first] = Object.values(await scoreSentences(app, samples.slice(0, 1)));
  expect([first.missed.length, first.wrong.length]).toEqual([first.fits, 0]);
});

it("只问还会改变结果的：前面的规则已经定了、结果一样的，都不问", async () => {
  const add = (name: string, conditions: CaptureCondition, does: object) => saveCaptureRule(app, "owner", { name, conditions, ...does });
  const about = (value: string): CaptureCondition => ({ field: "about", op: "equals", value });
  await add("一", about("甲"), { collect: "ingest" });
  await add("二", { all: [{ field: "sender", op: "equals", value: "小王" }, about("乙")] }, { collect: "skip" });
  await add("三", { field: "text", op: "contains", value: "体检" }, { collect: "skip" });
  await add("四", about("丙"), { collect: "skip" });
  const book = await captureBook(app, "owner", "lark"), facts = { kind: "group" as const, sender: ["小王"], text: "你好" };
  const open = (more: object = {}, fallback: "ingest" | "store" = "ingest") => book.open("collect", { ...facts, ...more }, fallback).map((s) => s.says);
  expect(open()).toEqual(["甲", "乙", "丙"]);
  expect(open({ sender: ["小林"] })).toEqual(["甲", "丙"]);
  expect(open({ text: "体检" })).toEqual(["甲", "乙"]);
  expect(open({ said: new Map([["甲", true]]) })).toEqual([]);
  expect(open({ said: new Map([["甲", false], ["乙", false]]) })).toEqual(["丙"]);
  // 最后剩下的那条说的和默认一样：问了也不改变什么。
  expect(open({ said: new Map([["乙", false], ["丙", false]]) })).toEqual([]);
  expect(open({ said: new Map([["乙", false], ["丙", false]]) }, "store")).toEqual(["甲"]);
});

it("整份材料先看本人再看全局，给类型选过处理方式就只看本人", async () => {
  const conditions = (value: string): CaptureCondition => ({ all: [
    { field: "kind", op: "in", value: ["doc", "event", "meeting"] },
    { field: "about", op: "equals", value },
  ] });
  const global = await saveCaptureRule(app, "owner", { name: "面试", conditions: conditions("讲面试的"), collect: "skip" }, undefined, true);
  await saveCaptureRule(app, "owner", { name: "停用", conditions: conditions("讲薪酬的"), collect: "skip", enabled: false }, undefined, true);
  const own = await saveCaptureRule(app, "owner", { name: "培训", conditions: conditions("讲培训的"), collect: "store" });
  const book = await captureBook(app, "owner", "lark");
  expect([...book.sentences.keys()]).toEqual([own.id, global.id]);
  for (const kind of ["doc", "event", "meeting"] as const) {
    expect(book.open("collect", { kind }, "ingest").map((s) => s.rule)).toEqual([own.id, global.id]);
    expect(book.open("collect", { kind }, { own: "ingest" }).map((s) => s.rule)).toEqual([own.id]);
    expect(book.open("collect", { kind, said: new Map([["讲培训的", true]]) }, "ingest")).toEqual([]);
  }
});

it("全局句子没判准，句子没改就沿用记录，改了才重判", async () => {
  model = fakeJudge(app, () => 0.5);
  const conditions = (value: string): CaptureCondition => ({ all: [{ field: "kind", op: "equals", value: "event" }, { field: "about", op: "equals", value }] });
  const { id } = await saveCaptureRule(app, "owner", { name: "面试", conditions: conditions("面试安排"), collect: "skip" }, undefined, true);
  const about = { channel: "lark", kind: "event", target: "lark:calendar:e1" };
  const book = await captureBook(app, "owner", "lark");
  expect(await judgeWhole(app, { userId: "owner", kind: "event", about, title: "项目 A", text: "安排时间", space: "personal", team: false, book, facts: { kind: "event" }, collect: "ingest", scope: "mine" })).toEqual({ open: true });
  const [check] = (await decisionOn(app, { ...about, userId: "owner" }))!.checks;
  expect(check).toMatchObject({ rule: id, result: "doubt" });
  expect(await outdated(app, "owner", check)).toBe(false);
  await saveCaptureRule(app, "owner", { conditions: conditions("面试或绩效沟通") }, id, true);
  expect(await outdated(app, "owner", check)).toBe(true);
});
