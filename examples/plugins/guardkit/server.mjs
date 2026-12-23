/** 一条正文里要遮住的地方：词后面的数字，连同单位。位置是字符串下标，遮成什么由 omem 写。 */
export function findSalary(text, words) {
  const found = [];
  const pattern = new RegExp(`(?:${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})[^\\d\\n]{0,6}(\\d[\\d.,]*\\s*(?:万|千|[kKwW]|元)?)`, "g");
  for (const m of text.matchAll(pattern)) {
    const start = m.index + m[0].length - m[1].length;
    found.push({ start, end: start + m[1].length, label: "薪资" });
  }
  return found;
}

export default function register(api) {
  api.materialFilter({
    id: "payroll",
    label: "薪酬信息",
    kinds: ["chat", "doc", "web", "note"],
    moments: ["collect", "share"],
    can: ["skip", "scope", "redact", "tags"],
    onError: "hold",
    check(ctx, batch) {
      const words = String(ctx.settings.words ?? "月薪,薪资,年包").split(/[,，]/).map((w) => w.trim()).filter(Boolean);
      return batch.items.map((item) => {
        if (item.text.includes("请勿留存")) return { id: item.id, keep: "skip", reason: "写着请勿留存" };
        const redact = findSalary(item.text, words);
        return redact.length ? { id: item.id, redact, tags: ["提到薪资"], reason: "提到薪资" } : { id: item.id };
      });
    },
  });
}
