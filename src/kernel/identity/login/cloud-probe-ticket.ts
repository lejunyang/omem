import { randomBytes } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { run, withinTx } from "../../../core/db.ts";
import { sha256 } from "../../../core/util.ts";

/** The local CLI can write the library. Only the probe route redeems its single-use ticket. */
export async function issueProbeTicket(app: App) {
  const token = "om_probe." + randomBytes(24).toString("base64url");
  const now = Date.now();
  return withinTx(app.db, async () => {
    // The cast sits in a case: kv holds other values (dates, JSON), and a database may test the conditions in any order.
    await run(app.db, "delete from kv where key glob 'cli-probe:*' and case when key glob 'cli-probe:*' then cast(value as integer) end <= ?", now);
    await run(app.db, "insert into kv(key,value) values(?,?)", "cli-probe:" + sha256(token), String(now + 60_000));
    return token;
  });
}

export async function consumeProbeTicket(app: App, token: string) {
  const key = "cli-probe:" + sha256(token);
  return (await run(app.db, "delete from kv where key=? and case when key=? then cast(value as integer) end > ?", key, key, Date.now())).changes === 1;
}
