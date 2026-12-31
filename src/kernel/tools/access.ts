import { z } from "zod";
import { def } from "./registry.ts";
import { listSpaces, relatedSpacesOfAll, kindLabel, unrelateSpaces, relateSpaces } from "../../core/spaces.ts";
import { readersFor } from "../identity/run-subjects.ts";
import { inScope, space } from "./scope.ts";
import { HttpError } from "../../core/util.ts";

export function registerAccessTools() {
  def({
    name: "who_can",
    write: false,
    description: "查询资源的权限记录、得知时间和申请链接。成员可查自己及向自己开放凭据的持有人。",
    schema: z.object({ resource: z.string().trim().min(1).max(1024), kind: z.string().min(1).max(200).optional() }),
    handler: async (ctx, args) => JSON.stringify(await (await import("../agent/credentials/credential-access.ts")).whoCan(ctx.app, readersFor(ctx), ctx.runId, args.resource, args.kind)),
  });

  def({
    name: "report_command_trouble", write: true,
    description: "刚经 omem 运行的命令失败了（输出末尾有 omem 的提示），而输出说的是没登录、登录过期、没有权限、被 omem 的沙箱挡住或找不到程序时，报告原因，omem 核对后接着处理：命令归凭据插件的交给插件判断并发登录或申请链接、按设置换有权限的登录重查；沙箱和找不到程序由 omem 按这一轮的沙箱设置和 PATH 查过再答复，能改设置的会问本人；omem 处理不了的记给本人。填 command 和提示中的 execution_id，不必抄参数。没有编号时才填运行时的 args（不含 shell 引号）。kind：no_login 没登录 / expired 登录过期 / denied 没权限 / sandbox 被沙箱挡住 / missing_tool 找不到程序；sandbox 和 missing_tool 要写 target（被挡住的路径、网络地址或程序名）；apply_url 只在输出里给了申请权限的链接时照抄；why 一句话引用输出里说明原因的那一段。没登录、过期、没权限只能报告这一轮半小时内经 omem 运行过、失败了的那次执行，每次执行报告一次。",
    schema: z.object({
      command: z.string().trim().min(1).max(200), args: z.array(z.string().max(100_000)).max(10_000).optional(),
      execution_id: z.string().regex(/^[a-f0-9]{16}$/).optional().describe("失败提示里的执行编号，和 args 至少填一个"),
      kind: z.enum(["no_login", "expired", "denied", "sandbox", "missing_tool"]),
      target: z.string().trim().min(1).max(1024).optional().describe("sandbox：被挡住的路径（绝对路径或 ~/ 开头）、网络地址或程序名；missing_tool：找不到的程序名，默认是 command"),
      access: z.enum(["read", "write"]).optional().describe("sandbox 且 target 是路径时：要读还是要写，默认读"),
      apply_url: z.string().trim().max(2000).optional(),
      resource: z.string().trim().max(1024).optional().describe("没权限时碰的是哪个资源，照输出里的说法"),
      why: z.string().trim().min(2).max(400),
    }),
    handler: async (ctx, a) => (await import("../agent/commands/command-trouble.ts")).reportCommandTrouble(ctx, a),
  });

  def({
    name: "run_protected_command", write: true,
    description: "运行 omem 登记的受保护命令（插件或本人登记的内部命令行），给终端执行不了它们的后端用：omem 按这一轮的身份经命令规则、审批和登录执行，和终端里经 omem 运行一样，返回退出码和输出。command 是程序名，args 是参数数组（不经 shell：不能用管道、重定向、通配符和 $变量）；输出长时让命令自己写文件（例如 -o 到 cwd 下），再读文件。cwd 默认是这一轮的工作目录。等本人批准的命令会等到批准或超时。其余命令照常用你自己的终端。云端运行只能跑插件登记为只读的调用。",
    schema: z.object({
      command: z.string().trim().min(1).max(200),
      args: z.array(z.string().max(100_000)).max(10_000).default([]),
      cwd: z.string().trim().max(4000).optional().describe("绝对路径，必须是已有的目录"),
      stdin: z.string().max(1_000_000).optional(),
      timeout_sec: z.number().int().min(1).max(1800).default(600),
    }),
    handler: async (ctx, a) => (await import("../agent/sandbox/protected-run.ts")).runProtectedCommand(ctx, a),
  });

  def({
    name: "list_spaces",
    write: false,
    description: "列出可访问的知识空间（领域隔离：个人、项目、代码仓库、学习、通用），以及空间之间的关联。子空间和仓库逐级缩进，检索业务空间时也查有权读取的下级。交办工作区是进行中的交办改过的文件（临时，只读），工作区删除后消失。",
    schema: z.object({}),
    handler: async (ctx) => {
      const shown = (await listSpaces(ctx.app, { worktrees: true })).filter((s) => !ctx.spaces || ctx.spaces.includes(s.id));
      const related = await relatedSpacesOfAll(ctx.app);
      const line = (s: (typeof shown)[number], indent: string) => {
        const rel = (related.get(s.id) ?? []).filter((r) => !r.via && (!ctx.spaces || ctx.spaces.includes(r.space)));
        return `${indent}- ${s.id}（${s.name}，${kindLabel(s.kind)}）${s.description ? "：" + s.description : ""}${s.rootPath ? `\n${indent}  目录：${s.rootPath}` : ""}${rel.length ? `\n${indent}  相关：${rel.map((r) => `${r.space}${r.note ? `（${r.note}）` : ""}`).join("；")}` : ""}`;
      };
      const children = new Map<string, typeof shown>();
      const ids = new Set(shown.map(s => s.id));
      for (const s of shown) {
        const parent = s.parentId ?? s.businessParentId;
        const key = parent && ids.has(parent) ? parent : "";
        if (!children.has(key)) children.set(key, []);
        children.get(key)!.push(s);
      }
      const lines: string[] = [];
      function visit(id: string, indent: string) {
        for (const s of children.get(id) ?? []) {
          lines.push(line(s, indent));
          visit(s.id, indent + "  ");
        }
      }
      visit("", "");
      return lines.join("\n") || "（无）";
    },
  });

  def({
    name: "relate_spaces",
    description:
      "记下两个空间之间的关联（仓库调用另一个仓库的接口、共用 SDK 或约定、项目和它的代码仓库）。关联后，限定在其中一个空间的运行也能读另一个，默认检索会带上它。要有实际依据：代码里的依赖或调用、两边材料说的是同一件事、本人说过。remove=true 取消（只能取消 Agent 加的；本人移除过的不会再加回）。读过依据后判断两者无关的（如做梦里的关联候选），decline=true 并在 note 写原因：之后只有出现新的一类依据才会再列为候选。",
    write: true,
    schema: z.object({
      a: z.string(),
      b: z.string(),
      note: z.string().optional().describe("一句话写清是什么关系，如“调用 b 的订单接口”“a 是 b 的前端”"),
      evidence: z.string().optional().describe("依据：材料引用 src:<id>#L起-L止、依赖声明等"),
      remove: z.boolean().optional(),
      decline: z.boolean().optional().describe("判断两者无关：不关联，记下这次看到的依据，同样的依据不再列为候选"),
    }),
    handler: async (ctx, a) => {
      for (const id of [a.a, a.b]) await inScope(ctx, await space(ctx, id), "关联", "space.manage");
      const by = ctx.actor === "user" ? "owner" : "agent";
      if (a.decline) {
        if (!a.note?.trim()) throw new HttpError(400, "写一句 note 说明为什么无关");
        const { declineRelation } = await import("../identity/space-candidates.ts");
        const kinds = await declineRelation(ctx.app, a.a, a.b, a.note.trim());
        return `已记下 ${a.a} 与 ${a.b} 无关（${kinds.length ? `依据 ${kinds.length} 类` : "没有候选依据"}）；只有出现新的一类依据才会再列为候选。`;
      }
      if (a.remove) {
        await unrelateSpaces(ctx.app, a.a, a.b, by);
        return `已取消 ${a.a} 与 ${a.b} 的关联${by === "agent" ? "（本人确认过的关联要由本人在设置里移除）" : ""}。`;
      }
      if (by === "agent" && !a.note?.trim()) throw new HttpError(400, "写一句 note 说明两者是什么关系");
      await relateSpaces(ctx.app, a.a, a.b, { note: a.note, origin: by, evidence: a.evidence });
      return `已关联 ${a.a} 与 ${a.b}${a.note ? `：${a.note}` : ""}。`;
    },
  });
}
