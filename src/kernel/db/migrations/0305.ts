/**
 * 需求分级（docs/v2/loops/team-tracking.md 3.1）：事项记下级别、谁定的（`person:<id>` / `plugin:<id>` / `rule` / `model`）
 * 和什么时候。`tier_at` 有值而 `tier` 空着，是看过了但没定下来。
 */
export const v305: readonly string[] = [
  `alter table items add column tier text;
  alter table items add column tier_by text;
  alter table items add column tier_at text;`,
];
