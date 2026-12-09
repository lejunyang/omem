/**
 * The state a prototype page shows: the address parameter `state` (or `param`), or `fallback` without one.
 * @template {string} T
 * @param {readonly T[]} states
 * @param {T} fallback
 * @returns {T}
 */
export function pageState(states, fallback, param = "state") {
  const v = new URLSearchParams(location.search).get(param);
  return states.includes(v) ? v : fallback;
}
