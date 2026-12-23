// A transcript this close to what the agent said in the last few seconds is its own voice.
export const ECHO_WINDOW_MS = 12_000;

export const words = (t) => String(t).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
/** True when most words of the transcript were just said by the agent. */
export function isEchoOf(text, agentTexts) {
  const w = words(text);
  if (!w.length) return false;
  const said = new Set(agentTexts.flatMap(words));
  const hit = w.filter((x) => said.has(x)).length;
  // A one-word reply ("haan", "theek") is the caller's, even if the agent said that word.
  if (w.length < 2) return false;
  return w.length === 2 ? hit === 2 : hit / w.length >= 0.6;
}
