import { config } from '../../config/index.js';
import { logger } from '../../util/logger.js';
import { inc } from '../../util/metrics.js';
import { MemoryCounterStore } from '../../util/counterStore.js';

/**
 * The agent's voice: Azure Speech text-to-speech (free F0 tier), one fixed voice
 * (hi-IN-MadhurNeural by default). Each sentence becomes one short MP3 that the call page
 * plays in order. Mood is shown in the voice:
 *   - always with prosody (speed, pitch, volume) chosen from the turn's intent;
 *   - also with an Azure speaking style (cheerful, serious...) when the voice lists that style.
 * Characters are counted per month against AZURE_TTS_MONTHLY_CHAR_CAP; past it (or with no
 * key) azureTtsAvailable() is false and the browser speaks instead.
 */

/** Speed / pitch / volume per mood, plus the Azure style to use if the voice has it. */
export const MOODS = {
  friendly: { rate: '+4%', pitch: '+4%', volume: 'default', styles: ['friendly', 'cheerful', 'chat'] },
  neutral: { rate: '+0%', pitch: '+2%', volume: 'default', styles: ['chat', 'friendly'] },
  reluctant: { rate: '-6%', pitch: '-2%', volume: 'default', styles: ['friendly', 'chat'] },
  firm: { rate: '-8%', pitch: '-4%', volume: 'loud', styles: ['serious'] },
  serious: { rate: '-12%', pitch: '-6%', volume: 'loud', styles: ['serious'] },
  happy: { rate: '+8%', pitch: '+8%', volume: 'loud', styles: ['cheerful', 'excited', 'friendly'] },
  calm: { rate: '-5%', pitch: '-2%', volume: 'default', styles: ['calm', 'gentle', 'friendly'] },
  sorry: { rate: '-6%', pitch: '-3%', volume: 'soft', styles: ['empathetic', 'sad', 'gentle'] },
};

/** The mood for a turn's intent (an engine action, an order step or a fixed line). */
export function moodFor(intent) {
  switch (intent) {
    case 'greeting':
    case 'catalog':
    case 'faq':
    case 'are_you_ai':
    case 'customer_identified':
    case 'which_product':
    case 'clarify':
      return 'friendly';
    case 'counter':
      return 'reluctant';
    case 'hold':
      return 'firm';
    case 'final_offer':
      return 'serious';
    case 'accept':
    case 'order_booked':
      return 'happy';
    case 'walk_away_ok':
    case 'order_cancelled':
      return 'calm';
    case 'busy':
    case 'unavailable':
    case 'time_up':
    case 'escalate':
    case 'reprompt':
    case 'order_no_contact':
      return 'sorry';
    default:
      return 'neutral';
  }
}

const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);

/** "₹2,260" is read as "rupees 2260" by every voice; the rupee sign before a number needs nothing more. */
const prepare = (text) => String(text).replace(/\s+/g, ' ').trim();

/**
 * SSML for one sentence. `styles` is the voice's style list from Azure (empty: prosody only).
 * A pause before a serious line and after a happy one makes the mood easier to hear.
 */
export function buildSsml(text, { voice = config.azureTts.voice, mood = 'neutral', styles = [] } = {}) {
  const m = MOODS[mood] || MOODS.neutral;
  const lang = /^([a-z]{2}-[A-Z]{2})/.exec(voice)?.[1] || 'hi-IN';
  const style = m.styles.find((s) => styles.includes(s));
  const before = mood === 'serious' || mood === 'firm' ? '<break time="200ms"/>' : '';
  let body = `${before}<prosody rate="${m.rate}" pitch="${m.pitch}" volume="${m.volume}">${esc(prepare(text))}</prosody>`;
  if (style) body = `<mstts:express-as style="${style}" styledegree="1.3">${body}</mstts:express-as>`;
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${lang}">` +
    `<voice name="${esc(voice)}">${body}</voice></speak>`
  );
}

let store = new MemoryCounterStore();
let now = () => Date.now();
const monthKey = () => `azure-tts:chars:${new Date(now()).toISOString().slice(0, 7)}`;

/** Share the counter store with the Groq quota (Redis or MongoDB in production). */
export function configureAzureTts({ store: s, now: n } = {}) {
  if (s) store = s;
  if (n) now = n;
}
export function resetAzureTts() {
  store = new MemoryCounterStore();
  now = () => Date.now();
  voiceStyles = null;
  cache.clear();
}

/** Characters used this month (what Azure bills: the text, not the SSML tags). */
export const azureCharsUsed = () => store.get(monthKey());

/** True when a key is set and this month's character cap is not reached. */
export async function azureTtsAvailable() {
  if (!config.azureTts.key) return false;
  return (await azureCharsUsed()) < config.azureTts.monthlyCharCap;
}

const endpoint = (path) => `https://${config.azureTts.region}.tts.speech.microsoft.com/cognitiveservices/${path}`;

let voiceStyles = null; // Promise<string[]>
/** The voice's speaking styles from Azure's voice list (fetched once; no characters used). */
export function stylesOfVoice(fetchImpl = fetch) {
  if (!voiceStyles) {
    voiceStyles = (async () => {
      try {
        const res = await fetchImpl(endpoint('voices/list'), {
          headers: { 'Ocp-Apim-Subscription-Key': config.azureTts.key },
          signal: AbortSignal.timeout(config.azureTts.timeoutMs),
        });
        if (!res.ok) throw new Error(`voices/list ${res.status}`);
        const list = await res.json();
        const v = list.find((x) => x.ShortName === config.azureTts.voice);
        if (!v) logger.warn({ voice: config.azureTts.voice }, 'azure voice not found in the region\'s voice list');
        const styles = v?.StyleList || [];
        logger.info({ voice: config.azureTts.voice, styles }, 'azure voice styles');
        return styles;
      } catch (err) {
        logger.warn({ err: err.message }, 'azure voice list failed — prosody only');
        voiceStyles = null; // try again next call
        return [];
      }
    })();
  }
  return voiceStyles;
}

// Fixed lines (greeting, busy, booked...) repeat on every call: keep their audio.
const cache = new Map();
const CACHE_MAX = 200;

/**
 * One sentence -> MP3 bytes. Throws on failure (err.code RATE_LIMITED on 429). Counts the
 * characters only when Azure returns audio; cached audio is free.
 * @param {string} text
 * @param {{ mood?: string, signal?: AbortSignal, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<Buffer>}
 */
export async function synthesizeSentence(text, { mood = 'neutral', signal, fetchImpl = fetch } = {}) {
  const t = prepare(text);
  const key = `${config.azureTts.voice}|${mood}|${t}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const styles = await stylesOfVoice(fetchImpl);
  const timeout = AbortSignal.timeout(config.azureTts.timeoutMs);
  const res = await fetchImpl(endpoint('v1'), {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': config.azureTts.key,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': config.azureTts.format,
      'User-Agent': 'voicedesk',
    },
    body: buildSsml(t, { mood, styles }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    inc('voicedesk_azure_tts_failures_total', { status: String(res.status) });
    const err = new Error(`azure tts ${res.status}`);
    if (res.status === 429) err.code = 'RATE_LIMITED';
    throw err;
  }
  const audio = Buffer.from(await res.arrayBuffer());
  await store.incrBy(monthKey(), t.length, 32 * 24 * 3600_000);
  inc('voicedesk_azure_tts_chars_total', {}, t.length);
  cache.set(key, audio);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return audio;
}
