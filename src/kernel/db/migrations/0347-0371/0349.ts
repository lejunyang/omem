/** 页面归哪个栏目，和页面文件里写的一样；空串是不归栏目，空值是升级前的旧页，第一次用到时读文件补上。 */
export const v349: readonly string[] = [
  `alter table pages add column section text`,
];
