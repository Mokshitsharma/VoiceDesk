// A transcript this close to what the agent said in the last few seconds is its own voice.
export const ECHO_WINDOW_MS = 12_000;

export const words = (t) => String(t).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const ANSWER = new Set(['yes', 'yeah', 'yep', 'no', 'nope', 'ok', 'okay', 'haan', 'nahi', 'correct', 'cancel']);
/** Longest run of words both lists say in the same order without a gap. */
function longestRun(a, b) {
  let best = 0;
  let prev = [];
  for (const x of a) {
    const row = b.map((y, j) => (x === y ? (j ? (prev[j - 1] ?? 0) : 0) + 1 : 0));
    best = Math.max(best, ...row);
    prev = row;
  }
  return best;
}

/**
 * True when the transcript is mostly a stretch of what the agent just said. Word order counts:
 * "Yes, book it" uses the agent's words but is the caller's. A number the agent did not say, or a
 * short line that opens with yes or no, is always the caller's.
 */
export function isEchoOf(text, agentTexts) {
  const w = words(text);
  if (!w.length) return false;
  const said = new Set(agentTexts.flatMap(words));
  const hit = w.filter((x) => said.has(x)).length;
  // A one-word reply ("haan", "theek") is the caller's, even if the agent said that word.
  if (w.length < 2) return false;
  if (w.length <= 4 && ANSWER.has(w[0])) return false;
  if (w.some((x) => /^\d+$/.test(x) && !said.has(x))) return false;
  if (w.length === 2) return hit === 2;
  return hit / w.length >= 0.6 && Math.max(...agentTexts.map((t) => longestRun(w, words(t)))) >= Math.min(4, Math.ceil(w.length / 2));
}
