/** Inbound WebSocket messages: size and rate limits, then dispatch. `call` is the CallHandler. */
import { config } from '../../config/index.js';
import { State } from '../../services/dialogue/conversationState.js';
import { prewarmGroq } from '../../services/groq/client.js';
import { inc } from '../../util/metrics.js';
import { SAY, attachStt, endUtterance, onAudio } from './listening.js';
import { speak } from './speak.js';
import { finishSpeech, onSpeechStart, onVoice } from './speech.js';
import { onPrices, onTyped } from './turns.js';

export function onMessage(call, data, isBinary) {
  // A single malformed frame (e.g. odd-length PCM16, breaking DataView reads
  // in rms()/pcm16ToFloat32()) must never take the whole process down —
  // this is the one choke point all inbound WS traffic passes through.
  try {
    onMessageInner(call, data, isBinary);
  } catch (err) {
    call.log.warn({ err: err.message }, 'failed to process ws message — dropping frame');
  }
}

function onMessageInner(call, data, isBinary) {
  if (isBinary) {
    // Audio frames: Int16 PCM must be even-length and bounded; excess frame rate is dropped.
    if (data.length === 0 || data.length % 2 !== 0 || data.length > config.security.wsMaxAudioFrameBytes) {
      inc('voicedesk_ws_frames_dropped_total', { reason: 'bad_frame' });
      return;
    }
    const now = Date.now();
    if (now - call.frameWindowStart >= 1000) {
      call.frameWindowStart = now;
      call.framesInWindow = 0;
    }
    if (++call.framesInWindow > config.callLimits.maxAudioFramesPerSec) {
      inc('voicedesk_ws_frames_dropped_total', { reason: 'rate' });
      return;
    }
    return onAudio(call, data);
  }
  if (data.length > config.security.wsMaxControlBytes) {
    inc('voicedesk_ws_frames_dropped_total', { reason: 'control_too_large' });
    return;
  }
  let msg;
  try {
    msg = JSON.parse(data.toString());
  } catch {
    return;
  }
  switch (msg.type) {
    case 'start':
      call.convo?.transition(State.LISTENING);
      if (call.mode === 'agent') {
        // Open the Groq connection while the greeting plays, so the first Whisper and LLM
        // requests skip the TLS handshake (no tokens, no request quota used).
        if (!call.deps.createStt && !call.deps.llm) prewarmGroq().then((ms) => ms != null && call.log.debug({ ms }, 'groq prewarmed'));
        // AI + recording disclosure is always spoken first (cannot be disabled per client).
        const name = call.dialogue.customer.name;
        const greeting = name && call.clientConfig.greetingKnown ? call.clientConfig.greetingKnown.replace('{name}', name) : call.clientConfig.greeting;
        const intro = [config.security.aiDisclosure, call.typedOnly ? SAY.typeFromStart : '', greeting].filter(Boolean).join(' ');
        // The greeting waits for the voice decision, so it is said in the call's voice.
        const greet = () => !call.closed && speak(call, intro, 'greeting');
        if (call.voiceReady) call.voiceReady.then(greet);
        else greet();
      }
      break;
    case 'stop':
      endUtterance(call);
      break;
    case 'voice':
      // Sent before 'start'. hindiVoice false: this browser cannot speak Devanagari, so
      // replies that would be in Hindi script come in romanised Hinglish instead.
      if (msg.value === 'browser') {
        call.browserVoice = true;
        call.dialogue.romanOnly = msg.hindiVoice === false;
        // The page can play server audio: use the server voice if it is on and answering.
        if (msg.serverAudio === true) call.voiceReady = onVoice(call);
      }
      break;
    case 'language':
      // The caller's pick on the page: a Whisper hint and the reply language to start with.
      if (call.englishOnly) {
        call.dialogue.language = 'en';
      } else if (['hi', 'en', 'hinglish'].includes(msg.value)) {
        call.languagePick = msg.value;
        call.dialogue.language = msg.value === 'hi' && call.dialogue.romanOnly ? 'hinglish' : msg.value;
        call.stt?.setLanguage?.(msg.value);
      } else if (msg.value === 'auto') {
        call.languagePick = null;
        call.stt?.setLanguage?.(null);
      }
      break;
    case 'speech_start':
      onSpeechStart(call, msg);
      break;
    case 'text':
      onTyped(call, msg.text);
      break;
    case 'prices':
      onPrices(call, msg);
      break;
    case 'speech_end':
      if (call.speech && msg.id === call.speech.id) finishSpeech(call);
      break;
    case 'mode':
      if (msg.value === 'echo' || msg.value === 'agent') {
        call.mode = msg.value;
        if (call.mode === 'agent' && !call.stt) attachStt(call);
        call.send({ type: 'mode', value: call.mode });
        call.log.info({ mode: call.mode }, 'mode changed');
      }
      break;
    default:
      break;
  }
}
