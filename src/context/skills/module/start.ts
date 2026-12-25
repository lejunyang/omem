import { dbAfter } from "../../../kernel/db/turn.ts";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

export const start: Partial<ModuleManifest> = {
  // The agents' own skill folders (agent-skills.ts): a look every minute in the background service, not on a
  // backup-only instance; nothing is taken in while the takeover is off.
  async start({ app, background }) {
    if (!background || (await import("../../../kernel/base/node-mode.ts")).backupOnly(app)) return;
    // With the module on but the skills kind off (`context.disabled`), neither consumer runs (kernel/modules/context-state.ts).
    const { consumerActive } = await import("../../../kernel/modules/context-state.ts");
    let last = 0;
    const tick = () => {
      // Skills that arrived or changed go to the skill organizer once they settle (agentSkills.autoOrganize).
      if (consumerActive("skill-organize")) import("../agent-skills.ts").then((m) => dbAfter(() => m.scheduleSkillOrganize(app))).catch((e) => console.warn("[omem] 安排整理技能分组失败：", e.message));
      const every = app.config.agentSkills.everyMinutes * 60_000;
      if (!consumerActive("skills.agent-skills") || !app.config.agentSkills.takeOver || Date.now() - last < every - 5_000) return;
      last = Date.now();
      import("../agent-skills.ts").then((m) => dbAfter(() => m.tickAgentSkills(app))).catch((e) => console.warn("[omem] 收取 Agent 自带的技能失败：", e.message));
    };
    const first = setTimeout(tick, 15_000);
    const minutely = setInterval(tick, 60_000);
    first.unref();
    minutely.unref();
    return () => {
      clearTimeout(first);
      clearInterval(minutely);
    };
  },
};
