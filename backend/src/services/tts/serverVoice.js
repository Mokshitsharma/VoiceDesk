import { config } from '../../config/index.js';
import { MOODS, moodFor } from './moods.js';
import { checkPiper, synthesizePiper, wakePiper } from './PiperTts.js';
import { azureTtsAvailable, synthesizeSentence } from './AzureTts.js';

export { moodFor };

const DEVANAGARI = /[ऀ-ॿ]/g;
const LATIN = /[A-Za-z]/g;
/** Mostly Devanagari: what the Piper Hindi voice reads well (a Latin name inside is fine). */
export const mostlyDevanagari = (text) => {
  const d = (String(text).match(DEVANAGARI) || []).length;
  const l = (String(text).match(LATIN) || []).length;
  return d > 0 && d >= l * 2;
};

/**
 * The server voice, if one is set up: the Piper voice Space (PIPER_TTS_URL) first, else Azure
 * (AZURE_SPEECH_KEY), else null (the browser speaks every call).
 *   name, provider  shown on the page
 *   available()   usable for a call starting now
 *   speaks(text)  whether this sentence goes to the server voice (else the browser says it)
 *   synthesize(text, { mood, signal }) -> MP3 bytes
 *   playback(mood) the page's playback rate for the mood (pitch, for Piper)
 */
export function serverVoice() {
  if (config.piperTts.url && config.piperTts.key) {
    return {
      name: config.piperTts.name,
      provider: 'Piper',
      available: () => checkPiper(),
      speaks: mostlyDevanagari,
      synthesize: synthesizePiper,
      playback: (mood) => (MOODS[mood] || MOODS.neutral).playback ?? 1,
      wake: () => wakePiper(),
    };
  }
  if (config.azureTts.key) {
    return {
      name: /-([A-Za-z]+?)(?:Multilingual)?Neural$/.exec(config.azureTts.voice)?.[1] || config.azureTts.voice,
      provider: 'Azure AI Speech',
      available: azureTtsAvailable,
      speaks: () => true,
      synthesize: synthesizeSentence,
      playback: () => 1,
      wake: () => {},
    };
  }
  return null;
}
