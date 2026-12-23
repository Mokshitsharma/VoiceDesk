/** Hearing the caller: speech-to-text events, end-of-utterance silence and barge-in. `call` is the CallHandler. */
import { randomUUID } from 'node:crypto';
import { config } from '../../config/index.js';
import { PipelineTimer } from '../../util/pipelineTimer.js';
import { rms, frameDurationMs } from '../audio.js';
import { createStt, sttAvailable } from '../../services/stt/index.js';
import { TEXTS } from '../../services/dialogue/DialogueManager.js';
import { ECHO_WINDOW_MS, isEchoOf, words } from './echo.js';
import { speak } from './speak.js';
import { stopAgent } from './speech.js';
import { onCallerUtterance } from './turns.js';

/** Mic frames kept while the agent talks (browser voice): the barge-in window, handed to STT if the caller cuts in. */
const BARGE_KEEP_MS = 1000;
// After the browser starts speaking, this much of the mic is used to measure how loud the
// agent's own voice comes back through the speakers; barge-in must be clearly louder.
const ECHO_CALIBRATION_MS = 600;
const ECHO_MARGIN = 2;
// Failed transcriptions in a row before the call goes on with typed lines only.
const MAX_STT_ERRORS = 3;
// Said when speech-to-text fails. English: only the English demo runs in the browser-voice mode today.
export const SAY = {
  again: "Sorry, I missed that. Please say it again, or type it in the box.",
  typeDaily: "I'm sorry, my free speech service is used up for today, so I can't hear you any more. Please type your lines in the box. Everything we agreed so far is kept.",
  typeNow: "I'm sorry, I can't hear you because of a technical problem. Please type your lines in the box. Everything we agreed so far is kept.",
  typeFromStart: "The speech service is used up for today, so I can't hear you. Please type your lines in the box.",
  tomorrow: "Sorry, today's free calls are used up. Please call again tomorrow.",
  trouble: "Sorry, we're having technical trouble right now. Please call back in a few minutes.",
};

export function attachStt(call) {
  if (call.typedOnly) return;
  if (!call.deps.createStt && !sttAvailable()) {
    if (call.browserVoice) return void speechOff(call, 'unavailable');
    call.log.warn('stt circuit open — ending call politely');
    call.stt = { pushAudio() {}, endUtterance() {}, close: async () => {}, on() {} };
    speak(call, SAY.trouble, 'unavailable')
      .finally(() => call.endCall('stt_unavailable'));
    return;
  }
  call.stt = (call.deps.createStt || createStt)();
  if (call.languagePick) call.stt.setLanguage?.(call.languagePick);
  call.stt.on('partial', ({ text }) => call.send({ type: 'partial_transcript', text }));
  call.stt.on('skip', () => call.endedTurns.shift());
  call.stt.on('final', (meta) => {
    call.sttErrors = 0;
    // The agent's own words heard back through the speakers: not the caller.
    const now = Date.now();
    call.recentAgent = call.recentAgent.filter((r) => now - r.at < ECHO_WINDOW_MS);
    if (call.browserVoice && isEchoOf(meta.text, call.recentAgent.map((r) => r.text))) {
      call.endedTurns.shift();
      call.log.info({ words: words(meta.text).length }, 'transcript is the agent\'s own voice, ignored');
      return;
    }
    onCallerUtterance(call, meta.text, meta).catch((err) =>
      call.log.error({ err: err.message }, 'caller utterance handling failed'),
    );
  });
  // SttProvider extends EventEmitter and a real provider emits 'error' on
  // request failures — Node treats an unlistened 'error' event as fatal
  // (throws and crashes the process), so this listener isn't optional.
  call.stt.on('error', (err) => {
    if (call.closed || call.ending) return;
    const daily = usedUpToday(err);
    if (call.browserVoice) {
      call.log.warn({ err: err.message, daily }, 'stt error');
      call.sttErrors = (call.sttErrors || 0) + 1;
      if (daily || call.sttErrors >= MAX_STT_ERRORS) return void speechOff(call, daily ? 'daily_limit' : 'unavailable');
      return void speak(call, SAY.again, 'reprompt');
    }
    // Free-tier limit (429 after one retry, or today's budget used up): say so, then end.
    if (err.code === 'RATE_LIMITED' || err.code === 'BUDGET_EXHAUSTED') {
      call.log.warn({ err: err.message }, 'stt over its limit — busy line, ending call');
      const lang = call.dialogue.language || call.clientConfig.language || 'hinglish';
      speak(call, daily ? SAY.tomorrow : TEXTS.busy[lang] || TEXTS.busy.hinglish, 'busy').finally(() => call.endCall(daily ? 'daily_limit' : 'busy'));
      return;
    }
    call.log.warn({ err: err.message }, 'stt error — ending call');
    speak(call, SAY.trouble, 'unavailable').finally(() => call.endCall('stt_error'));
  });
}

/** The day's speech requests are gone, as opposed to a busy minute. */
const usedUpToday = (err) => err.code === 'BUDGET_EXHAUSTED' || (err.code === 'RATE_LIMITED' && err.retryAfterSec >= 120);

