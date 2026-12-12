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
