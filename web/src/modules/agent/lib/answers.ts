/**
 * 回答方式的两张清单：给谁看（audiences）、消息模板（templates）。docs/v2/kernel/answer-style.md；
 * 服务端在 src/kernel/agent/answer/files.ts，接口在 src/kernel/agent/http/answers.ts。
 */
export type AnswerKind = "audiences" | "templates";
/** builtin：内置的原文；edited：改过的内置；own：自己加的。 */
type Stored = { id: string; name: string; description?: string; body: string; origin: "builtin" | "edited" | "own" };
/** 写了 yes / no 的问题，发出前还交给决策模型判。 */
export type Question = { ask: string; yes?: string; no?: string; na?: string };
export type CheckMode = "off" | "note" | "revise";
export type Audience = Stored & { roles: string[]; plain: number; plainFirst: boolean; checks: Question[] };
export type Template = Stored & {
  for: "message" | "document"; first: string; fold: string[]; limits: { first?: number; body?: number };
  avoid: string[]; checks: Question[]; check: CheckMode;
};
export type AnswerFile = Audience | Template;
export type AnswerLists = { audiences: Audience[]; templates: Template[]; defaultAudience: string; defaultTemplate: string };

export const ORIGIN_NAME: Record<Stored["origin"], string> = { builtin: "内置", edited: "改过", own: "自己加的" };

/** 正文里的一组例子。 */
export type Rewrite = { ask: string; before: string; after: string };
/** 从正文里取“改前：…”“改后：…”，上面可以有一行“问：…”；每段到空行为止。 */
export function rewrites(body: string): Rewrite[] {
  const out: Rewrite[] = [];
  let ask = "", before = "", part: "ask" | "before" | "after" | null = null;
  for (const line of body.split(/\r?\n/)) {
    const m = /^\s*(问|改前|改后)\s*[：:]\s*(.*)$/.exec(line);
    if (m) {
      part = m[1] === "问" ? "ask" : m[1] === "改前" ? "before" : "after";
      if (part === "ask") ask = m[2];
      else if (part === "before") before = m[2];
      else if (before) {
        out.push({ ask, before, after: m[2] });
        ask = before = "";
      } else part = null;
    } else if (!line.trim()) part = null;
    else if (part === "ask") ask += `\n${line}`;
    else if (part === "before") before += `\n${line}`;
    else if (part === "after") out[out.length - 1].after += `\n${line}`;
  }
  return out;
}

/** 一个下拉里能选的：管这一种的；已经选着的那份即使后来改了用途也留着。 */
export const templatesFor = (templates: Template[], use: Template["for"], selected?: string | null) => templates.filter((t) => t.for === use || t.id === selected);