/**
 * No more speech-to-text on this call. The page can still type lines, and replies, prices and the order
 * so far are kept, so the caller is told to type instead of being cut off.
 */
export function speechOff(call, reason) {
  if (call.typedOnly) return;
  call.typedOnly = true;
  call.hadSpeech = false;
  call.endedTurns = [];
  call.send({ type: 'speech_off', reason });
  return speak(call, reason === 'daily_limit' ? SAY.typeDaily : SAY.typeNow, 'speech_off');
}

export function onAudio(call, buf) {
  if (call.typedOnly && call.mode === 'agent') return;
  const energy = rms(buf);
  const voiced = energy >= config.audio.vadEnergyThreshold;

  // Barge-in: caller speaks while the agent is talking -> cut the agent off,
  // but require a short sustained run of voiced frames first so a single
  // mic pop or speaker-bleed blip (no headphones) doesn't self-interrupt
  // the agent the instant it starts talking.
  if (call.agentSpeaking && call.browserVoice && call.mode === 'agent') {
    // The browser's own speech reaches the mic, so nothing goes to STT while the agent talks
    // (it would transcribe itself). Only a loud, sustained run of speech counts as barge-in;
    // the frames of that run are then handed to STT so the caller's first words are kept.
    const ms = frameDurationMs(buf, config.audio.sampleRate);
    // Measure the echo of the agent's voice right after the browser starts speaking; no
    // barge-in during that short window (a caller rarely cuts in within half a second).
    const sp = call.speech;
    if (sp?.started && (sp.heardMs ?? 0) < ECHO_CALIBRATION_MS) {
      sp.heardMs = (sp.heardMs ?? 0) + ms;
      (sp.cal ??= []).push(energy);
      if (sp.heardMs >= ECHO_CALIBRATION_MS) {
        const sorted = [...sp.cal].sort((a, b) => a - b);
        const p90 = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
        call.echoLevel = Math.max(p90, call.echoLevel * 0.5);
      }
      return;
    }
    const threshold = Math.max(config.audio.vadEnergyThreshold * config.audio.browserBargeInEnergyFactor, call.echoLevel * ECHO_MARGIN);
    const loud = energy >= threshold;
    // Barge-in = enough loud frames within the last second. Speech has gaps between
    // syllables (only ~40% of frames are loud), so a run with no gaps would take seconds.
    call.bargeBuffer.push({ buf, ms, loud });
    let span = 0;
    let loudMs = 0;
    let cut = 0;
    for (let i = call.bargeBuffer.length - 1; i >= 0; i--) {
      span += call.bargeBuffer[i].ms;
      if (span > BARGE_KEEP_MS) {
        cut = i + 1;
        break;
      }
      if (call.bargeBuffer[i].loud) loudMs += call.bargeBuffer[i].ms;
    }
    if (cut) call.bargeBuffer = call.bargeBuffer.slice(cut);
    call.bargeMs = loudMs;
    call.bargeStats.peak = Math.max(call.bargeStats.peak, energy);
    call.bargeStats.run = Math.max(call.bargeStats.run, call.bargeMs);
    if (call.bargeMs < config.audio.browserBargeInMs) return;
    stopAgent(call, 'barge-in');
    if (!call.stt) attachStt(call);
    call.hadSpeech = true;
    call.silenceMs = 0;
    call.turn = new PipelineTimer(call.log, randomUUID().slice(0, 8));
    for (const b of call.bargeBuffer) call.stt.pushAudio(b.buf);
    call.bargeBuffer = [];
    return;
  }
  if (call.agentSpeaking) {
    if (voiced) {
      call.bargeMs += frameDurationMs(buf, config.audio.sampleRate);
      if (call.bargeMs >= config.audio.vadBargeInMs) stopAgent(call, 'barge-in');
    } else {
      call.bargeMs = 0;
    }
  } else {
    call.bargeMs = 0;
  }

  if (call.mode === 'echo') {
    if (call.ws.readyState === call.ws.OPEN) call.ws.send(buf, { binary: true });
    if (voiced && !call.hadSpeech) call.send({ type: 'partial_transcript', text: '(hearing you…)' });
    call.hadSpeech = call.hadSpeech || voiced;
    return;
  }

  // agent mode: feed STT + track end-of-utterance via silence duration.
  if (!call.stt) attachStt(call);
  if (voiced && !call.hadSpeech) {
    call.hadSpeech = true;
    call.turn = new PipelineTimer(call.log, randomUUID().slice(0, 8));
  }
  call.stt.pushAudio(buf);

  if (voiced) {
    call.silenceMs = 0;
  } else if (call.hadSpeech) {
    call.silenceMs += frameDurationMs(buf, config.audio.sampleRate);
    if (call.silenceMs >= config.audio.vadSilenceMs) endUtterance(call);
  }
}

export function endUtterance(call) {
  if (!call.hadSpeech) return;
  call.hadSpeech = false;
  call.silenceMs = 0;
  call.turn?.mark('stt_done');
  // The caller may start talking again before Whisper answers; that starts a new timer, so
  // the transcript is matched with the timer of the utterance it came from.
  if (call.browserVoice && call.turn) {
    call.endedTurns.push(call.turn);
    call.turn = null;
  }
  call.stt?.endUtterance();
}
