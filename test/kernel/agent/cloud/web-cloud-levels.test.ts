import { describe, expect, it, vi } from "vitest";
import { cloudConfig, confirmCloudProbe, confirmable, pendingProbe, probeFacts, type CloudProbe } from "../../../../web/src/modules/agent/lib/security/cloud-tools.ts";
import { freshLoads, loadFor, loadText, softSpent } from "../../../../web/src/modules/agent/lib/quota-load.ts";
import { artifactHref, importText } from "../../../../web/src/modules/runs/lib/run-cloud.ts";

const now = Date.parse("2026-12-06T08:00:00Z");
const base: CloudProbe = { id: "p2", url: "https://omem.example.com", at: "2026-12-06T07:00:00Z", mode: "header", reason: "宿主已核对 Git 往返提交和作者", confirmed: false, level: 3,
  confirmation: "豆包在云端以你的身份运行，能以你的身份操作飞书（建文档、发消息），这一点 omem 拦不住；派什么活由允许的任务类别控制；编码时代码会进入豆包云端沙箱，推回 omem 后照常检查和评审，推到 origin 仍由本人确认",
  identity: { source: "sample-login", authenticator: "sample", userId: "owner", expiresAt: "2026-12-13T08:00:00Z", reason: null },
  environment: { git: "git version 2.43.0", node: "v22.18.0", npx: "10.9.0", cli: "0.3.1", commands: { "sample-cli": "/usr/bin/sample-cli", other: null } },
  git: { ok: true, reason: "宿主已核对 Git 往返提交和作者", commit: "0123456789abcdef", author: "omem-probe <probe@example.com>" } };

describe("cloud levels", () => {
  it("treats the latest unconfirmed probe as pending, and only a passed one at this address as confirmable", () => {
    const active = { ...base, id: "p1", level: 2 as const, confirmed: true };
    expect(pendingProbe({ probe: base, active })?.id).toBe("p2");
    expect(pendingProbe({ probe: { ...active }, active })).toBeNull();
    expect(pendingProbe({ probe: null, active: null })).toBeNull();
    expect(confirmable(base, base.url)).toBe(true);
    expect(confirmable(base, "https://other.example.com")).toBe(false);
    expect(confirmable({ ...base, mode: false }, base.url)).toBe(false);
    expect(confirmable(base, null)).toBe(true);
  });

  it("says when, whose identity, the environment, Git and the reason, not the sample token's expiry", () => {
    const facts = Object.fromEntries(probeFacts(base, now).map((f) => [f.label, f]));
    expect(facts["级别"].text).toBe("L3");
    expect(facts["身份"].text).toBe("sample-login · sample");
    expect(facts["有效期"]).toBeUndefined();
    expect(facts["环境"].text).toContain("git 2.43.0");
    expect(facts["命令"].text).toBe("sample-cli");
    expect(facts["Git 往返"]).toMatchObject({ text: "通过 · 01234567", tone: "ok" });
    const expired = Object.fromEntries(probeFacts({ ...base, identity: { ...base.identity!, expiresAt: "2026-12-01T00:00:00Z" }, environment: { ...base.environment!, cli: "" } }, now).map((f) => [f.label, f]));
    expect(expired["有效期"]).toBeUndefined();
    expect(expired["环境"].text).toBe("缺 omem 轻量 CLI");
  });

  it("shows the server's confirmation word for word before confirming L2 and up, not for L1", async () => {
    const ask = vi.fn(async () => true);
    const send = vi.fn(async () => ({}));
    expect(await confirmCloudProbe(base, ask, send)).toBe(true);
    expect(ask).toHaveBeenCalledWith("确认 L3？", { message: base.confirmation, okText: "确认" });
    expect(send).toHaveBeenCalledOnce();
    const no = vi.fn(async () => false);
    const send2 = vi.fn(async () => ({}));
    expect(await confirmCloudProbe(base, no, send2)).toBe(false);
    expect(send2).not.toHaveBeenCalled();
    const ask1 = vi.fn(async () => true);
    await confirmCloudProbe({ ...base, level: 1 }, ask1, send);
    expect(ask1).not.toHaveBeenCalled();
  });
});

describe("quota load", () => {
  const q = { plan: null, readAt: null, soft: true, windows: [{ name: "1d", used: 100 }], loads: [{ model: "Model-A", loadPercent: 33.4, queueSize: 12, outQpm: 5, totalQpm: 9 }, { model: "model-b", loadPercent: null, queueSize: null, outQpm: null, totalQpm: null }], loadReadAt: "2026-12-06T07:59:00Z", loadStale: false };
  it("marks a used-up soft quota, and shows fresh loads only", () => {
    expect(softSpent(q)).toBe(true);
    expect(softSpent({ ...q, soft: false })).toBe(false);
    expect(freshLoads(q).map((l) => l.model)).toEqual(["Model-A"]);
    expect(loadText(freshLoads(q)[0])).toBe("负载 33% · 排队 12");
    expect(loadFor(q, "model-a")?.loadPercent).toBe(33.4);
    expect(freshLoads({ ...q, loadStale: true })).toEqual([]);
    expect(loadFor({ ...q, loadStale: true }, "model-a")).toBeNull();
  });
});

describe("run in the cloud", () => {
  it("says the import and links only http(s) artifacts", () => {
    expect(importText({ status: "imported", commits: 3, head: "abc" })).toEqual({ text: "已导回 3 个提交", tone: "ok" });
    expect(importText({ status: "retained", reason: "工作区有未提交的改动，保留工作区", ref: "refs/heads/omem-cloud/r1" })?.tone).toBe("warn");
    expect(importText(undefined)).toBeNull();
    expect(artifactHref({ url: "https://docs.example.com/d/1" })).toBe("https://docs.example.com/d/1");
    expect(artifactHref({ url: "javascript:alert(1)" })).toBeNull();
  });
});

it("saving one cloud setting keeps the L3 switch and its push limit", () => {
  const base = { enabled: true, tools: ["search"], ttlMinutes: 15, maxCalls: 32, backends: ["doubao"], credentialIn: "channel" as const };
  expect(cloudConfig({ ...base, git: true, gitMaxInputMB: 80, maxCalls: 10 })).toMatchObject({ git: true, gitMaxInputMB: 80, maxCalls: 10 });
  expect(cloudConfig(base)).toMatchObject({ git: false });
  expect(cloudConfig(base)).not.toHaveProperty("gitMaxInputMB");
});
