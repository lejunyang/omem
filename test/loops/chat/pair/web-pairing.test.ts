/// <reference path="../../../../web/src/env.d.ts" />
import { expect, it, vi } from "vitest";
import { configSchema } from "../../../../src/core/config.ts";
import { settingsPatch } from "../../../../src/kernel/identity/settings-sections.ts";
import { PAIR_LABELS, pairingLine, type PairDisplay } from "../../../../src/loops/chat/pair/pair-labels.ts";

vi.mock("../../../../web/src/api.ts", () => ({ get: vi.fn(() => Promise.reject(new Error("offline"))) }));
// The web client uses bundler resolution; the root test project uses NodeNext.
const web = await import("../../../../web/src/modules/chat/lib/" + "pairing.ts");

const merged = { agreed: 3, oneSided: 1, conflicts: 1, resolved: 1, unresolved: 1 };
const samples: PairDisplay[] = [
  { notes: 0, beforeAnswer: 0 },
  { notes: 3, beforeAnswer: 2 },
  { checked: true, gaps: 0 },
  { checked: true, gaps: 2, must: 1, checkChanged: true },
  { checked: true, gaps: 1, checkChanged: false },
  { checked: false, gaps: 1 },
  { looks: 3, nudges: 1, askedOwner: false },
  { looks: 2, nudges: 0, askedOwner: true },
  { looks: 4, nudges: 0, askedOwner: false },
  { notes: 2, beforeAnswer: 1, checked: true, gaps: 0, looks: 2, nudges: 1 },
  { double: { result: "merged", reason: null, summary: merged } },
  { double: { result: "merged", reason: null, summary: { ...merged, oneSided: 0, conflicts: 0 } } },
  { double: { result: "merged", reason: null, summary: null } },
  { double: { result: "running", reason: null, summary: null } },
  ...(["no-ai", "capacity", "quota", "second-failed", "timeout", "merge-failed", "cancelled"] as const).flatMap((reason) => [
    { double: { result: "first", reason, summary: null, mergeRunId: null } },
    { double: { result: "first", reason, summary: null, mergeRunId: "r_merge" } },
  ]),
];

it.each(samples.map((s) => [JSON.stringify(s), s] as const))("puts an older message's line in the server's words: %s", (_, sample) => {
  expect(web.composePairLine(sample as never)).toBe(pairingLine(sample, true));
});

it("keeps the page's names in step with the server's", () => {
  for (const [key, value] of Object.entries(web.PAIR_LABEL_DEFAULTS)) expect(PAIR_LABELS[key as keyof typeof PAIR_LABELS], key).toEqual(value);
});

it("shows the server's line, adds the wait, and stays quiet when no kind has anything to say", () => {
  const scout = { scoutRunId: "r_s", notes: 2, beforeAnswer: 1, deliver: "hold" as const, holdMs: 12_000, line: "服务端的话" };
  expect(web.pairLine(scout)).toBe("服务端的话 · 回答多等了 12 秒");
  expect(web.pairLineShown({ ...scout, notes: 0 })).toBe(false);
  expect(web.pairLineShown({ looks: 3, nudges: 0, askedOwner: false, watchRunIds: ["r_w"] })).toBe(false);
  expect(web.pairLineShown({ checkRunId: "r_c", checked: true, gaps: 0 })).toBe(true);
  expect(web.pairLine({ checkRunId: "r_c", checked: true, gaps: 0, checkDeliver: "followup", checkHoldMs: 0 })).toBe("复核：通过");
});

