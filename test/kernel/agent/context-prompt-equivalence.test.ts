import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { branches, generatePrompt, portableText, type Branch, type PromptReceipt } from "./context-prompt-helpers.ts";

const directory = fileURLToPath(new URL("./context-prompt-fixtures/", import.meta.url));
export const updateCommand = "UPDATE_PROMPT_FIXTURES=1 npx vitest run test/kernel/agent/context-prompt-equivalence.test.ts";
const update = process.env.UPDATE_PROMPT_FIXTURES === "1";
if (update) mkdirSync(directory, { recursive: true });

function receiptBytes(receipts: PromptReceipt[]) {
  const header = "# 旧入口提示词回执（UTF-8，LF）\n# 占位符：<DATA_DIR> 替换隔离临时数据目录；该目录内的路径分隔符固定为 /。\n# 时间、用户、消息及数据 id 均由固定输入生成；不替换或规整提示词空白。\n";
  return Buffer.from(header + receipts.map((r, i) => `\n=== 第 ${i + 1} 轮；systemSent=${r.systemSent} ===\n--- system (${Buffer.byteLength(r.system, "utf8")} bytes) ---\n${r.system}\n--- message (${Buffer.byteLength(r.message, "utf8")} bytes) ---\n${r.message}\n`).join(""), "utf8");
}

export function assertBytes(branch: string, actual: Buffer, expected: Buffer) {
  if (actual.equals(expected)) return;
  let offset = 0;
  while (offset < Math.min(actual.length, expected.length) && actual[offset] === expected[offset]) offset++;
  const byte = (data: Buffer) => offset < data.length ? `0x${data[offset].toString(16).padStart(2, "0")}` : "EOF";
  throw new Error(`提示词分支 ${branch}：第一处不同在 UTF-8 字节 ${offset}（从 0 开始）；期望 ${byte(expected)}，实际 ${byte(actual)}。\n如果这是有意改了提示词，用上面的命令重新生成：\n${updateCommand}`);
}

let updated = 0;
afterAll(() => {
  if (!update || updated !== branches.length) return;
  mkdirSync(directory, { recursive: true });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const date = new Date().toISOString();
  writeFileSync(join(directory, "BASELINE.md"), `# 旧提示词对照基准\n\n生成提交：${commit}\n\n生成日期（UTC）：${date}\n\n重新生成：\n\n\`\`\`sh\n${updateCommand}\n\`\`\`\n\nWindows PowerShell：\n\n\`\`\`powershell\n$env:UPDATE_PROMPT_FIXTURES = '1'\nnpx vitest run test/kernel/agent/context-prompt-equivalence.test.ts\nRemove-Item Env:UPDATE_PROMPT_FIXTURES\n\`\`\`\n\nG0 回执记录生成时的旧入口。第 3、5 期合入后，P0 必须先在同一基线提交上重采，再切换注入链。生成器在 context-prompt-helpers.ts，调用 threadTurn / runRole，沿正式入口进入 prepareRun；Agent 边界使用桩。\n\n所有演示数据均为虚构。临时数据目录用 <DATA_DIR> 替换，其子路径分隔符固定为 /；其余文本按 UTF-8 原样比较。日期、id、用户、空间、角色与向量返回固定。每个文件保留该分支所需的全部轮次和 systemSent。\n`, "utf8");
});

