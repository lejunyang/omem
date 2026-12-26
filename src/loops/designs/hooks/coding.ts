import { extend, type ExtensionPoints } from "../../../kernel/modules/extension-points.ts";
import { designCoderText, designDigest, designReviewText, designStage, ensureDerived, goesBy } from "../work.ts";
import { designCounts, designForWork } from "../store.ts";

const DESIGN_SPLIT = [
  "## 你这次只做拆分：把改动归到方案的决定上",
  "这条分支照上面“方案”一节的方案做（那是方案作者的，不要改写它）。不评问题，只看 diff 里每个改到的文件是在实现哪个决定：",
  "- 一个文件可以归到几个决定；只是顺带改动（格式化、生成的文件、锁文件）且说不上属于哪个决定的不归；",
  "- 归不上任何决定的文件不用列，宿主把它们算作“方案之外的改动”；",
  "- 路径照 diff 里的写（几个仓库时写成 仓库空间id/路径）。",
  "读完方案和 diff 后调用一次 `submit_change_points`，只传 `decisions`（每项 decision 和 files），再用一两句话说明：哪些决定没有对应的改动、方案之外的改动是什么。",
].join("\n");

// Use the kernel's augmented contract without adding a reverse import into coding.
const handler: ExtensionPoints["codeDesigns"] = {
  designStage,
  async goesBy(app, rootId) {
    const d = await goesBy(app, rootId);
    return d ? { id: d.id, text: () => designCoderText(app, d) } : null;
  },
  designCoderText: async (_app, design) => await design.text(),
  ensureDerived,
  designDigest,
  designReviewText,
  async splitText(app, rootId) {
    const d = await designForWork(app, rootId);
    return d && d.origin !== "derived" && d.revision ? DESIGN_SPLIT : null;
  },
  async detail(app, rootId) {
    const d = await designForWork(app, rootId);
    // A change description nobody handed in yet is nothing to show.
    return d && (d.origin !== "derived" || d.revision > 0) ? { id: d.id, origin: d.origin, status: d.status, revision: d.revision, counts: designCounts(d.body) } : null;
  },
};

extend("designs", "codeDesigns", handler);
