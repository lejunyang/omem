import { extend } from "../kernel/modules/extension-points.ts";
import { checkProbe, getProbe, listProbes, probeProposed, tryProbeOnce } from "../loops/rules/probes/probes.ts";

// 预查库常驻：规则模块关掉时，Agent 自己设的唤醒照样能用脚本。
extend("wake", "wakeScripts", {
  list: (app) => listProbes(app).map(({ name, description }) => ({ name, description })),
  version: (app, name) => getProbe(app, name)?.updatedAt ?? null,
  proposed: probeProposed,
  check: checkProbe,
  tryOnce: tryProbeOnce,
});
