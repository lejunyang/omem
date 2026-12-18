// Scene-pack declarations are advisory. Only the host supplies a read-only preset lookup.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { contextDeclarations } from "../context-registry.ts";
import { contextState } from "../context-state.ts";
import { modules } from "../host.ts";
import { moduleEnabled } from "../switch.ts";

import { PRESET_FILE, sceneIdSchema, type scenarioMetadataSchema } from "./manifest.ts";

const PRESET_MAX_BYTES = 512;
export type PresetLookup = (id: string) => boolean;
type Metadata = z.infer<typeof scenarioMetadataSchema>;
const presetRef = z.strictObject({ schemaVersion: z.literal(1), presetId: sceneIdSchema });

function knownIds() {
  return {
    modules: new Set(modules().map(m => m.id)),
    context: new Set<string>(contextDeclarations().map(c => c.declaration.id)),
  };
}

/** Built only from identifiers selected by the owner, never from an installation's configuration. */
export function sceneFiles(input: { presetId?: string; requireModules: string[]; requireContext: string[] }, presetExists?: PresetLookup) {
  const { presetId, requireModules, requireContext } = input;
  if (!presetId && !requireModules.length && !requireContext.length) return null;
  const known = knownIds();
  if (requireModules.some(id => !known.modules.has(id))) throw new HttpError(400, "所需模块包含未知 ID");
  if (requireContext.some(id => !known.context.has(id))) throw new HttpError(400, "所需知识种类包含未知 ID");
  if (presetId && !presetExists?.(presetId)) throw new HttpError(400, "只能引用当前版本的内置预设");
  const requires: Metadata["requires"] = {};
  if (requireModules.length) requires.modules = requireModules;
  if (requireContext.length) requires.context = requireContext;
  const metadata: Metadata = {
    ...(presetId ? { preset: PRESET_FILE } : {}),
    ...(requireModules.length || requireContext.length ? { requires } : {}),
  };
  return { metadata, file: presetId ? Buffer.from(JSON.stringify(presetRef.parse({ schemaVersion: 1, presetId })) + "\n") : undefined };
}

function readPresetRef(dir: string) {
  const path = join(dir, PRESET_FILE);
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > PRESET_MAX_BYTES) throw new Error();
    return presetRef.parse(JSON.parse(readFileSync(path, "utf8"))).presetId;
  } catch {
    // Neither JSON parse errors nor arbitrary incoming keys/values belong in an install response.
    throw new HttpError(400, "场景包的 preset.json 缺失或不合法，必须是短小的普通文件，只能写预设版本和预设 ID");
  }
}

/** A snapshot of what the installed content can use, without enabling anything or applying a preset. */
export function inspectScenario(dir: string, metadata: Metadata | undefined, presetExists?: PresetLookup) {
  if (!metadata) return {};
  const warnings: string[] = [];
  const read = metadata.preset ? readPresetRef(dir) : undefined;
  const presetId = read && presetExists?.(read) ? read : undefined;
  if (read && !presetId) warnings.push("当前版本没有该场景包引用的内置预设");
  const known = knownIds();
  const off = new Set<string>(contextState().off.map(c => c.id));
  for (const [label, ids, catalog, enabled] of [
    ["模块", metadata.requires?.modules, known.modules, moduleEnabled],
    ["知识种类", metadata.requires?.context, known.context, (id: string) => !off.has(id)],
  ] as const) {
    const missing = (ids ?? []).filter(id => catalog.has(id) && !enabled(id));
    const unknown = (ids ?? []).filter(id => !catalog.has(id)).length;
    if (missing.length) warnings.push(`场景包所需${label}未开启：${missing.join("、")}`);
    if (unknown) warnings.push(`当前版本缺少场景包声明的 ${unknown} 个${label}`);
  }
  return { ...(presetId ? { presetId } : {}), ...(warnings.length ? { warnings } : {}) };
}
