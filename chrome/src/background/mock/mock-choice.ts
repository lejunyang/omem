import { mockContentSchema } from "../../shared/mock/mock-set.ts";
import type { MockTabState } from "../../shared/mock/mock-session.ts";
import { emptyChoices } from "../../shared/mock/mock-session.ts";
import type { MockMutation } from "../../shared/mock/mock-messages.ts";
import type { MockSet } from "../../shared/mock/mock-sync-types.ts";

/** 选择只引用集内已有的标识符；切场景把维度和开关整组换掉，流程与临时覆盖仍属于此标签页。 */
export function changeMockChoice(state: MockTabState, mutation: MockMutation, sets: MockSet[]) {
  if (mutation.kind === "enabled") { state.enabled = mutation.value; return; }
  if (mutation.kind === "inherit") { state.inherit = mutation.value; return; }
  if (mutation.kind === "sets") {
    if (mutation.ids.some(id => !sets.some(set => set.id === id))) throw new Error("选中的集不适用于此页");
    state.setIds = [...new Set(mutation.ids)];
    return;
  }
  if (!("setId" in mutation)) throw new Error("未知的 Mock 操作");
  const { setId, id } = mutation;
  const set = sets.find(s => s.id === setId);
  if (!set) throw new Error("此页读不到所选集");
  const choice = Object.hasOwn(state.selections, setId) ? state.selections[setId] : emptyChoices();
  const content = set.content;
  const invalid = () => { throw new Error("选择已过期，请重新读取集"); };
  switch (mutation.kind) {
    case "draft": {
      const api = content.interfaces.find(item => item.id === id);
      if (!api) return invalid();
      const overrides = { ...state.drafts[setId] };
      if (mutation.variant) {
        // 和正常保存共用校验；试用响应不会写回集或出现在复现链接里。
        mockContentSchema.parse({ interfaces: [{ ...api, variants: [mutation.variant] }], dimensions: [], switches: [], flows: [], scenes: [] });
        overrides[id] = mutation.variant;
      } else delete overrides[id];
      state.drafts[setId] = overrides;
      break;
    }
    case "scene": {
      const scene = content.scenes.find(s => s.id === id);
      if (!scene) return invalid();
      choice.scene = id;
      choice.dimensions = { ...scene.dimensions };
      choice.switches = Object.fromEntries((scene.switches ?? []).map(key => [key, true]));
      break;
    }
    case "switch":
      if (!content.switches.some(s => s.id === id)) return invalid();
      choice.switches[id] = mutation.on;
      break;
    default: {
      const [target, options] = mutation.kind === "dimension" ? [choice.dimensions, content.dimensions.find(d => d.id === id)?.values] :
        mutation.kind === "flow" ? [choice.flows, content.flows.find(f => f.id === id)?.states] :
        [choice.overrides, content.interfaces.find(i => i.id === id)?.variants];
      if (!options || (mutation.value !== null && !options.some(o => o.id === mutation.value))) return invalid();
      if (mutation.value === null) delete target[id];
      else target[id] = mutation.value;
      if (mutation.kind === "dimension" && mutation.value === null) delete choice.scene;
      break;
    }
  }
  state.selections = { ...state.selections, [setId]: choice };
  if (!state.setIds.includes(setId)) state.setIds.push(setId);
}
