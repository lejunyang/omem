import { dbTurn } from "../../../core/db.ts";
import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { executableName } from "../commands/operation-policy.ts";
import { credentialMethods } from "./credential-registry.ts";
import { timed } from "./credentials.ts";

const queriesSchema = z.array(z.object({
  subcommand: z.string().trim().min(1).max(200),
  label: z.string().trim().max(200).optional(),
  count: z.number().int().nonnegative().optional(),
}).strict()).max(5000);

/** The subcommand groups with queries that plugins list for a command (`queries`), for picking what guests may run. */
export async function commandQueries(name: string) {
  const command = executableName(name);
  const lists = await Promise.all(credentialMethods().flatMap(method => method.provides.commands
    .filter(c => c.queries && executableName(c.name) === command)
    .map(c => dbTurn(async () => timed(method, 15_000, async () => queriesSchema.parse(await c.queries!())).catch(e => {
      throw new HttpError(502, `${method.name}没有给出 ${command} 的查询清单：${e instanceof z.ZodError ? "格式不对" : (e as Error).message}`);
    })))));
  return [...new Map(lists.flat().map(q => [q.subcommand, q])).values()];
}
