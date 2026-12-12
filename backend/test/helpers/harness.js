import { CallHandler } from '../../src/ws/callHandler.js';
import { FakeWs, ScriptedStt, MockTts, MockLlm, makeClient, pcmFrame, waitFor } from './mocks.js';

/**
 * Drives one CallHandler entirely in memory: scripted STT, mock TTS, mock LLM,
 * fake socket. `say(text)` = one caller turn; resolves with the agent's reply event.
 */
export function startCall({ client = makeClient(), llm = new MockLlm(), tts = new MockTts(), onTurn, persist = () => {}, customerLookup = async () => null, opts = {} } = {}) {
  const ws = new FakeWs();
  const stt = new ScriptedStt();
  const handler = new CallHandler(ws, client, { createStt: () => stt, tts, llm, onTurn, persist, customerLookup }, opts);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'mode', value: 'agent' })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'start' })), false);

  async function say(text) {
    await waitFor(() => !handler.agentSpeaking, 3000); // let the previous reply finish
    const before = ws.events('agent_text').length;
    stt.say(text);
    ws.emit('message', pcmFrame(20, 0.3), true); // voiced frame starts the turn timer
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'stop' })), false);
    await waitFor(() => ws.events('agent_text').length > before, 3000);
    return ws.events('agent_text').at(-1);
  }

  return { ws, stt, handler, llm, tts, client, say };
}
