// Every kind of report chart with fictional numbers, to look at after changing src/kernel/charts/.
// node scripts/chart-samples.ts [folder] [--style=press,lark,soft] [--color=teal] [--only=trend,dense]
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isoDay, dayNumber, weekday } from "../src/kernel/charts/pen.ts";
import { layoutPicture, pictureSchema, type PictureSpec } from "../src/kernel/charts/spec.ts";
import { CHART_STYLES, chartTheme, type ChartStyle } from "../src/kernel/charts/theme.ts";

let seed = 7;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const days = (from: string, n: number, every = 1) => Array.from({ length: n }, (_, i) => isoDay(dayNumber(from) + i * every));
const quiet = (d: string, by: number) => ([0, 6].includes(weekday(d)) ? by : 1);
const year = days("2026-11-10", 46), fortnight = days("2026-12-11", 14), weeks = days("2026-09-04", 17, 7);
const old = year.map((d, i) => Math.round((5300 - i * 66 - (i > 29 ? 420 : 0)) * quiet(d, 0.63) * (0.97 + random() * 0.06)));
const fresh = year.map((d, i) => Math.round((320 + i * 58 + (i > 29 ? 620 : 0)) * quiet(d, 0.58) * (0.96 + random() * 0.08)));
old[45] = 870; fresh[45] = 1210;
const course = (from: number, to: number, noise = 0.12) => fortnight.map((d, i) => Math.round((from + ((to - from) * i) / 13) * quiet(d, 0.72) * (1 - noise / 2 + random() * noise)));
const tickets = [14, 22, 31, 24, 17, 9, 19, 16, 23, 12, 18, 15, 5, 13, 10, 21, 12], promo = [2, 3, 4, 5, 2, 1, 5, 3, 6, 2, 5, 3, 1, 4, 3, 7, 3];
const phases = [{ from: "2026-11-10", to: "2026-11-26", text: "准备期" }, { from: "2026-11-27", to: "2026-12-08", text: "灰度 10%–50%" }, { from: "2026-12-09", to: "2026-12-25", text: "全量", strong: true }];
const months = [["2026-09-04", "2026-09-25", "9 月"], ["2026-10-02", "2026-10-30", "10 月"], ["2026-11-06", "2026-11-27", "11 月"], ["2026-12-04", "2026-12-25", "12 月"]].map(([from, to, text]) => ({ from, to, text }));
const overtaken = year.findIndex((_, i) => fresh[i] > old[i]);