/** 编辑页上的一份；数字框空着就是不限。 */
export type AnswerForm = {
  id: string; name: string; description: string; body: string;
  roles: string[]; plain: number | ""; plainFirst: boolean;
  for: Template["for"]; first: string; fold: string[]; firstMax: number | ""; bodyMax: number | ""; avoid: string[]; check: CheckMode;
  checks: Required<Question>[];
};
const EXAMPLE = "### 改写前后\n\n改前：……\n改后：……";
const NEW_BODY: Record<AnswerKind, string> = {
  audiences: `对方……\n\n- ……\n\n${EXAMPLE}`,
  templates: `1. 第一句写……\n2. 接着写……\n\n${EXAMPLE}`,
};
export function toForm(kind: AnswerKind, file: AnswerFile | null): AnswerForm {
  const a = file as Partial<Audience> | null, t = file as Partial<Template> | null;
  return {
    id: file?.id ?? "", name: file?.name ?? "", description: file?.description ?? "", body: file?.body ?? NEW_BODY[kind],
    roles: [...(a?.roles ?? [])], plain: a?.plain ?? 1, plainFirst: a?.plainFirst ?? false,
    for: t?.for ?? "message", avoid: [...(t?.avoid ?? [])], check: t?.check ?? "off",
    first: t?.first ?? "", fold: [...(t?.fold ?? [])], firstMax: t?.limits?.first ?? "", bodyMax: t?.limits?.body ?? "",
    checks: (file?.checks ?? []).map((c) => ({ ask: c.ask, yes: c.yes ?? "", no: c.no ?? "", na: c.na ?? "" })),
  };
}
/** 存的时候发给服务端的：这一种的字段加正文，`id` 在地址里。 */
export function toInput(kind: AnswerKind, f: AnswerForm) {
  const checks = f.checks.map((c) => ({ ask: c.ask.trim(), yes: c.yes.trim(), no: c.no.trim(), na: c.na.trim() })).filter((c) => c.ask)
    .map(({ na, ...c }) => (c.yes || c.no ? { ...c, ...(na ? { na } : {}) } : c.ask));
  const common = { name: f.name.trim(), ...(f.description.trim() ? { description: f.description.trim() } : {}), checks, body: f.body };
  if (kind === "audiences") return { ...common, roles: f.roles, plain: Number(f.plain), plainFirst: f.plainFirst };
  return {
    ...common, for: f.for, first: f.first.trim(), fold: f.fold, avoid: f.avoid, check: f.check,
    limits: { ...(f.firstMax === "" ? {} : { first: f.firstMax }), ...(f.bodyMax === "" ? {} : { body: f.bodyMax }) },
  };
}
/** 一个问题还差哪一处，一句话；不差是空的。两种样子只写一边时服务端不收，只写了“用不上”的情况存的时候会丢。 */
export function questionProblem(c: Required<Question>): string {
  const yes = !!c.yes.trim(), no = !!c.no.trim(), na = !!c.na.trim();
  if (!yes && !no && !na) return "";
  if (!c.ask.trim()) return "还没有写上要问什么";
  if (yes !== no) return `还差“${yes ? "没做到是什么样" : "做到了是什么样"}”，两边都写上才能存`;
  return yes ? "" : "只写了什么时候用不上：做到和没做到两种样子都要写，才能存";
}
/** 还不能存的原因，一句话；能存就是空的。`taken`：已经有的英文名，只在新增时查。 */
export function formProblem(kind: AnswerKind, f: AnswerForm, taken: string[] | null): string {
  if (taken && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(f.id)) return "英文名只能用小写字母、数字和连字符";
  if (taken?.includes(f.id)) return `已经有一份叫 ${f.id} 的了`;
  if (!f.name.trim()) return "先写名字";
  const whole = (v: number | "", min: number, max: number) => v !== "" && Number.isInteger(v) && v >= min && v <= max;
  if (kind === "audiences" && !whole(f.plain, 0, 9)) return "“懂多少技术”填 0–9 的整数";
  if (kind === "templates" && !f.first.trim()) return "写一下第一句写什么";
  const at = f.checks.findIndex(questionProblem);
  if (at >= 0) return `第 ${at + 1} 个问题${questionProblem(f.checks[at])}`;
  if (kind === "templates" && [f.firstMax, f.bodyMax].some((v) => v !== "" && !whole(v, 10, 5000))) return "字数填 10–5000 的整数，不限就空着";
  if (!f.body.trim()) return "正文不能空";
  if (taken && f.body.trim() === NEW_BODY[kind]) return "正文还是空样子，先写上该怎么写";
  return f.body.length > 6000 ? "正文最多 6000 字，每次回答都会带上它" : "";
}

/** 服务端给的依据（answer/choose.ts）是写给运行页的短句，设置页上对着人说全一点；没列到的照原样。 */
const WHY: Record<string, string> = {
  "共享画像里的角色": "你的共享画像里写着这种角色",
  "主人默认": "你是这台 omem 的主人",
  "群里说话的人的画像": "看的是最近 14 天在群里说话的人的画像",
};
export const whyText = (why: string, who: "你" | "群里的人") => (why === "默认" ? `认不出${who}是哪一种，用的默认` : WHY[why] ?? why);
