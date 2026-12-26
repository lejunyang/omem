import { carried, unvectored, type RecallCase } from "../memory/recall.ts";
import { embedMemories } from "../memory/known.ts";
import type { World } from "../inside.ts";

/** Which memories would come with each thing said, on the library's own clock. No agent is asked. */
export async function memoryRecall({ app }: World, { cases }: { cases: RecallCase[] }) {
  await embedMemories(app);
  const list = [];
  for (const c of cases) list.push(await carried(app, c));
  return { cases: list, unvectored: await unvectored(app) };
}
