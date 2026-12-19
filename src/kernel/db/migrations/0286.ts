/** 0285 的决策发送样本表没有读取方，随计量一起去掉；发送计量在切片 A 里重做。 */
export const v286: readonly string[] = [
  `drop index if exists decision_send_samples_at;
  drop table if exists decision_send_samples;`,
];
