/** Says one fixed or finished text: through the browser voice, or streamed from the server's TTS. `call` is the CallHandler. */
import { config } from '../../config/index.js';
import { State } from '../../services/dialogue/conversationState.js';
import { splitSentences } from '../../services/speech/sentences.js';
import { inc } from '../../util/metrics.js';
import { armSpeechTimeout, beginSpeech, sendSentence, stopAgent } from './speech.js';

export async function speak(call, text, intent = 'reply') {
  if (!text) return;
  if (call.browserVoice) {
    // Fixed lines (greeting, busy, time up): no LLM, sent whole, spoken by the browser.
    const sp = beginSpeech(call, intent);
    call.convo?.addTurn('agent', text);
    for (const s of splitSentences(text)) sendSentence(call, sp, s);
    call.send({ type: 'agent_text', text, intent, id: sp.id, final: true });
    armSpeechTimeout(call, sp);
    return sp.done;
  }
  stopAgent(call, 'superseded');
  call.agentAbort = new AbortController();
  call.agentSpeaking = true;
  call.convo?.transition(State.SPEAKING);
  call.convo?.addTurn('agent', text);
  call.send({ type: 'agent_text', text, intent });
  call.send({ type: 'agent_speaking', value: true });

  let first = true;
  try {
    for await (const chunk of call.tts.synthesize(text, {
      signal: call.agentAbort.signal,
      voicePersona: call.clientConfig.voicePersona,
      language: call.dialogue.language || call.clientConfig.language,
    })) {
      if (call.agentAbort.signal.aborted || call.ws.readyState !== call.ws.OPEN) break;
      if (first) {
        if (call.turn) {
          call.turn.mark('tts_first_audio');
          const s = { ...call.turn.log(), intent: call.turn.intent || intent };
          call.timings.push(s);
          call.deps.onTurn?.(s);
          call.turn = null;
        }
        first = false;
      }
      // Backpressure: a slow client must not make us buffer unbounded audio.
      if (call.ws.bufferedAmount > config.callLimits.maxOutboundBufferedBytes) {
        await waitForDrain(call.ws, config.callLimits.maxOutboundBufferedBytes, 2000);
        if (call.ws.bufferedAmount > config.callLimits.maxOutboundBufferedBytes) {
          inc('voicedesk_backpressure_aborts_total');
          stopAgent(call, 'backpressure');
          break;
        }
      }
      call.ws.send(chunk, { binary: true });
    }
  } catch (err) {
    if (!call.agentAbort.signal.aborted) call.log.warn({ err: err.message }, 'tts stream error');
  } finally {
    if (call.agentSpeaking && !call.agentAbort.signal.aborted) {
      call.agentSpeaking = false;
      call.send({ type: 'agent_speaking', value: false });
      call.convo?.transition(State.LISTENING);
    }
  }
}

async function waitForDrain(ws, limit, timeoutMs) {
  const start = Date.now();
  while (ws.bufferedAmount > limit && Date.now() - start < timeoutMs && ws.readyState === ws.OPEN) {
    await new Promise((r) => setTimeout(r, 10));
  }
}
