// 扩展可单独安装。这里仅包含可经浏览器消息传递的类型，宿主测试双向核对 Zod 的输出。
export type MockJson = null | boolean | number | string | MockJson[] | { [key: string]: MockJson };

type Named = { id: string; label: string };
type Sourced = Named & { from?:
  | { kind: "manual" }
  | { kind: "sample"; at: string; pageUrl: string }
  | { kind: "code"; ref: string }
  | { kind: "repo-mock"; repo: string; path: string; commit: string }
};
type Bindings = Record<string, string>;

export type MockVariant = Sourced & {
  status?: number;
  headers?: Record<string, string>;
  body?: MockJson;
  patch?: MockJson;
  passthrough?: boolean;
  delayMs?: number;
  fail?: boolean;
  script?: string;
};

export type MockInterface = Sourced & {
  match: {
    method: string;
    path: string;
    host?: string;
    query?: Bindings;
    body?: { jsonPath: string; equals: MockJson }[];
    operationName?: string;
  };
  variants: MockVariant[];
};

export interface MockContent {
  interfaces: MockInterface[];
  dimensions: (Named & { values: (Sourced & { variants: Bindings })[] })[];
  switches: (Named & { variants: Bindings })[];
  flows: (Named & { initial: string; states: {
    id: string;
    variants?: Bindings;
    on?: { interface: string; variant: string; goto?: string; remember?: Bindings }[];
  }[] })[];
  scenes: (Sourced & {
    dimensions?: Bindings;
    switches?: string[];
    entryUrl?: string;
    description?: string;
    loginProfile?: string;
  })[];
}

// 本地保存和远程保存共用内容校验，包含 JSON Schema 无法表达的跨项引用。
export { mockContentSchema } from "../../../src/mocks/schema.ts";
