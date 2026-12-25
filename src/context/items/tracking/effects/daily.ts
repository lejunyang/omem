import type { App } from "../../../../core/app.ts";
import { one, setKv, withinTx } from "../../../../core/db.ts";
import { talkingHours } from "../../members/ask-people.ts";
import { todayIn } from "../push/posts.ts";

/** 每个工作日白天头一次问到时是真：复盘一天看一遍，提议不在夜里和周末来。 */
export function onceToday(app: App, what: string, at: Date) {
  return withinTx(app.db, () => {
    const key = `effects_day:${what}`, day = todayIn(app, at);
    if (!talkingHours(app, at) || one<{ value: string }>(app.db, "select value from kv where key=?", key)?.value === day) return false;
    setKv(app.db, key, day);
    return true;
  });
}
