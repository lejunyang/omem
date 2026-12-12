import { z } from "zod";
import { stableJson } from "../../../core/util.ts";
import { contentVersion } from "../../items/choices.ts";

/**
 * A person's own skill offered to the team (skill-share.ts, docs/v2/context/personal-skills.md 第 5 节): the team's
 * version of it as they confirmed it, whose it is (`from`, and its name among their own skills), and where
 * it would go (`to`: a space's id, or SHARE_ALL for the whole library). Its `target` is the main assistant:
 * it is not a change of one profile.
 */
export const shareSchema = z.object({
  from: z.string().min(1), source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  description: z.string().trim().min(1), body: z.string().trim().min(1), references: z.record(z.string().regex(/^references\/.+\.md$/), z.string()).default({}),
  to: z.string().min(1), note: z.string().trim().max(500).default(""),
  sourceVersion: z.string().optional(),
});
export type SkillShare = z.infer<typeof shareSchema>;
// JSONB can reorder the fields. A private edit alone doesn't change the team's decision.
export const offeredVersion = ({ sourceVersion: _, ...offer }: SkillShare) => contentVersion(stableJson(offer));
/** What whoever adopts a shared skill may change first: its name, its text, where it goes. */
export const shareChange = z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/), description: z.string().trim().min(1), body: z.string().trim().min(1), to: z.string().min(1) }).partial();
