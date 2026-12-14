import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import { requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { importLarkDocument } from "../docs/lark-docs.ts";
import { larkActor } from "../lark-cli.ts";
import { messageText } from "../messages/lark-messages.ts";
import { feedbackStats, negativeReactions, positiveReactionCount, runReactions, runReactionsText } from "../cards/lark-feedback.ts";

extend("lark", "runFeedback", {
  channel: "lark",
  ofRun: (app, runId) => runReactions(app, runId),
  textOfRun: (app, runId) => runReactionsText(app, runId),
  stats: (app, days, viewer) => feedbackStats(app, days, viewer),
  unrestrictedStats: (app, days) => feedbackStats(app, days),
  negative(app, userId, since, limit) {
    requireHostAccount(app, userId);
    return negativeReactions(app, since, limit);
  },
  positiveCount(app, userId, since) {
    requireHostAccount(app, userId);
    return positiveReactionCount(app, since);
  },
});

extend("lark", "sourceImporters", {
  match: (url) => /feishu\.cn|larksuite\.com|larkoffice\.com/.test(url),
  import(app, spaceId, url, { userId, ...opts }) {
    const read = () => importLarkDocument(app, spaceId, url, opts);
    // Tool calls may already be acting for a member, with rule checks bound to that login.
    return larkActor.getStore()?.app === app ? read() : asLarkUser(app, userId, read);
  },
});

extend("lark", "chatTexts", { channel: "lark", text: messageText });
