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
  };

  let ws = null;
  let vad = null;
  let pendingAudio = null;      // metadata for the next binary frame
  let queue = [];               // [{url, turn}]
  let playing = null;
  let droppedTurn = null;       // audio for this turn is stale after a barge-in
  let lastAgentBubble = null;
  let lastAgentTurn = null;

  const rupees = (v) => (v === null || v === undefined ? '-' : '₹' + (Number.isInteger(v) ? v : v.toFixed(2)));
  const setStatus = (text, cls = '') => { els.status.textContent = text; els.status.className = 'status-pill ' + cls; };

  function addMsg(role, text, extra = {}) {
    els.logEmpty.hidden = true;
    const div = document.createElement('div');
    div.className = `msg ${role}` + (extra.guarded ? ' guarded' : '');
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = role === 'user' ? `you${extra.lang ? ' · ' + extra.lang : ''}` : role === 'agent' ? 'Riya' : '';
    const body = document.createElement('span');
    body.textContent = text;
    if (role !== 'system') div.appendChild(tag);
    div.appendChild(body);
    els.log.appendChild(div);
    els.log.scrollTop = els.log.scrollHeight;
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
    els.phase.textContent = snap.phase === 'collecting' ? 'collecting details' : snap.phase === 'done' ? 'closed' : '';
    const items = snap.items || [];
    els.cartBody.innerHTML = '';
    if (!items.length) {
      els.cartBody.innerHTML = '<tr><td colspan="5" class="muted">Empty</td></tr>';
    }
    items.forEach((it) => {
      const tr = document.createElement('tr');
      const cells = [it.name, it.qty, it.tier, rupees(it.accepted_price ?? it.ask), vendor && it.floor !== undefined ? rupees(it.floor) : '-'];
      cells.forEach((c, i) => {
        const td = document.createElement('td');
        td.textContent = c;
        if (i === 1 || i === 3) td.className = 'num';
        if (i === 4) td.className = 'vendor floor';
        tr.appendChild(td);
      });
      els.cartBody.appendChild(tr);
    });
    els.cartTotal.textContent = rupees(snap.cart_total || 0);
    els.dealTotal.textContent = snap.deal_total ? `· deal ${rupees(snap.deal_total)}` : '';

    els.ladders.innerHTML = '';
    items.filter((it) => it.ladder).forEach((it) => {
      const wrap = document.createElement('div');
      wrap.className = 'ladder';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = `${it.name} · ${it.tier}`;
      wrap.appendChild(name);
      it.ladder.forEach((step) => {
        const chip = document.createElement('span');
        chip.className = 'chip' + (step === it.ask ? ' current' : step > it.ask ? ' used' : '') + (step === it.floor ? ' floor' : '');
        chip.textContent = rupees(step);
        wrap.appendChild(chip);
      });
      els.ladders.appendChild(wrap);
    });
    if (!els.ladders.children.length) els.ladders.textContent = vendor ? 'No items yet.' : 'Turn on vendor view.';

    const d = snap.last_decision;
    if (d) {
      const approved = Object.values(d.approved || {}).map(rupees).join(', ') || 'none';
      els.decision.textContent = `${d.action} · approved ${approved}${d.upsell ? ` · upsell ${d.upsell.qty} pcs @ ${rupees(d.upsell.price)}` : ''} · ${d.reason}`;
      els.decision.classList.remove('muted');
    }
    const lat = msg.latency;
    if (lat) {
      els.latStt.textContent = lat.stt_ms ?? '-';
      els.latDecide.textContent = lat.decide_ms ?? '-';
      els.latLlm.textContent = lat.llm_first_token_ms ?? '-';
      els.latAudio.textContent = lat.first_audio_ms ?? '-';
    }
    els.guardCount.textContent = msg.guard_triggers ?? 0;
    if (msg.customer) {
      const c = msg.customer;
      els.customerCard.hidden = false;
      els.customerText.textContent = [c.name, c.shop_name, c.city, c.phone].filter(Boolean).join(' · ') +
        (c.total_calls ? ` · ${c.total_calls} past calls` : '');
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
        setStatus('live', 'live');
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
        addMsg('system', `Call ended: ${msg.outcome.replace('_', ' ')}.`);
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
    setStatus('idle', 'idle');
  }

  els.call.addEventListener('click', startCall);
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
