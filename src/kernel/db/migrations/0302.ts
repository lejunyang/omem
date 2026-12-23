/** 共同的线的代理负责人（src/context/items/members/people.ts）：角色是各人自己能改的文字，不能拿来判断权限，所以单独一列。 */
export const v302: readonly string[] = [
  `alter table item_people add column steward integer not null default 0;`,
];
