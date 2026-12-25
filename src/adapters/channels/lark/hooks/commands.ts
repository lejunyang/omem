import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/agent/commands/channel-points.ts";
import { requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { larkCliInstallation } from "../lark-cli-path.ts";
import { ownerLoginGone } from "../lark-cli.ts";

extend("lark", "commandMounts", {
  command: "lark-cli",
  installation: () => larkCliInstallation(),
});

extend("lark", "loginTroubles", {
  command: "lark-cli",
  async loginGone(app, userId) {
    await requireHostAccount(app, userId);
    return ownerLoginGone();
  },
});
