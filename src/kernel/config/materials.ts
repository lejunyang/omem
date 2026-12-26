import { z } from "zod";

/** Processing material on its way in (docs/v2/context/capture-privacy.md 第 5 节): which plugins look at it, and passwords and keys. */
export const MATERIAL_KINDS = { chat: "聊天", doc: "文档和上传的文件", web: "网页和剪藏", event: "日程", meeting: "妙记和会议记录", note: "贴进来的文字" } as const;
export const MATERIAL_MOMENTS = { collect: "收进来之前", share: "移到团队空间之前" } as const;
export const MATERIAL_POWERS = { skip: "不采集", store: "只保存，不整理", scope: "改给谁看", redact: "打码", text: "改写正文", tags: "贴标签" } as const;
const keys = <T extends object>(o: T) => Object.keys(o) as [keyof T & string, ...(keyof T & string)[]];
/** What a filter declares: in the manifest, in its code, and kept with whoever turned it on, for when it cannot be loaded. */
export const materialDeclaration = z.object({
  kinds: z.array(z.enum(keys(MATERIAL_KINDS))).min(1),
  moments: z.array(z.enum(keys(MATERIAL_MOMENTS))).min(1),
  can: z.array(z.enum(keys(MATERIAL_POWERS))).min(1),
}).strict();
export type MaterialDeclaration = z.infer<typeof materialDeclaration>;
/** For whoever decides on it. */
export const materialWords = (d: MaterialDeclaration) => ({ kinds: d.kinds.map((k): string => MATERIAL_KINDS[k]), moments: d.moments.map((m): string => MATERIAL_MOMENTS[m]), can: d.can.map((c): string => MATERIAL_POWERS[c]) });

const word = z.string().trim().min(1).max(200);
const decided = {
  /** all: everything here, members' own included; spaces: what goes into these. */
  on: z.enum(["off", "all", "spaces"]),
  spaces: z.array(z.string()),
  /** Members cannot turn it off for what is theirs, nor loosen what it says. */
  force: z.boolean(),
  onError: z.enum(["hold", "pass"]),
  /** Cover before storing: the copy in someone's own space has no original either. */
  before: z.boolean(),
};
/** What the owner changes of it: only what is named (a default would put the rest back). */
export const materialFilterPatch = z.object(decided).partial();
export const materialFilterSetting = materialDeclaration.extend({
  label: z.string().max(128),
  ...decided, on: decided.on.default("off"), spaces: decided.spaces.default([]), force: decided.force.default(false), onError: decided.onError.optional(), before: decided.before.optional(),
});
export type MaterialFilterSetting = z.infer<typeof materialFilterSetting>;

/** What is done with passwords and keys, ID and bank card numbers, besides the label. */
export const secretRule = z.object({
  spaces: z.array(z.string()).default([]), from: z.array(word).default([]), kinds: z.array(z.enum(keys(MATERIAL_KINDS))).default([]),
  do: z.enum(["none", "ask", "mask"]),
  before: z.boolean().default(false),
});
export type SecretRule = z.infer<typeof secretRule>;

/**
 * Which model judges what people wrote as one sentence in their capture rules (kernel/identity/capture/judge-model.ts):
 * the decision models as everywhere, one named here, or only the one on this machine. Everyone chooses within it.
 */
export const judgeSetting = z.object({ use: z.enum(["follow", "one", "local"]).default("follow"), provider: z.string().default(""), model: z.string().default("") })
  .refine((j) => j.use !== "one" || j.provider, "选一个模型");
export type JudgeSetting = z.infer<typeof judgeSetting>;
export const FOLLOW: JudgeSetting = { use: "follow", provider: "", model: "" };

export const materialsConfig = z.object({
  filters: z.record(z.string(), materialFilterSetting).default({}),
  /** In which order they look; those not named come after, by name. */
  order: z.array(z.string()).default([]),
  secrets: z.object({
    /** The first that fits decides; none: only the label. */
    rules: z.array(secretRule).max(100).default([]),
    /** Never looked at: text naming one of these domains, a paragraph with one of these words, these documents and chats. */
    except: z.object({ domains: z.array(word).default([]), words: z.array(word).default(["测试账号"]), sources: z.array(z.string().trim().min(1).max(1000)).default([]) })
      .default(() => ({ domains: [], words: ["测试账号"], sources: [] })),
  }).default(() => ({ rules: [], except: { domains: [], words: ["测试账号"], sources: [] } })),
  judge: judgeSetting.default(() => FOLLOW),
  /** How long the text a material had before it was changed is kept (src/context/sources/versions.ts), and the search records put aside: 0 not at all, null for good. */
  versions: z.object({ days: z.number().int().min(0).max(36500).nullable().default(365) }).default(() => ({ days: 365 })),
}).default(() => ({ filters: {}, order: [], judge: FOLLOW, versions: { days: 365 }, secrets: { rules: [], except: { domains: [], words: ["测试账号"], sources: [] } } }));
