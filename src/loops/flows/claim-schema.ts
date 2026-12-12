import { z } from "zod";

const text = (max: number) => z.string().trim().min(1).max(max);
/** The one unfinished item these commits certainly belong to. Anything less certain is `stay_quiet`. */
export const claimSchema = z.object({
  item: text(200).describe("事项 id：本人的、没结束的"),
  reason: text(1000).describe("一句话：改了什么、对上这件事的哪一点（会原样记在事项时间线上）"),
}).strict();
