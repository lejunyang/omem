import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { injected } from "../../kernel/agent/run/context-inputs.ts";
import type { Run } from "../../kernel/agent/runs/read.ts";
import { runBeneficiary } from "../../kernel/identity/run-subjects.ts";
import { registerContextInjection } from "../../kernel/modules/context-registry.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import type { InjectionInput } from "../../kernel/modules/context-types.ts";
import { lessonsText, previousLessonMaterial } from "./code-lessons.ts";

type History = { root: string; findings: Parameters<typeof previousLessonMaterial>[3] };
type RepoLessonsQuery = { repos: string[] } | (History & { repos: () => string[] | Promise<string[]> });
type RepoLessonsTaskInput = InjectionInput<"task"> & { readable: string[]; history?: History };

export function bindRepoLessonsInjection(): void {
  registerContextInjection<"task", RepoLessonsTaskInput>("coding", "repo.lessons", "task", "RepoLessonsTaskInput", {
    mode: "sync",
    render: async ({ app, readable, history }) => history
      ? (await seqMap(readable, repo => previousLessonMaterial(app, repo, history.root, history.findings))).filter(Boolean).join("\n\n")
      : await lessonsText(app, readable),
    refs: (_, text) => [...new Set(Array.from(text.matchAll(/lesson:([\w-]+)/g), m => m[0]))],
  });
}

/** 仍由各任务在原位置给出仓库范围；关着时不查仓库、不取历史。 */
export async function repoLessonsForTask(app: App, run: Pick<Run, "id" | "kind" | "spaceId">, query: RepoLessonsQuery): Promise<string> {
  if (!contextActive("repo-lessons")) return "";
  // 两处历史对照以前在这里读取工作树范围。
  const repos = typeof query.repos === "function" ? await query.repos() : query.repos;
  return injected("repo.lessons", {
    app, runId: run.id, slot: "task", spaceId: run.spaceId ?? repos[0] ?? "",
    readable: repos,
    scene: [run.kind], tools: new Set<string>(), localTools: false, history: "root" in query ? query : undefined,
    beneficiary: await runBeneficiary(app, run.id),
  } satisfies RepoLessonsTaskInput & { localTools: boolean });
}
