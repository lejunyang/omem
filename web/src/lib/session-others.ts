/** Options shared by the instance, space and account settings. */
export const OTHERS = [
  { value: "follow", label: "照做", title: "补充和改方向都照做，发起人没要求过的改动会先问他" },
  { value: "material", label: "只当材料", title: "采纳有用的补充，改目标或另加要求要发起人确认" },
  { value: "separate", label: "另开会话", title: "别人的消息另开一个会话处理" },
] satisfies { value: "follow" | "material" | "separate"; label: string; title: string }[];

export type Others = typeof OTHERS[number]["value"];
export const othersLabel = (value: Others) => OTHERS.find(o => o.value === value)?.label;
export const spaceOthersOptions = [{ value: "", label: "沿用实例设置" },
  ...OTHERS.map(({ value, label, title }) => ({ value, label, hint: title }))];
