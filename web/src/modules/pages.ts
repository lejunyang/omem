import { capAnywhere, featureOn, hasPerm, kindOn, moduleOn } from "../lib/caps.js";

export const codeTabs = [
  { id: "work", to: "/code", label: "交办", cap: "code.work.view", active: () => moduleOn("coding") },
  { id: "designs", to: "/code/designs", label: "方案", cap: "designs.view", active: () => moduleOn("designs") },
  { id: "reqs", to: "/code/reqs", label: "需求", cap: "requirements.view", active: () => kindOn("requirements") },
];
export const visibleCodeTabs = () => codeTabs.filter(entry => entry.active() && capAnywhere(entry.cap, { own: true }));

export function pageOn(path: string, tab?: unknown) {
  const [, section, child, detail] = path.split("/");
  switch (section) {
    case "": case "work": return featureOn("lines");
    case "graph": case "wiki": return featureOn("wiki", "pages");
    case "items": return featureOn("items") && (detail !== "flow" || featureOn("flows"));
    case "flows": case "board": return featureOn("flows");
    case "topics": return featureOn("topics");
    case "memory": return featureOn("memory");
    case "learn": return moduleOn(section);
    case "listen": return moduleOn("intake");
    case "lark": return moduleOn("intake") && moduleOn("lark") && kindOn("chats");
    case "sources": return child !== "kb" || moduleOn("lark");
    case "rules": return child === "archive" || moduleOn("rules");
    case "insights": return moduleOn("insights") || (featureOn("metrics") && capAnywhere("metrics.view"));
    case "agents":
      if (tab === "review") return moduleOn("coding");
      if (tab === "skills" || !hasPerm("agents.manage")) return featureOn("skills");
      return tab === "mcp" || kindOn(tab === "answers" ? "answers" : "agents");
    case "code": return visibleCodeTabs().some(entry => entry.id === (child === "designs" || child === "reqs" ? child : "work"));
    default: return true;
  }
}
