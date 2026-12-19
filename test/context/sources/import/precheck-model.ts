export const precheckIds = ["mine", "facts", "alert", "profile"];

export function answers(choice: "yes" | "no", ids = precheckIds) {
  const yes = choice === "yes" ? 0.9 : 0.1;
  return Object.fromEntries(ids.map(id => [id, { choice, by: "fake", probabilities: { yes, no: 1 - yes }, confidence: null }]));
}
