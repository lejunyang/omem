import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get } from "../../../api";
import { hasCap } from "../../../lib/caps";
import { state } from "../../../store";

export type Schedule = {
  id: string; kind: string; cron: string; enabled: boolean; lastRunAt: string | null;
  config?: Record<string, unknown>; canEdit?: boolean; canRun?: boolean; canConfigure?: boolean; personal?: string;
};
type ScheduleList = { schedules: Schedule[]; next: Record<string, string | null>; labels: Record<string, string> };

export const mayViewSchedules = () => !!state.me && hasCap("settings.assistant.view");
export function allows(row: Schedule, flag: "canEdit" | "canRun" | "canConfigure") {
  // Older servers omit the flags. Only the owner had all three permissions.
  return mayViewSchedules() && (row[flag] ?? state.me?.role === "owner");
}

export function useSchedules() {
  const jobs = computed(mayViewSchedules);
  const data = ref<ScheduleList>();
  const error = ref("");
  let seq = 0;
  async function loadSchedules() {
    if (!jobs.value) return;
    const ticket = ++seq;
    error.value = "";
    try {
      const result = await get<ScheduleList>("/api/schedules");
      if (ticket === seq) data.value = result;
    } catch (e) {
      if (ticket !== seq) return;
      data.value = undefined;
      error.value = (e as Error).message;
    }
  }
  watch([jobs, () => state.me?.id, () => state.space], () => {
    ++seq;
    data.value = undefined;
    error.value = "";
    if (jobs.value) void loadSchedules();
  }, { immediate: true, flush: "sync" });
  onBeforeUnmount(() => { ++seq; });
  return { jobs, data, error, loadSchedules };
}
