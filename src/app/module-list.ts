// Every built-in module of this repository (docs/v2/restructure.md §4). The kernel's module host reads
// this one list, so no entry point can forget a module. Keep what a manifest imports thin: argument
// schemas, constants and types; implementations are imported inside the handlers.
import type { ModuleManifest } from "../kernel/modules/manifest.ts";
import { cardActionsModule } from "../kernel/asks/actions/module.ts";
import { situationsModule } from "../loops/situations/module.ts";
import { announceModules } from "../kernel/modules/sync.ts";
import { skillsModule } from "../context/skills/module.ts";
import { memoryModule } from "../context/memory/module.ts";
import { topicsModule } from "../context/topics/module.ts";
import { workModule } from "../context/work/module.ts";
import { wikiModule } from "../context/wiki/module.ts";
import { metricsModule } from "../context/metrics/module.ts";
import { itemsModule } from "../context/items/module.ts";
import { linesModule } from "../context/items/lines/module.ts";
import { trackingModule } from "../context/items/tracking/module.ts";
import { mentionsModule } from "../loops/mentions/module.ts";
import { learnModule } from "../loops/learn/module.ts";
import { insightsModule } from "../loops/insights/module.ts";
import { improveModule } from "../loops/improve/module.ts";
import { intakeModule } from "../loops/intake/module.ts";
import { profilesModule } from "../context/profiles/module.ts";
import { mocksModule } from "../loops/mocks/module.ts";
import { studiesModule } from "../loops/studies/module.ts";
import { designsModule } from "../loops/designs/module.ts";
import { uidesignModule } from "../loops/uidesign/module.ts";
import { larkModule } from "../adapters/channels/lark/module.ts";
import { emulatorModule } from "../adapters/remote/emulator/module.ts";
import { queriesModule } from "../adapters/remote/queries/module.ts";
import { telegramModule } from "../adapters/channels/telegram/module.ts";
import { rulesModule } from "../loops/rules/module.ts";
import { onebotModule } from "../adapters/channels/onebot/module.ts";

import { flowsModule } from "../loops/flows/module.ts";

import { codingModule } from "../loops/coding/module.ts";

import { superviseModule } from "../loops/supervise/module.ts";

export const moduleList: readonly ModuleManifest[] = [cardActionsModule, skillsModule, memoryModule, wikiModule, workModule, learnModule, insightsModule, improveModule, profilesModule, studiesModule, designsModule, mocksModule, uidesignModule, emulatorModule, queriesModule, larkModule, telegramModule, onebotModule, metricsModule, itemsModule, linesModule, trackingModule, flowsModule, rulesModule, mentionsModule, situationsModule, codingModule, intakeModule, superviseModule, topicsModule];

// Whichever loads first, this list or the host: the host takes the list from here once both are loaded.
announceModules(moduleList);
