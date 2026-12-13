// node scripts/restructure/identity-inventory.ts [--json] [--implicit-only]
import { resolve, relative } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { summarize, type Inventory } from "../owner-inventory.ts";
import { applyReviews, frozenSites, historicalReviews, ownerSites, snapshot, type Review } from "./identity-reviews.ts";
import { subjectRules, subjectSnapshot } from "./identity-subjects.ts";
import { scanImplicit, type Finding, type Location, type RunSite } from "./implicit-identity.ts";

type ReviewBatch = { snapshot: string; reviews: Review[] };

export type Report = {
  files: number;
  runs: RunSite[];
  findings: Finding[];
  reviewed?: ReviewBatch & { subjects: ReviewBatch; inventory: Inventory };
};

export function collectIdentities(root: string, implicitOnly = false): Report {
  const files = ts.sys.readDirectory(resolve(root, "src"), [".ts"]).sort();
  if (!files.length) throw new Error("没有找到 src 下的 TypeScript 文件，请从仓库根目录运行");
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.Latest, module: ts.ModuleKind.NodeNext, noLib: true, noResolve: true, types: [],
  });
  const checker = program.getTypeChecker();
  const report: Report = { files: files.length, runs: [], findings: [] };
  const current: ReturnType<typeof ownerSites> = [];
  const local = (path: string) => relative(root, path).replaceAll("\\", "/");
  for (const path of files) {
    const source = program.getSourceFile(path)!;
    const file = local(path);
    const { runs, findings } = scanImplicit(source, file, checker);
    for (const f of findings) if (f.definition && f.definition.file !== file) f.definition.file = local(f.definition.file);
    report.runs.push(...runs);
    report.findings.push(...findings);
    if (!implicitOnly) current.push(...ownerSites(source, file));
  }
  if (!implicitOnly) {
    const { previous, rules } = historicalReviews(root);
    const reviews = applyReviews(previous, current, rules);
    const subjects = {
      snapshot: subjectSnapshot,
      reviews: applyReviews(frozenSites(root, subjectSnapshot, subjectRules), current, subjectRules),
    };
    report.reviewed = { snapshot, reviews, subjects, inventory: summarize(current.map(s => s.entry), files.length) };
  }
  return report;
}

const where = (s: Location) => `${s.file}:${s.line}:${s.column}`;
const cell = (s?: string) => s?.replaceAll("|", "\\|") ?? "—";
const runLabels = { missing: "未指定", parent: "只给父运行", dynamic: "待追参数", user: "有用户字段" };
const types: Record<Finding["type"], string> = {
  personal: "personal 值", "personal-kind": "personal 种类", "personal-type": "personal 类型",
  "kernel-default": "内核缺省用户", "parameter-default": "模块缺省用户", "caller-default": "调用者回退到本人", "owner-default": "owner 缺省值", "owner-user": "直接指定 owner", isOwner: "isOwner 调用",
  ownerOnly: "ownerOnly 调用", callback: "作为回调传递", "sql-owner": "SQL 中的 owner", "sql-personal": "SQL 中的 personal",
};

export function markdown(report: Report) {
  const { files, runs, findings, reviewed } = report;
  const lines = [
    "# 第三期身份盘点", "", `扫描 src 下 ${files} 个 TypeScript 文件。列出的是静态候选，实际权限还要沿调用链核实。`, "",
    "## 创建运行", "", "| 入口 | 处数 |", "| --- | ---: |",
    ...Object.entries(runLabels).map(([key, label]) => `| ${label} | ${runs.filter(r => r.source === key).length} |`),
    "", `共 ${runs.length} 处。按参数形状归类，父运行可能为空，用户字段也可能回退到本人。完整列表见 JSON 的 runs。`,
  ];
  for (const type of ["missing", "parent", "dynamic"] as const) {
    const group = runs.filter(r => r.source === type);
    if (!group.length) continue;
    lines.push("", "### " + runLabels[type], "", "| 位置 | 运行 | 父运行 | 空间 |", "| --- | --- | --- | --- |",
      ...group.map(r => `| ${where(r)} | ${cell(r.kind)} | ${cell(r.parentId)} | ${cell(r.spaceId)} |`));
  }
  lines.push("", "## 隐式身份", "", "| 线索 | 处数 | 其中迁移 |", "| --- | ---: | ---: |");
  for (const [key, label] of Object.entries(types)) {
    const sites = findings.filter(f => f.type === key);
    lines.push(`| ${label} | ${sites.length} | ${sites.filter(f => f.migration).length} |`);
  }
  const helpers = findings.filter(f => f.definition);
  if (helpers.length) {
    lines.push("", "### 按定义区分同名函数", "", "| 用法 | 定义 | 处数 |", "| --- | --- | ---: |");
    const groups = new Map<string, number>();
    for (const f of helpers) {
      const key = `${types[f.type]} | ${where(f.definition!)}`;
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    for (const [key, count] of groups) lines.push(`| ${key} | ${count} |`);
  }
  if (reviewed) {
    const { subjects, inventory } = reviewed;
    for (const [phase, batch] of [[0, reviewed], [3, subjects]] as const) {
      const { reviews } = batch;
      const count = (s: Review["status"]) => reviews.filter(r => r.status === s).length;
      lines.push("", `## 第 ${phase} 期人工复核`, "",
        `快照 ${batch.snapshot.slice(0, 9)} 共 ${reviews.length} 处。原位 ${count("unchanged")}，换位置 ${count("moved")}，没有匹配 ${count("missing")}，多义 ${count("ambiguous")}，保留缺省或符号分类 ${count("protected")}。`);
      const unused = reviews.filter(r => !["unchanged", "moved"].includes(r.status));
      if (unused.length) lines.push("", "本批未沿用的结论按快照位置列出。", "",
        ...unused.map(r => `- ${where(r.before)} · ${r.status}`));
    }
    lines.push("", "## 当前 OWNER 分类", "", "| 用途 | 处数 |", "| --- | ---: |",
      ...Object.entries(inventory.counts).map(([kind, counts]) => `| ${kind} | ${counts.references} |`),
      "", `权限判断里有 ${inventory.gates.admin} 处实例管理、${inventory.gates.decision} 处决定权、${inventory.gates.pending} 处待复核。`);
  }
  lines.push("", "各处线索和调用定义见 JSON 的 findings。SQL 值无法和原文逐个对上时，位置指向字符串开头。");
  return lines.join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.some(a => !["--json", "--implicit-only"].includes(a))) {
    console.error("用法为 node scripts/restructure/identity-inventory.ts [--json] [--implicit-only]");
    process.exitCode = 1;
  } else {
    const report = collectIdentities(process.cwd(), args.includes("--implicit-only"));
    process.stdout.write(args.includes("--json") ? JSON.stringify(report, null, 2) + "\n" : markdown(report));
  }
}
