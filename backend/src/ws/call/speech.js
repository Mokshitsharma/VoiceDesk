/** Browser-voice replies: sentences and their audio, turn metrics, and stopping the agent. `call` is the CallHandler. */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { config } from '../../config/index.js';
import { State } from '../../services/dialogue/conversationState.js';
import { observe } from '../../util/metrics.js';
import { moodFor } from '../../services/tts/moods.js';

// After this many server-voice failures in a row, the rest of the call uses the browser's voice.
const MAX_VOICE_FAILURES = 3;

export const round = (v) => (v == null ? null : Math.round(v));

/** Starts one browser-voice reply; ends whatever the agent was saying. */
export function beginSpeech(call, intent) {
  stopAgent(call, 'superseded');
  call.agentAbort = new AbortController();
  const sp = { id: randomUUID(), intent, abort: call.agentAbort, sentences: [], chars: 0, metrics: null };
  sp.done = new Promise((r) => (sp.resolve = r));
  call.speech = sp;
  return sp;
}

export function sendSentence(call, sp, text) {
  if (sp.abort.signal.aborted || call.speech !== sp) return;
  if (!sp.sentences.length) {
    call.agentSpeaking = true;
    call.bargeMs = 0;
    call.bargeBuffer = [];
    call.convo?.transition(State.SPEAKING);
    call.send({ type: 'agent_speaking', value: true });
  }
  sp.sentences.push(text);
  sp.chars += text.length;
  call.recentAgent.push({ text, at: Date.now() });
  const index = sp.sentences.length - 1;
  const audio = call.serverVoice;
  call.send({ type: 'agent_sentence', id: sp.id, index, text, language: call.dialogue.language || call.clientConfig.language || 'hinglish', audio });
  if (audio) sendAudio(call, sp, index, text);
}

/**
 * Decides the call's voice: the server voice when it is on and not resting after failures;
 * else the browser keeps speaking. Tells the page either way.
 */
export async function onVoice(call) {
  let ok = false;
  try {
    ok = !!call.voice && !!(await call.voice.available());
  } catch (err) {
    call.log.warn({ err: err.message }, 'server voice check failed');
  }
  call.serverVoice = ok;
  call.send({ type: 'voice_info', server: ok, name: ok ? call.voice.name : null, provider: ok ? call.voice.provider : null });
}

/** Server voice: the sentence's MP3 in the reply's mood, sent when ready; on failure the page speaks it itself. */
function sendAudio(call, sp, index, text) {
  const mood = moodFor(sp.intent === 'reply' ? call.dialogue.currentIntent : sp.intent);
  const voice = call.voice;
  Promise.resolve()
    .then(() => voice.synthesize(text, { mood, signal: sp.abort.signal }))
    .then((buf) => {
      call.voiceFailures = 0;
      if (sp.abort.signal.aborted) return;
      call.send({ type: 'agent_audio', id: sp.id, index, mood, mime: 'audio/mpeg', data: Buffer.from(buf).toString('base64') });
    })
    .catch((err) => {
      if (sp.abort.signal.aborted) return;
      call.log.warn({ err: err.message, code: err.code }, 'server voice failed — the page speaks this sentence');
      call.send({ type: 'agent_audio', id: sp.id, index, error: true });
      if (++call.voiceFailures >= MAX_VOICE_FAILURES && call.serverVoice) {
        call.serverVoice = false;
        call.send({ type: 'voice_info', server: false, name: null });
      }
    });
}

/** If the browser never reports speech_end (tab hidden, no voices), stop waiting after a while. */
export function armSpeechTimeout(call, sp) {
  if (!sp.sentences.length) return finishSpeech(call, sp);
  // Server voice: allow for the audio being made before the page can play it.
  const ms = Math.max(2000, sp.chars * 90) + (call.serverVoice ? 7000 : 3000);
  sp.timer = setTimeout(() => finishSpeech(call, sp), ms);
  sp.timer.unref?.();
}