type Sample = Omit<PictureSpec, "charts" | "place"> & { charts: unknown[]; place?: PictureSpec["place"] };
export const samples: Record<string, Sample> = {
  trend: {
    title: `旧后台日访问降到 ${old[44].toLocaleString("zh-CN")} 人，新后台在全量后第五天反超`, subtitle: "日访问人数（按天去重），11/10–12/25", note: "数据来源：访问看板（示例数据）。虚线段是还没过完的一天，不和整天比较。",
    charts: [{ kind: "trend", labels: year, series: [{ name: "旧后台", values: old }, { name: "新后台", values: fresh }], phases, partial: "12/25 截至 12:00", marks: [
      { at: "2026-11-16", text: "迁移弹窗上线" }, { at: "2026-11-27", text: "连锁客户开始灰度" }, { at: "2026-12-04", text: "修复登录跳转" }, { at: "2026-12-09", text: "全量切换" }, { at: "2026-12-18", text: "旧入口下线公告" },
      { at: "2026-12-05", series: "旧后台", text: "周末低谷" }, { at: year[overtaken], series: "新后台", text: "首次反超" },
    ] }],
  },
  dense: {
    title: "一张图上 11 处标注：图上放编号，说明排在下面", subtitle: "旧后台日访问人数，11/10–12/25", note: "数据来源：访问看板（示例数据）。",
    charts: [{ kind: "trend", labels: year, series: [{ name: "旧后台", values: old }], phases, partial: "截至 12:00", area: true, lines: [{ value: 3000, text: "下线门槛：连续 7 天低于 3,000" }], marks: [
      ["2026-11-11", "弹窗上线前的最高点"], ["2026-11-16", "迁移弹窗上线，当天触达 1,412 人"], ["2026-11-19", "弹窗改为每天最多出现一次"], ["2026-11-22", "周末低谷"], ["2026-11-27", "连锁客户开始灰度，先放 10%"], ["2026-12-01", "灰度放到 50%，同时补上了资质页跳转"],
      ["2026-12-04", "修复登录后跳回旧后台的问题，影响 86 个账号"], ["2026-12-05", "周末访问首次低于 2,500 人"], ["2026-12-09", "全量切换，默认进新后台"], ["2026-12-14", "新后台访问首次超过旧后台"], ["2026-12-18", "公告旧入口 1/15 下线"],
    ].map(([at, text]) => ({ at, text })) }],
  },
  weekly: {
    title: "本周工单 12 单，比上周少 9 单，低于近 16 周均值", subtitle: "每周五 12:00 切周，标签是截止日", note: "只算有主值班人、拉了群的工单，按工单号去重。",
    charts: [{ kind: "columns", labels: weeks, unit: "单", highlight: "2026-12-25", phases: months, lines: [{ value: 16.8, text: "均值 16.8" }], series: [{ name: "线索类", values: tickets.map((v, i) => v - promo[i]) }, { name: "营销类", values: promo }], marks: [{ at: "2026-09-18", text: "权限改版，集中咨询" }, { at: "2026-11-27", text: "放假一周" }] }],
  },
  compare: {
    title: "弹窗触达少了六成，点“前往”的比例反而更高", subtitle: "12/11–17 与 12/18–24 两个完整自然周，周内去重人数", note: "同一账号一周内多次出现只算一次。",
    charts: [{ kind: "compare", names: ["上周", "本周"], rows: [{ name: "看到弹窗", before: 6240, after: 2480, note: "存量账号快迁完了" }, { name: "点“前往新后台”", before: 4305, after: 2083, note: "占触达 69% → 84%" }, { name: "点“返回旧后台”", before: 2015, after: 360, good: "down", note: "回退意愿明显下降" }, { name: "迁移后七天仍活跃", before: 2410, after: 2694, good: "up" }] }],
  },
  metrics: {
    title: "本周值班：量降了，处理仍偏慢", subtitle: "12/21 00:00 – 12/25 12:00", note: "P0 / P1 均为 0。",
    charts: [{ kind: "metrics", items: [
      { label: "工单量", value: 12, unit: "单", change: "-43%", good: "down", note: "较上周", spark: [18, 15, 5, 13, 21, 12] }, { label: "解决率", value: "58%", change: "+20 个百分点", spark: [62, 55, 48, 30, 38, 58] },
      { label: "平均响应", value: 6.4, unit: "小时", change: "-2.6 小时", good: "down", note: "较上周", spark: [5, 7, 6, 8, 9, 6.4] }, { label: "平均处理", value: 72.5, unit: "小时", change: "+25%", good: "down", note: "目标 48 小时", spark: [40, 44, 52, 55, 58, 72.5] },
    ] }],
  },
  multiples: {
    title: "三个工具里，只有“工具一”的访问在快速迁走", subtitle: "每日访问次数与人数，12/11–12/24",
    charts: [{ kind: "multiples", labels: fortnight, partial: "最后一天截至 12:00", items: [["工具一", "人数降了近八成", course(1580, 210), course(395, 90)], ["工具二", "量小，波动大", course(38, 21, 0.9), course(14, 8, 0.6)], ["工具三", "基本持平", course(1260, 1150), course(520, 465)]].map(([name, note, a, b]) => ({ name, note, series: [{ name: "访问次数", values: a }, { name: "访问人数", values: b }] })) }],
  },
  gantt: {
    title: "五个项目里，资质页改版晚了一周", subtitle: "条是计划起止",
    charts: [{ kind: "gantt", today: "2026-12-25", rows: [
      { name: "旧后台下线", from: "2026-12-07", to: "2027-01-15", done: 44, milestones: [{ at: "2026-12-09", done: true }, { at: "2027-01-15" }], note: "1/15 下线" }, { name: "资质页改版", from: "2026-12-10", to: "2026-12-30", done: 45, late: true, milestones: [{ at: "2026-12-30" }], note: "预计 1/6 上线，晚 7 天" },
      { name: "应用模板 2.0", from: "2026-12-14", to: "2027-01-08", done: 41, milestones: [{ at: "2026-12-22", done: true }, { at: "2027-01-08" }], note: "1/8 全量" }, { name: "登录统一", from: "2026-12-16", to: "2026-12-24", done: 100, milestones: [{ at: "2026-12-24", done: true }], note: "已上线" }, { name: "数据看板迁移", from: "2026-12-28", to: "2027-01-18", done: 0, milestones: [{ at: "2027-01-18" }], note: "1/18 交付" },
    ] }],
  },
  table: {
    title: "代替看板截图：同一张业务表，按要看的几列重排", subtitle: "12/21–12/25 工单，按业务分；变化是和上周比", note: "浅色底是本团队负责的业务。",
    charts: [{ kind: "table", columns: [{ name: "团队", merge: true }, { name: "业务" }, { name: "工单量", type: "bar" }, { name: "工单变化", type: "change", unit: "%", good: "down" }, { name: "响应（时）", type: "number" }, { name: "响应变化", type: "change", unit: "%", good: "down" }, { name: "解决率", type: "number", unit: "%" }, { name: "P0 / P1" }], rows: [
      { cells: ["全部", null, 249, 7.8, 30.5, -17.2, 54.2, "0 / 3"], total: true }, { cells: ["平台一部", "业务甲", 61, 19.6, 28.3, -26.1, 54.1, "0 / 1"] }, { cells: ["平台一部", "业务乙", 35, 6.1, 43.8, 15.3, 60, "0 / 1"] }, { cells: ["平台二部", "业务丙", 78, 20, 33.9, -8.4, 55.1, "0 / 1"] },
      { cells: ["平台二部", "业务丁", 44, -4.3, 27.7, -34, 40.9, "0 / 0"] }, { cells: ["平台三部", "项目 A 后台", 12, -42.9, 6.4, -28.9, 58.3, "0 / 0"], highlight: true }, { cells: ["平台三部", "素材库", 19, 0, null, 3.4, 68.4, "0 / 0"] },
    ] }],
  },
  ranking: { title: "问题最多的仍是“账号与权限”，占三成", subtitle: "近四周工单按原因分", place: "document_half", charts: [{ kind: "ranking", good: "down", unit: "单", before_name: "上个四周", rows: [["账号与权限", 41, 33], ["页面打不开", 27, 35], ["数据对不上", 22, 21], ["迁移咨询", 19, 30], ["素材审核", 14, 12], ["其他", 11, 13]].map(([name, value, before], i) => ({ name, value, before, highlight: !i })) }] },
  funnel: { title: "一半人停在“确认主体”这一步", subtitle: "12/18–12/24 开始迁移的账号", place: "document_half", charts: [{ kind: "funnel", steps: [{ name: "看到弹窗", value: 2480 }, { name: "点击前往", value: 2083 }, { name: "确认主体", value: 1042, note: "资质过期占多数" }, { name: "迁移完成", value: 938 }] }] },
  waterfall: { title: "旧后台少了 1,260 人，主要来自全量切换", subtitle: "周日均访问人数的变化，按来源拆开", place: "document_half", charts: [{ kind: "waterfall", good: "down", steps: [{ name: "上周", value: 3480, total: true }, { name: "全量切换", value: -890 }, { name: "入口下线", value: -510 }, { name: "回退账号", value: 140 }, { name: "本周", value: 2220, total: true }] }] },
  heat: { title: "工单集中在周二、周四上午", subtitle: "近八周工单的提交时间", place: "document_half", charts: [{ kind: "heat", unit: "单", rows: ["周一", "周二", "周三", "周四", "周五"], columns: ["9 时", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19"], values: [[4, 9, 7, 2, 1, 5, 6, 5, 4, 2, 1], [8, 17, 14, 4, 2, 7, 9, 6, 5, 3, 1], [5, 8, 9, 3, 1, 6, 7, 8, 4, 2, 0], [9, 16, 13, 3, 2, 8, 10, 7, 6, 2, 1], [3, 6, 5, 2, 1, 4, 5, 3, 2, 0, null]] }] },
  shares: { title: "新账号占比四周里从 38% 升到 71%", subtitle: "每周活跃账号的构成，右侧是总数", place: "document_half", charts: [{ kind: "shares", parts: ["新账号", "旧账号", "员工号"], rows: [["12/4", 1980, 2810, 420], ["12/11", 2540, 2150, 410], ["12/18", 3120, 1390, 380], ["12/25", 3460, 1040, 372]].map(([name, ...values]) => ({ name, values })) }] },
  progress: { title: "迁移进度：只有连锁客户达到了月底目标", subtitle: "已迁移账号占比", place: "document_half", charts: [{ kind: "progress", rows: [{ name: "连锁客户", value: 92, goal: 90, note: "已达成" }, { name: "本地商家", value: 81, goal: 85, note: "差 312 个" }, { name: "品牌客户", value: 54, goal: 85, note: "卡在资质" }, { name: "代理商", value: 77, goal: 80, note: "差 64 个" }] }] },
  message: {
    title: "新后台在全量后第五天反超", subtitle: "日访问人数，近 20 天", place: "message", note: "示例数据。",
    charts: [{ kind: "trend", labels: year.slice(-20), series: [{ name: "旧后台", values: old.slice(-20) }, { name: "新后台", values: fresh.slice(-20) }], partial: "截至 12:00", marks: [{ at: "2026-12-09", text: "全量切换" }, { at: "2026-12-18", text: "旧入口公告" }] }],
  },
  several: {
    title: "值班：量在降，响应时间还没稳住", subtitle: "近 12 周，每周五切周", place: "document", beside: true,
    charts: [{ kind: "columns", heading: "工单量", unit: "单", labels: weeks.slice(-12), highlight: "2026-12-25", series: [{ name: "工单", values: tickets.slice(-12) }] }, { kind: "trend", heading: "平均响应", unit: "小时", labels: weeks.slice(-12), series: [{ name: "本组", values: [5, 7, 6, 8, 9, 6.4, 7, 5.2, 9.8, 8, 9, 6.4] }, { name: "全平台", muted: true, values: [28, 30, 31, 29, 27, 33, 35, 32, 31, 30, 36, 30.5] }], lines: [{ value: 12, text: "目标 12" }] }],
  },
  beside: {
    title: "两周对比：周三起本周的工单都比上周少", subtitle: "每天新开的工单", place: "message",
    charts: [{ kind: "columns", unit: "单", beside: true, labels: fortnight.slice(3, 10), series: [{ name: "上周", values: [6, 7, 9, 8, 7, 2, 1] }, { name: "本周", values: [6, 8, 5, 4, 3, null, null] }], marks: [{ at: fortnight[5], text: "新引导上线" }] }],
  },
  words: {
    title: "四个地区里只有华南没有恢复", subtitle: "每小时成功率", place: "message",
    charts: [{ kind: "trend", unit: "%", start: 90, labels: ["09:00", "10:00", "11:00", "12:00", "13:00", "14:00", "15:00", "16:00"], missing: [{ from: "12:00", to: "13:00", text: "埋点中断" }], series: [{ name: "华东", values: [99.2, 99.1, 98.9, null, null, 99, 99.3, 99.2] }, { name: "华南", values: [99, 97.2, 94.1, null, null, 93.2, 92.8, 93.5] }, { name: "华北", values: [99.4, 99.3, 99.2, null, null, 99.4, 99.5, 99.4] }, { name: "西南", values: [98.8, 98.6, 97.5, null, null, 98.4, 98.9, 98.8] }] }],
  },
};

export const sample = (name: string): PictureSpec => pictureSchema.parse({ place: "document", ...samples[name] });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { toPng } = await import("../src/kernel/charts/render.ts");
  const args = process.argv.slice(2), option = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
  const dir = resolve(args.find((a) => !a.startsWith("--")) ?? ".omem/chart-samples"), styles = (option("style")?.split(",") ?? [...CHART_STYLES]) as ChartStyle[], names = option("only")?.split(",") ?? Object.keys(samples), color = option("color");
  mkdirSync(dir, { recursive: true });
  await Promise.all(styles.flatMap((style) => names.map(async (name) => writeFileSync(join(dir, `${style}-${name}.png`), await toPng(layoutPicture(chartTheme(style, color), sample(name)))))));
  console.log(`${styles.length * names.length} 张，在 ${dir}`);
}
