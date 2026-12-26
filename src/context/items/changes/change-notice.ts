import type { App } from "../../../core/app.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { HttpError } from "../../../core/util.ts";

/**
 * An actual state change can cite a message the owner was already reminded about. It goes with the
 * day's news unless the caller says it is only for the notice list (`silent`) or something to act on (`need: "act"`).
 */
export async function notifyChange(app: App, input: Parameters<typeof notify>[1]) {
  const urgency = input.urgency === "silent" ? "silent" as const : input.need === "act" || input.need === "decide" ? "normal" as const : "later" as const;
  const notice = { ...input, urgency, plain: input.need !== "act" && input.need !== "decide", graceDone: true };
  try { return await notify(app, notice); }
  catch (e) {
    if (!(e instanceof HttpError) || e.status !== 409) throw e;
    // The references have passed validation. Keep the links in the body of a plain notification.
    return notify(app, { ...notice, entityId: undefined, sourceRefs: [] });
  }
}
