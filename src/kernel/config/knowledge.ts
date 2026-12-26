import { materialsConfig } from "./materials.ts";
import { z } from "zod";

// Search API providers receive query text and the passages being indexed or ranked.
export const searchApiFields = {
  // Any http(s) address: a model server on localhost or the LAN is as usual as a hosted one.
  url: z.url({ protocol: /^https?$/ }).optional(),
  keyRef: z.string().min(1).optional(),
  apiKeyEnv: z.string().default("OPENAI_API_KEY"),
  timeoutMs: z.number().int().min(1).max(120_000).default(5000),
};

const scoutLimits = (batch: number) => z.object({
  /** 一次核查运行交多少条线索。 */
  batch: z.number().int().min(1).max(50).default(batch),
  /** 一天最多几次核查运行；0 是停掉。 */
  perDay: z.number().int().min(0).max(500).default(60),
  /** 同时最多几次。 */
  parallel: z.number().int().min(1).max(8).default(3),
}).default(() => ({ batch, perDay: 60, parallel: 3 }));
export const distillLimitsSchema = z.object({
  writing: z.object({
    /** 一天最多几批写作，花谁的额度就算谁的；0 是停掉。 */
    runsPerDay: z.number().int().min(0).max(200).default(8),
    /** 一批最多几条提名（页面、经验、查法、工作文件）。 */
    batch: z.number().int().min(1).max(50).default(10),
    /** 口径类一批最多几条。 */
    dataBatch: z.number().int().min(1).max(100).default(25),
    /** 一批最多写几个页面，多出来的下一批先写。默认和一批几条提名一样多，不会写不下。 */
    pagesPerBatch: z.number().int().min(1).max(50).default(10),
    /** 同时最多几批：一个空间一次一批；花同一个账号的，剩下的页面不够它写一轮了才开下一批。 */
    parallel: z.number().int().min(1).max(8).default(3),
    /** 页面只写有人问过的，推测以后会用到的先等着（wiki/distill/held.ts）。 */
    askedOnly: z.boolean().default(false),
    /** 个人空间也自动写页面；关掉后经验、口径照记，有人开口要写的照写。 */
    personal: z.boolean().default(true),
  }).default(() => ({ runsPerDay: 8, batch: 10, dataBatch: 25, pagesPerBatch: 10, parallel: 3, askedOnly: false, personal: true })),
  /** 按核查角色的运行类型：distill-scout 核查口径线索，file-scout 核查以前写的工作文件。 */
  scouts: z.object({ "distill-scout": scoutLimits(20), "file-scout": scoutLimits(8) })
    .default(() => ({ "distill-scout": { batch: 20, perDay: 60, parallel: 3 }, "file-scout": { batch: 8, perDay: 60, parallel: 3 } })),
  /** 补提名：给以前的事回头提名。 */
  backfill: z.object({
    runsPerDay: z.number().int().min(0).max(100).default(6),
    batch: z.number().int().min(1).max(50).default(15),
  }).default(() => ({ runsPerDay: 6, batch: 15 })),
});
export type DistillLimits = z.infer<typeof distillLimitsSchema>;

const minutes = z.number().int().min(1);
/** 这一档的精读用哪个 AI：AI 组的 id，或指定一个。不填就和原来一样。 */
const readingAi = z.union([z.string().trim().min(1), z.object({ profile: z.string().min(1), model: z.string().min(1).optional(), effort: z.string().min(1).optional() }).strict()]).optional();
const readingTier = (quiet: number, wait: number, limit: number) => z.object({
  quietMinutes: minutes.default(quiet),
  maxWaitMinutes: minutes.default(wait),
  maxRunsPerDay: z.number().int().min(1).default(limit),
  ai: readingAi,
}).prefault({});

