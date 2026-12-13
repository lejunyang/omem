import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import { requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { importLarkDocument } from "../docs/lark-docs.ts";
import { feedbackStats, negativeReactions, positiveReactionCount, runReactions, runReactionsText } from "../cards/lark-feedback.ts";

extend("lark", "runFeedback", {
  channel: "lark",
  ofRun: (app, runId) => runReactions(app, runId),
  textOfRun: (app, runId) => runReactionsText(app, runId),
  stats: (app, days, viewer) => feedbackStats(app, days, viewer),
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
  import: (app, spaceId, url, { userId, ...opts }) =>
    asLarkUser(app, userId, () => importLarkDocument(app, spaceId, url, opts)),
});
