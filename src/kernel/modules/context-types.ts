import type { App } from "../../core/app.ts";
import type { ContextDeclaration, ContextId, Slot } from "./context-shape.ts";
export type { Budget, Condition, ContextDeclaration, ContextId, ContextScope, Injection, Slot } from "./context-shape.ts";

export type ConsumerDeclaration = {
  id: string;
  roles: readonly string[];
  runs: readonly string[];
  reads: readonly { kind: ContextId; required: boolean }[];
  writes: readonly { kind: ContextId; required: boolean }[];
  /** 这个消费者的实现文件，相对它所在的模块目录（`src/<层>/<目录>/`，声明放在子目录里也一样）；同目录有几个消费者时用来定位读写归谁。 */
  files?: readonly string[];
};

export type ContextContribution = {
  context?: readonly ContextDeclaration[];
  consumers?: readonly ConsumerDeclaration[];
};

export type InjectionInput<S extends Slot = Slot> = {
  slot: S;
  app: App;
  runId: string | null;
  beneficiary: string;
  spaceId: string;
  readable: readonly string[] | null;
  tools: ReadonlySet<string>;
  scene: readonly string[];
  task?: string;
};

/** 专有输入由提供方扩展；environment / cold 强制同步。 */
export type InjectionPort<I extends InjectionInput = InjectionInput> = {
  mode: I["slot"] extends "environment" | "cold" ? "sync" : "sync" | "async";
  render: (input: I) => string | Promise<string>;
  /**
   * 渲染出来的每一条是什么（`mem:<id>`、`skill:<名>` 这类），从选好的输入或渲染出的文字里认，不再查一次；公共出口据此记条数和后来用没用上
   * （base/diagnostics/injection-uses.ts）。分不出一条条的整段不写；不算知识的（怎么写回答）给空的。
   */
  refs?: (input: I, text: string) => readonly string[] | undefined;
  /** 有条数、没有各自标识的，只给条数。 */
  renderedItems?: (input: I) => number | undefined;
};

export type InjectionPredicate<I extends InjectionInput = InjectionInput> = (input: I) => boolean | Promise<boolean>;
