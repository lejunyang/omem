import { del, post, put } from "../../../api";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { state, toast } from "../../../store";
import { ref, type Ref } from "vue";
import type { Plugin } from "./plugin-details";

export function usePluginInstall(source: Ref<string>, busy: Ref<boolean>, load: () => Promise<void>) {
  // ------------------------------------------------------------------ install, update, remove, enable

  /** A package from source (docs/v2/loops/flows.md §8): what the server would run, shown before anything of it runs. */
  type BuildPlan = { id: string; source: string; missing: string[]; commands: string[]; scripts: Record<string, string>; key: string };
  type Installed = { id: string; version: string; replaced: boolean; buildLog?: string; warnings?: string[] };
  /** 刚装上或更新的那一个有要留意的：缺依赖、文件格式不对。下次安装时换掉。 */
  const warned = ref<{ id: string; warnings: string[] } | null>(null);
  const warn = (r: Installed) => { warned.value = r.warnings?.length ? { id: r.id, warnings: r.warnings } : null; };
  /** Install or update; when the package must be built first, ask with the exact commands, then ask the server again with that plan. */
  async function installing(path: string, body: Record<string, unknown>): Promise<Installed | null> {
    const r = await post<Installed | { build: BuildPlan }>(path, body);
    if (!("build" in r)) return r;
    const plan = r.build;
    const ok = await confirmDialog(`${plan.id} 要先构建`, {
      message: `它是源码，缺 ${plan.missing.join("、")}。确认后在它解开的临时目录里依次运行（依赖不运行安装脚本，最多 10 分钟，不带 omem 的密钥）：\n\n${plan.commands.join("\n")}\n\nnpm run build 会运行包自己的脚本：\n${Object.entries(plan.scripts).map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n构建完照常要你看过权限、信任后才运行。`,
      okText: "构建并安装",
    });
    if (!ok) return null;
    return post<Installed>(path, { ...body, build: plan.key });
  }

  async function install() {
    if (!source.value.trim()) return;
    busy.value = true;
    try {
      const r = await installing("/api/plugins/install", { source: source.value.trim() });
      if (!r) return;
      toast(`已${r.replaced ? "更新" : "安装"} ${r.id}${r.version ? ` ${r.version}` : ""}；带代码的看过权限后点“信任并运行”`, "ok");
      warn(r);
      source.value = "";
      await load();
      state.pluginsChanged++;
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      busy.value = false;
    }
  }
  async function update(p: Plugin) {
    const isGit = p.installed?.source.startsWith("github:");
    const next = isGit ? await promptDialog(`更新 ${p.name}`, { message: "GitHub 来源要写新的 tag 或提交，例如 github:owner/repo#v1.2.0", value: p.installed!.source, okText: "更新" }) : "";
    if (isGit && !next) return;
    busy.value = true;
    try {
      const r = await installing(`/api/plugins/${p.id}/update`, { source: next || undefined });
      if (!r) return;
      toast(`已更新到 ${r.version || "最新"}；代码变了，要重新信任`, "ok");
      warn(r);
      await load();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      busy.value = false;
    }
  }
  async function unlink(p: Plugin) {
    if (!(await confirmDialog(`去掉“${p.name}”的链接？`, { message: `只是不再从 ${p.dir} 读它，目录里的文件不动；它的工具、档案和页面马上消失。要再用就 omem plugin link。`, okText: "去掉链接" }))) return;
    try {
      await del(`/api/plugins/${p.id}`);
      await load();
      state.pluginsChanged++;
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  async function remove(p: Plugin) {
    if (!(await confirmDialog(`删除插件“${p.name}”？`, { message: "它的目录会删掉，工具、档案和页面马上消失；它存下的材料、记忆和插件记录保留。", okText: "删除", danger: true }))) return;
    try {
      await del(`/api/plugins/${p.id}`);
      await load();
      state.pluginsChanged++;
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  async function setEnabled(p: Plugin, on: boolean) {
    try {
      Object.assign(p, await put<Plugin>(`/api/plugins/${p.id}/enabled`, { on }));
      state.pluginsChanged++;
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }

  return { warned, install, update, unlink, remove, setEnabled };
}
