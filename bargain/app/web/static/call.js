/* VoiceDesk Bargain call page.
 * Mic -> Silero VAD (vad-web) -> one 16 kHz WAV per utterance -> WebSocket.
 * Replies arrive as {"type":"audio"} + one binary MP3 per sentence and play through a single
 * <audio> element queue (browser echo cancellation works better with media elements than WebAudio).
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const els = {
    phone: $('phone'), useMic: $('useMic'), call: $('callBtn'), hang: $('hangBtn'), status: $('status'),
    speaking: $('speaking'), listening: $('listening'), log: $('log'), logEmpty: $('logEmpty'),
    sayForm: $('sayForm'), sayInput: $('sayInput'), sayBtn: $('sayBtn'), vendorView: $('vendorView'),
    customerCard: $('customerCard'), customerText: $('customerText'), cartBody: $('cartBody'),
    cartTotal: $('cartTotal'), dealTotal: $('dealTotal'), phase: $('phase'), ladders: $('ladders'),
    decision: $('decision'), latStt: $('latStt'), latDecide: $('latDecide'), latLlm: $('latLlm'),
    latAudio: $('latAudio'), guardCount: $('guardCount'), player: $('player'),
    ring: $('ring'), timer: $('timer'), logWrap: $('logWrap'),
    rateCard: $('rateCard'), rateSend: $('rateSend'), rateComment: $('rateComment'), rateMsg: $('rateMsg'),
  };
  let callId = null;
  const rating = { score: null, solved: null, sent: false };
  const LANG = { hinglish: 'Hinglish', hi: 'Hindi', en: 'English' };
  const STATUS = { live: 'On call', idle: 'Ready to call', connecting: 'Connecting', error: 'Connection lost' };
  const MOVES = {
    GREET: 'Picked up the call', ANSWER: 'Answered and quoted', HOLD: 'Held the price and sold the value',
    COUNTER: 'Came down one step', FINAL: 'Gave her last price', WALK_AWAY: 'Refused to go lower',
    ACCEPT: 'Agreed the deal', UPSELL_TIER: 'Offered a bulk price', COLLECT_DETAILS: 'Taking order details',
    END: 'Closed the call',
  };
  // The ring shows who is talking: brand while Riya speaks, accent while she listens.
  const syncRing = () => {
    els.ring.dataset.state = !els.speaking.hidden ? 'speaking' : !els.listening.hidden ? 'listening'
      : (ws ? 'live' : 'idle');
  };
  new MutationObserver(syncRing).observe(els.speaking, { attributes: true, attributeFilter: ['hidden'] });
  new MutationObserver(syncRing).observe(els.listening, { attributes: true, attributeFilter: ['hidden'] });
  let timerId = null;
  let startedAt = 0;
  const startTimer = () => {
    startedAt = Date.now();
    els.timer.hidden = false;
    clearInterval(timerId);
    timerId = setInterval(() => {
      const s = Math.floor((Date.now() - startedAt) / 1000);
      els.timer.textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    }, 1000);
  };
  const stopTimer = () => { clearInterval(timerId); timerId = null; };

  let ws = null;
  let vad = null;
  let pendingAudio = null;      // metadata for the next binary frame
  let queue = [];               // [{url, turn}]
  let playing = null;
  let droppedTurn = null;       // audio for this turn is stale after a barge-in
  let lastAgentBubble = null;
  let lastAgentTurn = null;

  const rupees = (v) => (v === null || v === undefined ? '-' : '₹' + Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 }));
  const setStatus = (text, cls = '') => {
    els.status.textContent = STATUS[text] || text;
    els.status.className = 'status-pill ' + cls;
    syncRing();
  };

  function addMsg(role, text, extra = {}) {
    els.logEmpty.hidden = true;
    const div = document.createElement('div');
    div.className = `msg ${role}` + (extra.guarded ? ' guarded' : '');
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = role === 'user' ? `You${extra.lang ? ', ' + (LANG[extra.lang] || extra.lang) : ''}` : role === 'agent' ? 'Riya' : '';
    const body = document.createElement('span');
    body.textContent = text;
    if (role !== 'system') div.appendChild(tag);
    div.appendChild(body);
    els.log.appendChild(div);
    els.logWrap.scrollTop = els.logWrap.scrollHeight;
    return div;
  }

  // ---------------------------------------------------------------- audio --
  function playNext() {
    if (playing || !queue.length) {
      if (!playing) els.speaking.hidden = true;
      return;
    }
    playing = queue.shift();
    els.speaking.hidden = false;
    els.player.src = playing.url;
    els.player.play().catch(() => { finish(); });
  }
  function finish() {
    if (playing) URL.revokeObjectURL(playing.url);
    playing = null;
    playNext();
  }
  els.player.addEventListener('ended', finish);
  els.player.addEventListener('error', finish);

  function stopAudio() {
    els.player.pause();
    queue.forEach((q) => URL.revokeObjectURL(q.url));
    queue = [];
    if (playing) URL.revokeObjectURL(playing.url);
    playing = null;
    els.speaking.hidden = true;
  }

  function bargeIn() {
    if (!playing && !queue.length) return;
    droppedTurn = lastAgentTurn;
    stopAudio();
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'barge_in' }));
  }

  // ----------------------------------------------------------------- state --
  function renderState(msg) {
    const snap = msg.snapshot || {};
    const vendor = els.vendorView.checked;
    els.phase.textContent = snap.phase === 'collecting' ? 'Taking details' : snap.phase === 'done' ? 'Closed' : '';
    const items = snap.items || [];
    els.cartBody.innerHTML = '';
    if (!items.length) {
      els.cartBody.innerHTML = '<tr><td colspan="5" class="muted">Nothing in the cart yet.</td></tr>';
    }
    items.forEach((it) => {
      const tr = document.createElement('tr');
      const cells = [it.name, it.qty, it.tier, rupees(it.accepted_price ?? it.ask), vendor && it.floor !== undefined ? rupees(it.floor) : '-'];
      cells.forEach((c, i) => {
        const td = document.createElement('td');
        td.textContent = c;
        if (i === 1 || i === 3) td.className = 'num';
        if (i === 4) td.className = 'num vendor floor';
        tr.appendChild(td);
      });
      els.cartBody.appendChild(tr);
    });
    els.cartTotal.textContent = rupees(snap.cart_total || 0);
    els.dealTotal.textContent = snap.deal_total ? `Deal agreed at ${rupees(snap.deal_total)}` : '';

    els.ladders.innerHTML = '';
    items.filter((it) => it.ladder).forEach((it) => {
      const wrap = document.createElement('div');
      wrap.className = 'ladder';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = `${it.name}, ${it.tier} pcs`;
      wrap.appendChild(name);
      it.ladder.forEach((step) => {
        const chip = document.createElement('span');
        chip.className = 'chip' + (step === it.ask ? ' current' : step > it.ask ? ' used' : '') + (step === it.floor ? ' floor' : '');
        chip.textContent = rupees(step);
        wrap.appendChild(chip);
      });
      els.ladders.appendChild(wrap);
    });
    if (!els.ladders.children.length) els.ladders.textContent = 'Steps appear when a product is in the cart.';

    const d = snap.last_decision;
    if (d) {
      const approved = Object.values(d.approved || {}).map(rupees).join(', ') || 'none';
      els.decision.innerHTML = '';
      const b = document.createElement('b');
      b.textContent = MOVES[d.action] || d.action;
      els.decision.append(b, document.createTextNode(
        `. Price: ${approved}${d.upsell ? `. Bulk offer: ${d.upsell.qty} pcs at ${rupees(d.upsell.price)}` : ''}.`));
      els.decision.classList.remove('muted');
    }
    const lat = msg.latency;
    if (lat) {
      const ms = (el, v) => { el.innerHTML = ''; el.append(String(v ?? '-')); if (v != null) { const u = document.createElement('small'); u.textContent = ' ms'; el.append(u); } };
      ms(els.latStt, lat.stt_ms);
      ms(els.latDecide, lat.decide_ms);
      ms(els.latLlm, lat.llm_first_token_ms);
      ms(els.latAudio, lat.first_audio_ms);
    }
    els.guardCount.textContent = msg.guard_triggers ?? 0;
    if (msg.customer) {
      const c = msg.customer;
      els.customerCard.hidden = false;
      els.customerText.textContent = [c.name, c.shop_name, c.city, c.phone].filter(Boolean).join(', ') +
        (c.total_calls ? `. ${c.total_calls} earlier calls.` : '');
    }
  }

  // ------------------------------------------------------------- socket --
  function onMessage(ev) {
    if (typeof ev.data !== 'string') {
      const meta = pendingAudio;
      pendingAudio = null;
      if (!meta || !ev.data.byteLength) return;
      if (meta.turn !== -1 && meta.turn === droppedTurn) return;
      queue.push({ url: URL.createObjectURL(new Blob([ev.data], { type: meta.mime })), turn: meta.turn });
      playNext();
      return;
    }
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case 'ready':
        callId = msg.call_id;
        setStatus('live', 'live');
        startTimer();
        if (msg.customer) renderState({ customer: msg.customer, snapshot: {} });
        break;
      case 'audio':
        pendingAudio = msg;
        break;
      case 'user_text':
        addMsg('user', msg.text, { lang: msg.lang });
        lastAgentBubble = null;
        droppedTurn = null;
        break;
      case 'agent_text':
        lastAgentTurn = msg.turn;
        if (lastAgentBubble && lastAgentBubble.dataset.turn === String(msg.turn)) {
          lastAgentBubble.lastChild.textContent += ' ' + msg.text;
          if (msg.guarded) lastAgentBubble.classList.add('guarded');
        } else {
          lastAgentBubble = addMsg('agent', msg.text, { guarded: msg.guarded });
          lastAgentBubble.dataset.turn = msg.turn;
        }
        break;
      case 'state':
        renderState(msg);
        break;
      case 'stop_audio':
        stopAudio();
        break;
      case 'error':
        addMsg('system', msg.message);
        break;
      case 'end':
        addMsg('system', ({ deal: 'Call ended with an order.', no_deal: 'Call ended without an order.' })[msg.outcome] || 'Call ended.');
        setTimeout(hangUp, 6000); // let the goodbye finish playing
        break;
      default:
        break;
    }
  }

  async function startMic() {
    if (!window.vad) throw new Error('VAD library failed to load');
    vad = await window.vad.MicVAD.new({
      model: 'v5',
      baseAssetPath: 'https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.31/dist/',
      onnxWASMBasePath: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/',
      positiveSpeechThreshold: 0.6,
      negativeSpeechThreshold: 0.4,
      // Library defaults wait 1400 ms of silence before ending a turn, which added 1.4 s to every reply.
      // 600 ms still lets a buyer pause mid-number ("do sau... pachaas").
      redemptionMs: 600,
      preSpeechPadMs: 300, // less audio to upload and transcribe
      minSpeechMs: 250,    // short Indian replies ("haan", "ok ji") still count as speech
      onSpeechStart: () => { els.listening.hidden = false; },
      onSpeechRealStart: () => { bargeIn(); },
      onVADMisfire: () => { els.listening.hidden = true; },
      onSpeechEnd: (audio) => {
        els.listening.hidden = true;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const wav = window.vad.utils.encodeWAV(audio); // 16 kHz mono PCM16 WAV
        ws.send(wav);
      },
    });
    await vad.start();
  }

  async function startCall() {
    els.call.disabled = true;
    els.rateCard.hidden = true;
    callId = null;
    setStatus('connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws/call`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = async () => {
      ws.send(JSON.stringify({ type: 'start', phone: els.phone.value.trim() || null, vendor_view: els.vendorView.checked }));
      els.hang.disabled = false;
      els.sayInput.disabled = false;
      els.sayBtn.disabled = false;
      if (els.useMic.checked) {
        try {
          await startMic();
        } catch (err) {
          addMsg('system', `Microphone unavailable (${err.message}). Use the text box.`);
        }
      }
    };
    ws.onmessage = onMessage;
    ws.onclose = () => { if (ws) hangUp(); };
    ws.onerror = () => setStatus('error', 'error');
  }

  async function hangUp() {
    const sock = ws;
    ws = null;
    try { if (sock && sock.readyState === WebSocket.OPEN) { sock.send(JSON.stringify({ type: 'hangup' })); sock.close(); } } catch (e) { /* closing anyway */ }
    if (vad) { try { await vad.destroy(); } catch (e) { /* already stopped */ } vad = null; }
    stopAudio();
    els.listening.hidden = true;
    els.call.disabled = false;
    els.hang.disabled = true;
    els.sayInput.disabled = true;
    els.sayBtn.disabled = true;
    stopTimer();
    setStatus('idle', 'idle');
    if (callId && rating.callId !== callId) showRating(); // hangUp can run twice: keep the choices made
  }

  document.querySelectorAll('.try button').forEach((b) => b.addEventListener('click', () => {
    if (els.sayInput.disabled) { els.phone.focus(); return; }
    els.sayInput.value = b.textContent;
    els.sayInput.focus();
  }));
  els.call.addEventListener('click', startCall);
  // ---------- end-of-call score (1-5 + solved?) ----------
  function showRating() {
    rating.callId = callId;
    rating.score = rating.solved = null;
    rating.sent = false;
    els.rateCard.querySelectorAll('[aria-checked]').forEach((b) => b.setAttribute('aria-checked', 'false'));
    els.rateComment.value = '';
    els.rateMsg.textContent = '';
    els.rateSend.disabled = true;
    els.rateSend.hidden = false;
    els.rateCard.hidden = false;
  }
  function pick(group, attr, btn) {
    group.querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b === btn)));
    return btn.dataset[attr];
  }
  els.rateCard.querySelector('.score').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-score]');
    if (!btn || rating.sent) return;
    rating.score = Number(pick(e.currentTarget, 'score', btn));
    els.rateSend.disabled = false;
  });
  els.rateCard.querySelector('.solved').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-solved]');
    if (!btn || rating.sent) return;
    rating.solved = pick(e.currentTarget, 'solved', btn) === 'true';
  });
  els.rateCard.addEventListener('submit', async () => {
    if (!callId || !rating.score || rating.sent) return;
    els.rateSend.disabled = true;
    try {
      const res = await fetch(`/api/calls/${encodeURIComponent(callId)}/rating`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ score: rating.score, solved: rating.solved, comment: els.rateComment.value.trim() }),
      });
      if (!res.ok && res.status !== 409) throw new Error(String(res.status));
      rating.sent = true;
      els.rateSend.hidden = true;
      els.rateMsg.textContent = 'Thank you! Your score is saved.';
    } catch (err) {
      els.rateSend.disabled = false;
      els.rateMsg.textContent = 'Could not save the score. Please try again.';
    }
  });

  els.hang.addEventListener('click', hangUp);
  els.sayForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = els.sayInput.value.trim();
    if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
    bargeIn();
    ws.send(JSON.stringify({ type: 'text', text }));
    els.sayInput.value = '';
  });
  els.vendorView.addEventListener('change', () => {
    document.body.classList.toggle('vendor-on', els.vendorView.checked);
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'vendor_view', on: els.vendorView.checked }));
  });
})();
