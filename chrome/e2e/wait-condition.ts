/** waitForFunction 只检查同步真值，Promise 即使最终是 false 也会提前结束；异步状态必须等实际结果。 */
export async function waitCondition(check: () => boolean | Promise<boolean>, timeout = 25_000, interval = 50) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("等待浏览器条件超时");
    await new Promise(resolve => setTimeout(resolve, interval));
  }
}