export const knowledgeFields = {
  dream: z.object({
    consolidate: z.object({
      min: z.number().int().min(1).default(30),
      perNight: z.number().int().min(0).default(2),
    }).default(() => ({ min: 30, perNight: 2 })),
    /**
     * The nightly firing waits for enough new material (agents/jobs.ts "dream"): fewer than `minMemories`
     * changed memories and `minSaid` things the owner said, and no shortcomings, digest experiences to
     * merge or folders to consolidate, is left for a later night, until `maxWaitDays` since the last one.
     * Running it by hand does not wait.
     */
    gate: z.object({
      minMemories: z.number().int().min(1).max(200).default(10),
      minSaid: z.number().int().min(1).max(200).default(15),
      maxWaitDays: z.number().int().min(1).max(30).default(7),
    }).default(() => ({ minMemories: 10, minSaid: 15, maxWaitDays: 7 })),
  }).default(() => ({ consolidate: { min: 30, perNight: 2 }, gate: { minMemories: 10, minSaid: 15, maxWaitDays: 7 } })),
  /** 追加的材料从最后一次追加算安静时间，从这批第一行算最长等待时间。 */
  ingest: z.object({
    precheckAudit: z.number().min(0).max(1).default(0.05),
    chatLines: z.number().int().min(1).max(500).default(300),
    chatChars: z.number().int().min(1).default(30_000),
    chatWaitMinutes: z.number().int().min(1).max(240).optional(),
    quietMinutes: minutes.optional(),
    maxWaitMinutes: minutes.default(180),
    tiers: z.object({
      demoteAfterEmpty: z.number().int().min(0).default(3),
      storeAfterEmpty: z.number().int().min(0).default(10),
      follow: readingTier(10, 30, 12),
      normal: z.object({
        quietMinutes: minutes.optional(),
        maxWaitMinutes: minutes.optional(),
        maxRunsPerDay: z.number().int().min(1).default(6),
        ai: readingAi,
      }).prefault({}),
      digest: readingTier(240, 720, 2),
    }).prefault({}),
  }).prefault({}).transform(s => ({
    ...s,
    quietMinutes: s.quietMinutes ?? s.chatWaitMinutes ?? 30,
    tiers: {
      ...s.tiers,
      normal: {
        ...s.tiers.normal,
        quietMinutes: s.tiers.normal.quietMinutes ?? s.quietMinutes ?? s.chatWaitMinutes ?? 30,
        maxWaitMinutes: s.tiers.normal.maxWaitMinutes ?? s.maxWaitMinutes,
      },
    },
    // 事项跟进仍用旧键计算等整理结果的时限。
    chatWaitMinutes: s.chatWaitMinutes ?? 15,
  })),
  /**
   * Material leaving the owner's personal space (src/context/sources/intake/homing.ts): `autoMove` lets the archivist
   * move what it judged to belong to a business space (off: its judgement waits for the owner);
   * `nightly` caps how many sources the nightly check hands it again.
   */
  archive: z.object({
    autoMove: z.boolean().default(true),
    nightly: z.number().int().min(0).max(500).default(60),
    /** Members' Feishu documents are filed into the team spaces they may capture into (sources/member-homing.ts); each member can turn their own off. */
    members: z.boolean().default(true),
    memberReaders: z.number().int().min(1).max(50).default(1).describe("成员的文档，这里至少几个人在飞书上打得开，才自动归到团队空间"),
  }).default({ autoMove: true, nightly: 60, members: true, memberReaders: 1 }),
  /** Plugins that look at material on its way in, and passwords and keys (src/kernel/identity/capture/screen.ts). */
  materials: materialsConfig,
  /** Memory quality: write-time checks, cross-model review, side-by-side comparison. */
  wiki: z.object({
    /**
     * 自动写 Wiki。关掉后，宿主自己起的写作都先停（wiki/auto-writing.ts 列了是哪几处），提名照常攒着；
     * 有人开口要写的照写。
     */
    autoWrite: z.boolean().default(true),
    /**
     * 提名、核查和写作各自的批次上限（wiki/distill.ts）。默认值就是原来写死的数；
     * 本人在 设置 → 检索与记忆 → “提名、核查与写作的批次” 里改。
     */
    distill: distillLimitsSchema.default(() => distillLimitsSchema.parse({})),
    coverage: z.object({ nightly: z.number().int().min(0).default(3), perSpace: z.number().int().min(0).default(2) }).default(() => ({ nightly: 3, perSpace: 2 })),
    corrections: z.object({ sweep: z.number().int().min(0).default(15) }).default(() => ({ sweep: 15 })),
    questions: z.object({ nightly: z.number().int().min(0).default(20), expireDays: z.number().int().min(1).default(45) }).default(() => ({ nightly: 20, expireDays: 45 })),
  }).default(() => ({ autoWrite: true, distill: distillLimitsSchema.parse({}), questions: { nightly: 20, expireDays: 45 }, coverage: { nightly: 3, perSpace: 2 }, corrections: { sweep: 15 } })),
  /** A reply that says nothing (only an intent, an acknowledgement, a way out) goes back to the agent once before it is posted (agents/reply-check.ts). */
  replies: z.object({
    check: z.boolean().default(true),
    /** Reading what was said after a reply to tell whether it helped (agents/reply-outcomes.ts). */
    outcome: z.object({
      enabled: z.boolean().default(true),
      afterHours: z.number().min(1).max(72).default(6),
      threshold: z.number().min(0).max(1).default(0.6),
      /**
       * The sweep (agents/outcome-review.ts, docs/v2/loops/reply-sweep.md): every answer a day old, up to `days`
       * days back, is read again by the role outcome-reviewer with its conversation, `batch` answers to a
       * run, at most `max` answers a day (a job further back may allow more). Stretches start only from
       * `fromHour` to `toHour` in the owner's time zone (the small hours by default, when nobody waits for
       * the judge's quota; may run over midnight; the same hour twice, or 0 to 24, is the whole day).
       */
      review: z.object({
        enabled: z.boolean().default(true),
        max: z.number().int().min(1).max(5000).default(200),
        batch: z.number().int().min(1).max(40).default(15),
        days: z.number().int().min(2).max(14).default(3),
        fromHour: z.number().int().min(0).max(23).default(0),
        toHour: z.number().int().min(0).max(24).default(7),
      }).default(() => ({ enabled: true, max: 200, batch: 15, days: 3, fromHour: 0, toHour: 7 })),
    }).default(() => ({ enabled: true, afterHours: 6, threshold: 0.6, review: { enabled: true, max: 200, batch: 15, days: 3, fromHour: 0, toHour: 7 } })),
  }).default(() => ({ check: true, outcome: { enabled: true, afterHours: 6, threshold: 0.6, review: { enabled: true, max: 200, batch: 15, days: 3, fromHour: 0, toHour: 7 } } })),
  /**
   * Citation anchors (sources/cite-anchors.ts, docs/v2/context/cite-anchors.md). `codeSnapshot`: how records
   * (design versions, review findings, chat findings) keep the code they cite. "text" stores the
   * passage (first 8 KB); "git" stores the commit it was read from (`git:<commit>:<path>`) and pins it
   * with `refs/omem/cited/<commit>`, falling back to text when the file at that commit is not exactly
   * the text cited (a delegation's worktree, uncommitted changes). Other sources always keep text.
   */
  citations: z.object({
    codeSnapshot: z.enum(["text", "git"]).default("text"),
  }).default(() => ({ codeSnapshot: "text" as const })),
  notes: z.object({
    /** The hourly firing waits for `minBatch` notes in a space, or `maxWaitHours` since its last review (or its oldest waiting note). */
    review: z.object({
      enabled: z.boolean().default(true),
      batch: z.number().int().min(1).max(100).default(20),
      minBatch: z.number().int().min(1).max(100).default(10),
      maxWaitHours: z.number().min(1).max(168).default(24),
    }).default(() => ({ enabled: true, batch: 20, minBatch: 10, maxWaitHours: 24 })),
  }).default(() => ({ review: { enabled: true, batch: 20, minBatch: 10, maxWaitHours: 24 } })),
  memory: z
    .object({
      /**
       * Hard limit: longer than this is a document or summary, not a memory, and is rejected
       * with advice to split it or write a page. Between longChars and maxChars it is stored
       * and the reviewer checks whether it should be split.
       */
      maxChars: z.number().int().min(100).default(400),
      longChars: z.number().int().min(60).default(180),
      /**
       * The cosine a preference or an experience must reach against a task to be told to its run
       * (runner.ts taskLessons); below it none are told, however few that leaves. Lower than passive
       * recall's gate: these are how the owner wants things done.
       */
      lessonFloor: z.number().min(0).max(1).default(0.55),
      /** Bigram overlap above which a new memory counts as a duplicate of an existing one. */
      duplicateThreshold: z.number().min(0.3).max(1).default(0.72),
      review: z
        .object({
          /** Review new agent memories in batches (keep / rewrite / retract against the source). */
          enabled: z.boolean().default(true),
          /** Backend for the reviewer; best a different model from the writer. Empty = agents.roles["memory-reviewer"] or the default. */
          profile: z.string().optional(),
          model: z.string().optional(),
          effort: z.string().optional(),
          /** Memories per review run. */
          batch: z.number().int().min(1).max(100).default(30),
          /** The hourly firing waits for this many in a space, or `maxWaitHours` since its last review (or its oldest waiting one). */
          minBatch: z.number().int().min(1).max(100).default(10),
          maxWaitHours: z.number().min(1).max(168).default(24),
          /**
           * Memories sent back to review because a passage they cite in code or a document changed
           * (or its source went; sources/cite-anchors.ts citedForReview): at most this many in 24 hours,
           * reviewed with the new ones. 0 turns it off.
           */
          citedPerDay: z.number().int().min(0).max(500).default(20),
        })
        .default({ enabled: true, batch: 30, minBatch: 10, maxWaitHours: 24, citedPerDay: 20 }),
      /**
       * Shadow runs: each ingest also runs with these backends/models; their writes are
       * recorded, not applied, and graded by the same checks and reviewer for comparison.
       */
      compare: z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() })).default([]),
      /**
       * Passive recall: memories whose cosine to the owner's new chat message reaches the
       * threshold are added to that turn (needs embeddings). Calibrated in docs/v2/evaluation.md
       * and docs/v2/context/recall.md. `rerank`: the reranker decides which of the closest are
       * brought along, when it is on (slower, and fewer of the ones a turn goes on to use).
       */
      passive: z
        .object({
          enabled: z.boolean().default(true),
          threshold: z.number().min(0).max(1).default(0.6),
          limit: z.number().int().min(1).max(20).default(5),
          rerank: z.boolean().default(false),
        })
        .default({ enabled: true, threshold: 0.6, limit: 5, rerank: false }),
    })
    .default({ maxChars: 400, longChars: 180, lessonFloor: 0.55, duplicateThreshold: 0.72, review: { enabled: true, batch: 30, minBatch: 10, maxWaitHours: 24, citedPerDay: 20 }, compare: [], passive: { enabled: true, threshold: 0.6, limit: 5, rerank: false } }),
  embeddings: z
    .object({
      provider: z.string().regex(/^(none|local|openai|api|plugin:[a-z0-9-]+:[a-z0-9-]+)$/).transform(p => p === "openai" ? "api" : p).default("none"),
      /** local: model id or directory for transformers.js. openai: model name. */
      model: z.string().default("Xenova/bge-small-zh-v1.5"),
      /** bge-zh (query prefix + CLS), bge-m3 / bge (CLS), other (mean pooling). Inferred from the model name when absent. */
      family: z.enum(["bge-zh", "bge-m3", "bge", "other"]).optional(),
      ...searchApiFields,
      dimensions: z.number().int().positive().max(65536).optional(),
      batch: z.number().int().min(1).max(256).default(32),
      /** local: keep onnxruntime's CPU memory arena (faster; holds the peak of the largest batch). false gives it back after each batch. */
      memArena: z.boolean().optional(),
    })
    .default({ provider: "none", model: "Xenova/bge-small-zh-v1.5", batch: 32, timeoutMs: 5000, apiKeyEnv: "OPENAI_API_KEY" }),
  search: z.object({
    retrievers: z.array(z.object({
      provider: z.string().min(1),
      spaces: z.array(z.string().min(1)).optional(),
      kinds: z.array(z.enum(["chunk", "page", "memory"])).optional(),
      timeoutMs: z.number().int().min(1).max(15000).default(400),
      limit: z.number().int().min(1).max(100).default(20),
    })).max(32).refine(rows => new Set(rows.map(row => row.provider)).size === rows.length, "召回提供者重复").default([]),
    /** Materials that answers to questions put like this one cited or opened (search/uses/uses.ts) come in as a route of their own. */
    uses: z.boolean().default(true),
    /**
     * The list a chat turn or a task opens with (search/opening/opening.ts): up to `first` materials and pages, a line each,
     * for a new agent session, and up to `later` new ones on every message after that. 0 leaves it out.
     */
    opening: z.object({
      enabled: z.boolean().default(true),
      first: z.number().int().min(0).max(20).default(8),
      later: z.number().int().min(0).max(20).default(3),
    }).default({ enabled: true, first: 8, later: 3 }),
  }).default({ retrievers: [], uses: true, opening: { enabled: true, first: 8, later: 3 } }),
  /**
   * Reranking (search/rerank.ts): a cross-encoder reads the question with each of the first `top`
   * fused hits and reorders them; with `memory.passive.rerank` passive recall keeps only memories it scores at least
   * the threshold for the scoring provider. Local scores (transformers.js, ONNX) calibrated in docs/v2/evaluation.md.
   */
  rerank: z
    .object({
      enabled: z.boolean().default(false),
      provider: z.string().regex(/^(local|api|plugin:[a-z0-9-]+:[a-z0-9-]+)$/).default("local"),
      /** The external service receives the query and the top documents. */
      api: z.object({ ...searchApiFields, model: z.string().min(1) }).optional(),
      /** Model id or local directory (osdk `rerank-m3`). */
      model: z.string().default("onnx-community/bge-reranker-v2-m3-ONNX"),
      top: z.number().int().min(5).max(100).default(20),
      /** Tokens of question + passage the model reads; longer passages are cut. */
      maxTokens: z.number().int().min(128).max(1024).default(512),
      /** ONNX Runtime threads per process; 0 splits available cores across the pool, at most 16 per process. */
      threads: z.number().int().min(0).max(256).default(0),
      /** Local model: how many processes, each with its own copy (about 1.8 GB), score questions side by side. */
      processes: z.number().int().min(1).max(8).default(2),
      /** Local model: loaded when the service starts and kept in memory; off, a process gives it back after five idle minutes and the next question loads it again (about 3 s). */
      keepLoaded: z.boolean().default(true),
      /** Past this the hits keep the fused order (the work stops at the next batch). */
      timeoutMs: z.number().int().min(500).max(120_000).default(10_000),
      passiveThreshold: z.number().min(0).max(1).default(0.5),
      pluginPassiveThreshold: z.number().finite().optional(),
    })
    .default({ enabled: false, provider: "local", model: "onnx-community/bge-reranker-v2-m3-ONNX", top: 20, maxTokens: 512, threads: 0, processes: 2, keepLoaded: true, timeoutMs: 10_000, passiveThreshold: 0.5 }),
  documents: z
    .object({
      parserOrder: z.array(z.string()).optional(),
      /** Command that prints Markdown for PDF/DOCX on stdout. {file} is replaced. */
      converter: z.string().optional(),
      /** Which built-in converters to try, in order. */
      engines: z.array(z.enum(["docling", "pdftotext", "pandoc"])).default(["docling", "pdftotext", "pandoc"]),
      /** Docling layout/table models (a directory prepared by `omem setup`); without it Docling reads DOCX only. */
      doclingArtifacts: z.string().optional(),
    })
    .default({ engines: ["docling", "pdftotext", "pandoc"] }),
  /**
   * The nightly audit (quality/audit.ts): pages the agents wrote on their own (while taking material
   * in, fixing pages after a source changed, distilling…) are sampled and read by the checker role.
   * `max` pages a night, at most `perPipeline` from one kind of run, among those written in the last
   * `lookbackDays`, and `random` pages drawn from all of them. A kind of run whose share of pages without anything wrong over `days` days
   * (with at least `minSamples` judged) falls below `threshold` has every page audited, up to
   * `strictMax` a night, until the share is back. `fix`: which pages go back to a writer, who changes
   * only the places found — those with something wrong (`wrong`), also those with small problems only (`all`), or none (`off`).
   */
  quality: z
    .object({
      audit: z
        .object({
          enabled: z.boolean().default(true),
          max: z.number().int().min(1).max(100).default(8),
          levels: z.number().int().min(0).max(100).default(6),
          perPipeline: z.number().int().min(1).max(50).default(3),
          /** 另外从助手写过的所有页面里随机抽几页，看总体写错多少；0 不抽。 */
          random: z.number().int().min(0).max(50).default(2),
          strictMax: z.number().int().min(1).max(100).default(12),
          lookbackDays: z.number().int().min(1).max(30).default(3),
          days: z.number().int().min(1).max(90).default(14),
          minSamples: z.number().int().min(1).max(100).default(6),
          threshold: z.number().min(0).max(1).default(0.8),
          fix: z.enum(["off", "wrong", "all"]).default("wrong"),
        })
        .default(() => ({ enabled: true, max: 8, levels: 6, perPipeline: 3, random: 2, strictMax: 12, lookbackDays: 3, days: 14, minSamples: 6, threshold: 0.8, fix: "wrong" as const })),
    })
    .default(() => ({ audit: { enabled: true, max: 8, levels: 6, perPipeline: 3, random: 2, strictMax: 12, lookbackDays: 3, days: 14, minSamples: 6, threshold: 0.8, fix: "wrong" as const } })),
};
