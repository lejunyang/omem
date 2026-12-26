import { extend } from "../kernel/modules/extension-points.ts";
import { checkProbe, getProbe, listProbes, probeProposed, tryProbeOnce } from "../loops/rules/probes/probes.ts";

// 预查库常驻：规则模块关掉时，Agent 自己设的唤醒和按时取的指标照样能用脚本。
extend("wake", "wakeScripts", {
  list: async (app) => (await listProbes(app)).map(({ name, description }) => ({ name, description })),
  version: async (app, name) => (await getProbe(app, name))?.updatedAt ?? null,
  code: async (app, name) => {
    const p = await getProbe(app, name);
    return p && { runtime: p.runtime, code: p.code };
  },
  proposed: probeProposed,
  check: checkProbe,
  tryOnce: tryProbeOnce,
});
