/**
 * Whisper (verbose_json) names the detected language in words ("English", "Hindi"), not as a
 * code. This maps those names to ISO-639-1. Whisper often labels spoken Hindi as Urdu (same
 * spoken language, different script), so Urdu counts as Hindi here; the raw name is kept too.
 */
const WHISPER_NAME_TO_CODE = {
  english: 'en',
  hindi: 'hi',
  urdu: 'hi',
};

/**
 * Languages a caller of an Indian shop plausibly speaks, as Whisper names them. Hindi is often
 * labelled as one of its neighbours; anything else (Japanese, Spanish, Russian, Arabic...) on
 * this line is noise or the agent's own voice heard back, not the caller.
 */
const PLAUSIBLE = new Set(['english', 'hindi', 'urdu', 'marathi', 'punjabi', 'nepali', 'gujarati', 'bengali', 'sanskrit', 'en', 'hi', 'ur', 'mr', 'pa', 'ne', 'gu', 'bn', 'sa']);
export const plausibleLanguage = (name) => !name || PLAUSIBLE.has(String(name).trim().toLowerCase());

/** Most letters in Roman or Devanagari script (what the parser reads). */
export function readableScript(text) {
  const letters = String(text).match(/\p{L}/gu) || [];
  if (!letters.length) return false;
  const ok = letters.filter((c) => /[\p{Script=Latin}\p{Script=Devanagari}]/u.test(c)).length;
  return ok / letters.length >= 0.6;
}

/** @returns {{ code: 'hi'|'en'|null, raw: string|null }} */
export function whisperLanguage(name) {
  const raw = name ? String(name) : null;
  const k = raw?.trim().toLowerCase();
  // Some responses already carry a code.
  if (k === 'en' || k === 'hi') return { code: k, raw };
  if (k === 'ur') return { code: 'hi', raw };
  return { code: (k && WHISPER_NAME_TO_CODE[k]) || null, raw };
}

/**
 * Language hint sent to Whisper for the caller's picked language. Hinglish is romanised Hindi:
 * a `language` hint of "hi" makes Whisper answer in Devanagari, so Hinglish gets no hint and
 * a short romanised prompt instead, which steers the output to Roman script.
 */
export function whisperHint(picked) {
  if (picked === 'hi') return { language: 'hi' };
  if (picked === 'en') return { language: 'en' };
  if (picked === 'hinglish') return { prompt: 'Bhaiya, chawal ka rate kya hai? 20 bori chahiye, 1250 mein de do.' };
  return {};
}