it.each(branches)("旧提示词按字节一致：%s", async (branch: Branch) => {
  const { receipts } = await generatePrompt(branch);
  expect(receipts.length).toBeGreaterThan(0);
  for (const r of receipts) {
    expect(r.system).toContain("# 角色：");
    expect(r.message).toContain("配送验收");
    expect(r.system + r.message).not.toContain("\r");
  }
  const first = receipts[0];
  const last = receipts.at(-1)!;
  if (branch === "session-continue") {
    expect(receipts.map(r => r.systemSent)).toEqual([true, false]);
    expect(first.message).toContain("# 会话背景");
    expect(last.message).not.toContain("# 会话背景");
  }
  if (branch === "session-rebuild") {
    expect(receipts.map(r => r.systemSent)).toEqual([true, true]);
    expect(last.message).toContain("## 本会话到目前为止的摘要");
    expect(last.message).toContain("## 最近的对话");
  }
  if (branch === "experience-over-threshold") expect(first.system.match(/^- 经验 mem:/gm)).toHaveLength(12);
  if (branch === "experience-over-threshold") expect(first.system).toContain("还有 1 条没列在这里");
  if (branch === "task-experience-over-threshold") expect(first.system.match(/^- 经验 mem:/gm)).toHaveLength(13);
  if (branch === "with-vectors") expect(first.message).toContain("项目 A 的普通配送时限为七天。");
  if (branch === "without-vectors") expect(first.message).not.toContain("项目 A 的普通配送时限为七天。");
  if (branch === "with-focus") {
    expect(first.message).toContain("# 这一轮在说的事");
    expect(first.message).not.toContain("## 本人近况");
  }
  if (branch === "without-focus") expect(first.message).not.toContain("# 这一轮在说的事");
  if (branch === "work-state-updated") {
    expect(last.systemSent).toBe(false);
    expect(last.message).toContain("# 本人近况（会话开始后重新整理过）");
    expect(last.message).toContain("开始逐项验收");
  }
  if (branch === "scene-capability-changed") {
    expect(last.systemSent).toBe(false);
    expect(last.message).toContain("# 本轮适用的场景说明");
    expect(first.system).not.toBe(last.system);
  }
  if (branch === "member") {
    expect(first.system).toContain("这次是在为 示例成员 工作");
    expect(first.system).toContain("检查结果按验收项逐条写");
    expect(first.message).not.toContain("## 本人近况");
  }
  if (branch === "with-profile") expect(first.system).toContain("# 角色：核对项目 A 的验收");
  if (branch === "guest") expect(first.message).toContain("示例访客（群里的同事");
  if (branch === "guest-role") expect(first.system).not.toContain("## 本人的偏好与以往经验");
  if (["board", "shadow", "replay"].includes(branch)) expect(first.system).not.toContain("## 本人自己的技能");
  const bytes = receiptBytes(receipts);
  const file = join(directory, `${branch}.txt`);
  if (update) writeFileSync(file, bytes);
  if (!existsSync(file)) throw new Error(`缺少提示词分支 ${branch} 的回执。如果这是有意改了提示词，用上面的命令重新生成：\n${updateCommand}`);
  assertBytes(branch, bytes, readFileSync(file));
  if (update) updated++;
}, 60_000);

it("字节比对报告首个差异，空白、UTF-8 与文件末尾均参与比较", () => {
  expect(() => assertBytes("空白自检", Buffer.from("甲 乙"), Buffer.from("甲乙"))).toThrow("字节 3");
  expect(() => assertBytes("换行自检", Buffer.from("甲\r\n"), Buffer.from("甲\n"))).toThrow("实际 0x0d");
  expect(() => assertBytes("末尾自检", Buffer.from("甲\n"), Buffer.from("甲"))).toThrow("期望 EOF");
  expect(() => assertBytes("字符自检", Buffer.from("甲"), Buffer.from("乙"))).toThrow(updateCommand);
});

it("只替换数据目录和其中的路径分隔符，保留正文反斜杠与空白", () => {
  expect(portableText("目录 C:\\demo\\data\\project-a\n正文 \\n  保留", "C:\\demo\\data"))
    .toBe("目录 <DATA_DIR>/project-a\n正文 \\n  保留");
  expect(portableText("目录 /demo/data/project-a\n正文 \\n  保留", "/demo/data"))
    .toBe("目录 <DATA_DIR>/project-a\n正文 \\n  保留");
});

it("假 ACP 经正式会话与 MCP 链收到的文本和生成函数一致", async () => {
  const generated = await generatePrompt("session-first");
  const actual = await generatePrompt("session-first", true);
  assertBytes("ACP 的 system / message", receiptBytes(actual.receipts), receiptBytes(generated.receipts));
  expect(actual.received).toHaveLength(1);
  const receipt = generated.receipts[0];
  assertBytes("ACP 实际收到的文本", Buffer.from(actual.received[0], "utf8"),
    Buffer.from(`${receipt.system}\n\n---\n\n${receipt.message}`, "utf8"));
  expect(actual.writes.map(w => w.name)).toContain("say");
}, 60_000);
