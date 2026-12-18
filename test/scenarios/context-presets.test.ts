import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it("Z0 后端：三套预设从 CLI 应用，经隔离冷启动完成有出处的同一回合", () => {
  const run = spawnSync(process.execPath, ["scripts/restructure/context-acceptance.ts"], {
    encoding: "utf8", timeout: 135_000, windowsHide: true,
  });
  expect(run.status, run.error?.message ?? run.stderr + run.stdout).toBe(0);
  const receipts = run.stdout.split(/\r?\n/).filter(s => s.startsWith("Z0 ")).map(s => JSON.parse(s.slice(3)));
  expect(receipts.map(r => r.preset)).toEqual(["personal-notes", "team-development", "on-call"]);
  for (const receipt of receipts) expect(receipt).toMatchObject({
    mode: "fake-acp", modelQualityVerified: false, browserVerified: false,
    verifiedTools: ["read_source", "read_page", "recall"], citations: 3,
  });
}, 140_000);

it("Z0 真实调用入口缺少显式允许或指定程序时拒绝", () => {
  for (const args of [["--agent", process.execPath], ["--allow-real-model"]]) {
    const run = spawnSync(process.execPath, ["scripts/restructure/context-acceptance.ts", ...args], {
      encoding: "utf8", timeout: 12_000, windowsHide: true,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("同时需要 --allow-real-model 和 --agent");
    expect(run.stdout).not.toContain("Z0 {");
  }
});
