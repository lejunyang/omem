import type { Component } from "vue";
import type { RouteLocationNormalizedLoaded, RouteRecordRaw } from "vue-router";

export type NavEntry = {
  to: string; label: string; icon: string; exact?: boolean; member?: boolean;
  cap?: string; caps?: string[]; space?: string; spaces?: string[]; own?: boolean; perm?: string;
};
export type SettingsTab = "spaces" | "connect" | "search" | "storage" | "notify" | "reply" | "advance" | "review" | "schedules" | "agents" | "plugins" | "lark" | "members" | "peers" | "shares" | "security" | "commands" | "about" | "context";
export type ModulePlace = `settings:${SettingsTab}` | "space-settings" | "account" | "insights" | "work" | "items";

/** Built-in pages and cards. The server's module id controls every contribution, including for the owner. */
export type WebModule = {
  id: string;
  routes?: RouteRecordRaw[];
  nav?: (NavEntry & { after: string })[];
  /** Pages without a nav entry that anyone may open by link; the server decides what each person gets there. */
  open?: string[];
  preload?: string[];
  settings?: { tab: SettingsTab; keys: string[]; cards: string[] }[];
  slots?: Partial<Record<ModulePlace, { component: Component; title?: string }>>;
  spaceChange?(route: RouteLocationNormalizedLoaded): string | null;
};
