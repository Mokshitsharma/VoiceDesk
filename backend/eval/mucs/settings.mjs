/**
 * Speech-to-text settings compared on the dev clips. `language` is the caller's language as the app
 * sets it; `hint` replaces the app's own hint; `model` replaces the live model.
 *
 * Choice, written down before the full dev run: of `mixed` and `mixed-large`, the one with the lower normalised word
 * error rate on all 100 dev clips, unless it gets fewer numbers right by more than two. It runs once on final.
 *
 * Chosen on 31 December 2026, before any final clip was sent: `mixed-large`. Normalised word error rate 12.3% against
 * 16.5% for `mixed`, and 55 of 63 numbers right against 56.
 */
// Shop talk in the mixed script Hinglish is usually written in: Hindi in Devanagari, English in Roman, digits.
const MIXED = { language: 'hi', prompt: 'भैया, basmati rice का rate क्या है? 20 bag चाहिए, 1250 में दे दो। Sugar का price check करके order confirm करें।' };

export const SETTINGS = {
  'app-hinglish': { language: 'hinglish' }, // the app's Hinglish setting as it ships
  'app-english': { language: 'en' }, // what the live demo uses today
  'app-hindi': { language: 'hi' },
  mixed: { language: 'hinglish', hint: MIXED },
  'mixed-large': { language: 'hinglish', hint: MIXED, model: 'whisper-large-v3' },
  'app-hinglish-large': { language: 'hinglish', model: 'whisper-large-v3' },
  'app-hindi-large': { language: 'hi', model: 'whisper-large-v3' },
};
