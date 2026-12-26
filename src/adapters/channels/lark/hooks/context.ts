import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import { requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { readAs } from "../docs/import.ts";
import { importLarkDocument } from "../docs/lark-docs.ts";
import { isLarkDocUrl } from "../docs/content.ts";
import { larkActor } from "../lark-cli.ts";
import { messageText } from "../messages/lark-messages.ts";
import { feedbackStats, negativeReactions, positiveReactionCount, runReactions, runReactionsText } from "../cards/lark-feedback.ts";

extend("lark", "runFeedback", {
  channel: "lark",
  ofRun: (app, runId) => runReactions(app, runId),
  textOfRun: (app, runId) => runReactionsText(app, runId),
  stats: (app, days, viewer) => feedbackStats(app, days, viewer),
  unrestrictedStats: (app, days) => feedbackStats(app, days),
  async negative(app, userId, since, limit) {
    await requireHostAccount(app, userId);
    return negativeReactions(app, since, limit);
  },
  async positiveCount(app, userId, since) {
    await requireHostAccount(app, userId);
    return positiveReactionCount(app, since);
  },
});

extend("lark", "sourceImporters", {
  match: isLarkDocUrl,
  import(app, spaceId, url, { userId, ...opts }) {
    const read = () => importLarkDocument(app, spaceId, url, opts);
    // Tool calls may already be acting for a member, with rule checks bound to that login.
    return larkActor.getStore()?.app === app ? read() : readAs(app, userId, read);
  },
});

extend("lark", "chatTexts", { channel: "lark", text: messageText });
