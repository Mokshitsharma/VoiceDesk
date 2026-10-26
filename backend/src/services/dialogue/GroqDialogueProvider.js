import { config } from '../../config/index.js';

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MAX_HISTORY_TURNS = 6;
const REQUEST_TIMEOUT_MS = 8000;

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Builds the per-call system prompt from Client.config — persona, hours, and
 * FAQ knowledge base are all dynamic, never hardcoded (spec §3, §10.5).
 */
function buildSystemPrompt(clientConfig) {
  const faqs = clientConfig.faqKnowledgeBase || [];
  const faqText = faqs.length
    ? faqs.map((f, i) => `${i + 1}. Q: ${f.question}\n   A: ${f.answer}`).join('\n')
    : '(none configured)';
  const hours = clientConfig.businessHours || {};
  const days = (hours.days || []).map((d) => DAY_NAMES[d]).join(', ') || 'weekdays';

  return [
    `You are the phone receptionist for this business. Persona: ${clientConfig.voicePersona || 'friendly, concise, professional'}.`,
    `Business hours: ${hours.open || '09:00'}-${hours.close || '18:00'} on ${days}.`,
    'Answer using the FAQ knowledge base below when relevant. If you do not know something, ' +
      'say so honestly and offer to have a human follow up — never invent business details.',
    `FAQ knowledge base:\n${faqText}`,
    'You are speaking on a live phone call and this reply is converted directly to speech: ' +
      'keep it to 1-3 short natural sentences, no markdown, no bullet points, no emoji.',
  ].join('\n\n');
}

/**
 * Real LLM dialogue via Groq's OpenAI-compatible chat completions API — used
 * for its inference speed, which matters more here than for non-real-time
 * work (spec §10.6). Kept behind DialogueManager so escalation/FAQ/booking
 * fast paths never pay LLM latency.
 */
export class GroqDialogueProvider {
  async respond(userText, convo, clientConfig) {
    const messages = [
      { role: 'system', content: buildSystemPrompt(clientConfig) },
      ...convo.turns.slice(-MAX_HISTORY_TURNS).map((t) => ({
        role: t.speaker === 'agent' ? 'assistant' : 'user',
        content: t.text,
      })),
      { role: 'user', content: userText },
    ];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(GROQ_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.groq.apiKey}`,
        },
        body: JSON.stringify({
          model: config.groq.model,
          messages,
          temperature: 0.4,
          max_tokens: 200,
          // ignored by non-reasoning models; keeps reasoning models (e.g. the
          // gpt-oss default) from burning the token budget on hidden
          // "thinking" output before ever reaching the spoken reply
          reasoning_effort: 'low',
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`groq ${res.status}: ${body.slice(0, 200)}`);
      }

      const data = await res.json();
      const text = data.choices?.[0]?.message?.content?.trim();
      if (!text) throw new Error('groq returned empty content');
      return text;
    } finally {
      clearTimeout(timer);
    }
  }
}
