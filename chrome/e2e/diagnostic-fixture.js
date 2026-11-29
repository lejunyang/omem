document.querySelector("#trigger").onclick = () => {
  localStorage.setItem("sample-key", ["only", "the", "key", "may", "travel"].join("-"));
  const result = console.error("诊断样例 console", "token=private-value");
  document.body.dataset.consoleResult = String(result);
  void fetch("./diagnostic-missing.json?token=private-value");
  throw new Error("诊断样例异常");
};
