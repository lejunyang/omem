import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { askDeployReset, rewrittenUpstream } from "../../../src/kernel/peers/deploy-reset.ts";
import { testApp } from "../../helpers.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=小王", "-c", "user.email=w@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, FILTER_BRANCH_SQUELCH_WARNING: "1" } }).trim();

/** origin (bare), a writer clone that pushes, and the deploy checkout that only pulls. */
function repos() {
  const base = mkdtempSync(join(tmpdir(), "omem-deploy-reset-"));
  dirs.push(base);
  const origin = join(base, "origin.git"), writer = join(base, "writer"), deploy = join(base, "deploy");
  git(base, "init", "-q", "--bare", origin);
  git(base, "clone", "-q", origin, writer);
  for (const n of [1, 2, 3]) {
    writeFileSync(join(writer, `f${n}.txt`), `第 ${n} 版\n`);
    git(writer, "add", ".");
    git(writer, "commit", "-q", "-m", `提交 ${n}`, `--date=2026-12-0${n}T10:00:00+08:00`);
  }
  git(writer, "push", "-q", "origin", "main");
  git(base, "clone", "-q", origin, deploy);
  return { origin, writer, deploy };
}

/** Rewrite every commit's tree (the clean-up), keep author, date and subject, force push. */
function rewrite(writer: string) {
  git(writer, "filter-branch", "-f", "--tree-filter", "sed -i 's/版/稿/' f*.txt", "HEAD");
  git(writer, "push", "-q", "-f", "origin", "main");
}

describe("a deploy checkout after origin's history was rewritten", () => {
  it("leaves a checkout that can fast-forward or merely diverged to the usual pull", async () => {
    const { writer, deploy } = repos();
    expect(await rewrittenUpstream(deploy)).toBeNull();
    writeFileSync(join(writer, "f4.txt"), "新\n");
    git(writer, "add", ".");
    git(writer, "commit", "-q", "-m", "提交 4");
    git(writer, "push", "-q", "origin", "main");
    expect(await rewrittenUpstream(deploy)).toBeNull(); // fast-forward
    writeFileSync(join(deploy, "local.txt"), "本地\n");
    git(deploy, "add", ".");
    git(deploy, "commit", "-q", "-m", "本地提交");
    expect(await rewrittenUpstream(deploy)).toBeNull(); // a plain divergence: no copy on origin
  });

  it("names the commits only the checkout has, and resets on the owner's word keeping the old HEAD", async () => {
    const { writer, deploy } = repos();
    writeFileSync(join(deploy, "local.txt"), "本地\n");
    git(deploy, "add", ".");
    git(deploy, "commit", "-q", "-m", "只在这台的提交");
    const before = git(deploy, "rev-parse", "HEAD");
    rewrite(writer);
    const d = (await rewrittenUpstream(deploy))!;
    expect(d).toMatchObject({ branch: "main", head: before, copied: 3, dirty: [] });
    expect(d.own).toHaveLength(1);
    expect(d.own[0]).toContain("只在这台的提交");

    const app = await testApp();
    const ask = await askDeployReset(app, deploy, d);
    expect(ask.question).toContain("只在这台的提交");
    expect((await askDeployReset(app, deploy, d)).id).not.toBe(ask.id);
    expect((await getAsk(app, ask.id)).status).toBe("cancelled"); // one open card per checkout

    const card = await askDeployReset(app, deploy, d);
    await answerAsk(app, card.id, { by: "owner", choice: 0 });
    await expect.poll(async () => (await getAsk(app, card.id)).result, { timeout: 10_000 }).toContain("已重置");
    expect(git(deploy, "rev-parse", "HEAD")).toBe(git(writer, "rev-parse", "HEAD"));
    const kept = git(deploy, "for-each-ref", "--format=%(objectname)", "refs/omem/before-reset/");
    expect(kept).toBe(before);
  });

  it("does not reset a checkout with uncommitted changes, or one that moved after the card", async () => {
    const { writer, deploy } = repos();
    rewrite(writer);
    const app = await testApp();
    writeFileSync(join(deploy, "f1.txt"), "改了没提交\n");
    const d = (await rewrittenUpstream(deploy))!;
    expect(d.dirty).toEqual(["f1.txt"]);
    const dirty = await askDeployReset(app, deploy, d);
    expect(dirty.question).toContain("未提交的改动");
    await answerAsk(app, dirty.id, { by: "owner", choice: 0 });
    await expect.poll(async () => (await getAsk(app, dirty.id)).result, { timeout: 10_000 }).toContain("没有重置");
    expect(git(deploy, "rev-parse", "HEAD")).toBe(d.head);

    git(deploy, "checkout", "--", "f1.txt");
    const card = await askDeployReset(app, deploy, d);
    writeFileSync(join(deploy, "x.txt"), "x\n");
    git(deploy, "add", ".");
    git(deploy, "commit", "-q", "-m", "卡片之后的提交");
    await answerAsk(app, card.id, { by: "owner", choice: 0 });
    await expect.poll(async () => (await getAsk(app, card.id)).result, { timeout: 10_000 }).toContain("卡片发出后检出变了");
  });

  it("does nothing when the owner says not now", async () => {
    const { writer, deploy } = repos();
    rewrite(writer);
    const app = await testApp();
    const d = (await rewrittenUpstream(deploy))!;
    const card = await askDeployReset(app, deploy, d);
    await answerAsk(app, card.id, { by: "owner", choice: 1 });
    await expect.poll(async () => (await getAsk(app, card.id)).result, { timeout: 10_000 }).toContain("没有动");
    expect(git(deploy, "rev-parse", "HEAD")).toBe(d.head);
  });
});
