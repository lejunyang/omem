import { z } from "zod";

export const refs = z.array(z.string()).optional().describe("来源引用，如 src:<材料id>#L10-L20、mem:<记忆id>、msg:<消息id>");