export function onSpeechStart(call, msg) {
  const sp = call.speech;
  if (!sp || msg.id !== sp.id || sp.started) return;
  sp.started = true;
  sp.speechStartMs = Number.isFinite(msg.ms) ? Math.max(0, Math.round(msg.ms)) : null;
  sp.speechStartAt = performance.now();
  if (sp.metrics) completeMetrics(call, sp);
}

function completeMetrics(call, sp) {
  const m = sp.metrics;
  m.speech_start_ms = sp.speechStartMs ?? null;
  if (m.endOfSpeechAt != null && sp.speechStartAt != null) m.total_ms = round(sp.speechStartAt - m.endOfSpeechAt);
}

/** One row per caller turn: sent to the page's "Behind the scenes" panel and stored. */
export function recordMetrics(call, sp) {
  const m = sp.metrics;
  if (!m || m.recorded) return;
  m.recorded = true;
  if (sp.started) completeMetrics(call, sp);
  const { endOfSpeechAt: _end, recorded: _rec, ...row } = m;
  call.send({ type: 'turn_metrics', ...row, interrupted: sp.abort.signal.aborted });
  for (const k of ['stt_ms', 'llm_first_token_ms', 'first_sentence_ready_ms', 'speech_start_ms', 'total_ms']) {
    if (row[k] != null) observe(`voicedesk_turn_${k}`, row[k]);
  }
  call.log.info(row, 'turn complete');
  const s = { turnId: row.turnId, intent: row.intent, stt_ms: row.stt_ms, llm_ms: row.llm_first_token_ms, tts_ms: row.speech_start_ms, total_ms: row.total_ms, first_sentence_ms: row.first_sentence_ready_ms };
  call.timings.push(s);
  call.deps.onTurn?.(s);
}

/** The browser finished speaking (or barge-in, or the timeout): back to listening. */
export function finishSpeech(call, sp = call.speech) {
  if (!sp || sp.finished) return;
  sp.finished = true;
  // Speech while the agent talked that did not count as barge-in: logged to tune the threshold.
  if (call.bargeStats.peak >= config.audio.vadEnergyThreshold) call.log.info({ peakEnergy: +call.bargeStats.peak.toFixed(3), loudMsInWindow: Math.round(call.bargeStats.run) }, 'sound while the agent spoke (no barge-in)');
  call.bargeStats = { peak: 0, run: 0 };
  clearTimeout(sp.timer);
  recordMetrics(call, sp);
  if (call.speech === sp) {
    call.speech = null;
    if (call.agentSpeaking) {
      call.agentSpeaking = false;
      call.send({ type: 'agent_speaking', value: false });
      if (call.convo?.state !== State.ESCALATED) call.convo?.transition(State.LISTENING);
    }
  }
  sp.resolve();
}

export function stopAgent(call, reason) {
  // Browser voice: a reply still being generated (nothing said yet) is cancelled too.
  if (call.speech && !call.agentSpeaking) {
    const sp = call.speech;
    sp.abort.abort();
    finishSpeech(call, sp);
    return;
  }
  if (!call.agentSpeaking) return;
  call.agentAbort?.abort();
  if (call.speech) {
    const sp = call.speech;
    call.speech = null;
    call.agentSpeaking = false;
    call.send({ type: 'agent_speaking', value: false });
    call.send({ type: 'interrupted', reason, id: sp.id });
    call.convo?.transition(State.LISTENING);
    call.log.info({ reason, loudMsInWindow: Math.round(call.bargeStats.run) }, 'agent interrupted');
    call.bargeStats = { peak: 0, run: 0 };
    sp.finished = true;
    clearTimeout(sp.timer);
    recordMetrics(call, sp);
    sp.resolve();
    return;
  }
  call.agentSpeaking = false;
  call.send({ type: 'agent_speaking', value: false });
  call.send({ type: 'interrupted', reason });
  call.convo?.transition(State.LISTENING);
  call.log.info({ reason }, 'agent interrupted');
}
