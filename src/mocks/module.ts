// The mock module: mock sets for the browser extension and which site belongs to which space.
import type { ModuleManifest } from "../kernel/modules/manifest.ts";

export const mocksModule: ModuleManifest = {
  id: "mocks",
  label: "浏览器 Mock",
  description: "Mock 集、改动提议和站点归属",
  toolGroups: [
    { id: "mock", capability: "sources.view", label: "浏览器 Mock 集与站点归属", doc: "mock", tools: ["list_mock_sets", "read_mock_set", "propose_mock_change", "link_site"] },
  ],
};
