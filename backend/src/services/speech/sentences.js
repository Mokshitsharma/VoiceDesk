/**
 * Splits streamed LLM text into speakable sentences as the tokens arrive, so the browser can
 * start speaking the first sentence while the rest is still being generated.
 *
 * A sentence ends at . ! ? । (Devanagari danda) or a newline, followed by whitespace or the
 * end of the stream. A dot between digits ("₹12.50") or in a short abbreviation ("Rs.") does
 * not end a sentence.
 */
const END = /([.!?।]+|\n)(?=\s)/g;
const ABBREV = /(?:^|\s)(?:rs|mr|mrs|dr|no|nos|approx|etc|kg|ltr)\.$/i;

export class SentenceSplitter {
  #buf = '';

  /** Add streamed text; returns the sentences it completed (maybe none). */
  push(delta) {
    this.#buf += delta;
    const out = [];
    let start = 0;
    END.lastIndex = 0;
    let m;
    while ((m = END.exec(this.#buf))) {
      const end = m.index + m[0].length;
      const candidate = this.#buf.slice(start, end);
      if (m[0] === '.' && ABBREV.test(candidate)) continue;
      const s = candidate.trim();
      if (s) out.push(s);
      start = end;
    }
    this.#buf = this.#buf.slice(start);
    return out;
  }

  /** End of stream: whatever is left, as one last sentence (or null). */
  flush() {
    const s = this.#buf.trim();
    this.#buf = '';
    return s || null;
  }
}

/** Splits finished text the same way (templates, non-streamed replies). */
export function splitSentences(text) {
  const sp = new SentenceSplitter();
  const out = sp.push(`${text} `);
  const rest = sp.flush();
  return rest ? [...out, rest] : out;
}