it("says what 改稿 found, and leads to the answer's own run, where both versions are", () => {
  const rewrite = { checkId: "oc_1", show: "both" as const, why: "第一句没有结论" };
  const line = (r: object, others: PairDisplay = {}) => pairingLine({ ...others, rewrite: { ...rewrite, ...r } as never }, true);
  expect(line({ result: "running" })).toBe("触发了改写：第一句没有结论");
  expect(line({ result: "revised" })).toBe("触发了改写：第一句没有结论");
  expect(line({ result: "original" })).toBe("没改成，用原回答");
  expect(line({ result: "revised", show: "final" })).toBe("改过写法：第一句没有结论");
  expect(line({ result: "original", show: "final" }, { checked: true, gaps: 0 })).toBe("复核：通过 · 触发了改写，没改成，用原回答");
  const meta = { rewrite: { ...rewrite, result: "revised" as const }, line: line({ result: "revised" }) };
  expect(web.pairLineShown(meta)).toBe(true);
  expect(web.pairLine(meta)).toBe("触发了改写：第一句没有结论");
  expect(web.pairLink(meta, "r_turn")).toBe("r_turn");
});

it("links the line to the one Pair run that spoke, or to the answer's run when several did", () => {
  expect(web.pairLink({ checkRunId: "r_c", checked: true, gaps: 1 }, "r_turn")).toBe("r_c");
  expect(web.pairLink({ looks: 2, nudges: 1, watchRunIds: ["r_w1", "r_w2"] }, "r_turn")).toBe("r_w2");
  const double = { secondRunId: "r_2", secondAI: null, mergeRunId: "r_m", result: "merged" as const, reason: null, waitMs: 1, summary: merged };
  expect(web.pairLink({ double }, "r_turn")).toBe("r_m");
  expect(web.pairLink({ scoutRunId: "r_s", notes: 1, checkRunId: "r_c", checked: true, gaps: 0 }, "r_turn")).toBe("r_turn");
  expect(web.pairRuns({ scoutRunId: "r_s", checkRunId: "r_c", watchRunIds: ["r_w"], double })).toEqual(["r_s", "r_c", "r_w", "r_2", "r_m"]);
});

it("saves the whole pairing so the server keeps the preset and switches the page meant", () => {
  const save = (base: ReturnType<typeof configSchema.parse>, op: object) =>
    configSchema.parse(settingsPatch(base, web.pairingChange(base.pairing as never, op))).pairing;
  const steady = configSchema.parse({ pairing: { preset: "steady", scout: { maxNotes: 5 } } });
  // A field under a fixed preset keeps it.
  expect(save(steady, { kind: "check", change: { minAnswerChars: 120, enabled: false } }))
    .toMatchObject({ preset: "steady", scout: { enabled: true, maxNotes: 5 }, check: { enabled: true, minAnswerChars: 120 } });
  // A fixed preset to custom keeps what was on.
  const custom = save(steady, { preset: "custom" });
  expect(custom).toMatchObject({ preset: "custom", scout: { enabled: true }, check: { enabled: true }, watch: { enabled: false } });
  // Under custom each switch is its own, watch and double included.
  const withWatch = configSchema.parse({ pairing: custom });
  expect(save(withWatch, { kind: "watch", enabled: true })).toMatchObject({ preset: "custom", watch: { enabled: true }, check: { enabled: true } });
  expect(save(withWatch, { kind: "check", enabled: false })).toMatchObject({ preset: "custom", scout: { enabled: true }, check: { enabled: false } });
  // Back to a fixed preset: it decides, and watch and double are never in one.
  const all = configSchema.parse({ pairing: { preset: "custom", scout: { enabled: true }, watch: { enabled: true }, double: { enabled: true, ai: "g_x" } } });
  expect(save(all, { preset: "frugal" })).toMatchObject({ preset: "frugal", scout: { enabled: true }, check: { enabled: false }, watch: { enabled: false }, double: { enabled: false, ai: "g_x" } });
  expect(save(all, { preset: "off" })).toMatchObject({ preset: "off", scout: { enabled: false } });
  // 双答's second AI as one AI.
  expect(save(all, { kind: "double", change: { ai: { profile: "other", model: "m" } } }).double).toMatchObject({ enabled: true, ai: { profile: "other", model: "m" } });
});
