const API = '/api/clients';
const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const els = {
  dbWarning: document.getElementById('dbWarning'),
  clientSel: document.getElementById('clientSel'),
  newClientBtn: document.getElementById('newClientBtn'),
  newClientForm: document.getElementById('newClientForm'),
  newBizName: document.getElementById('newBizName'),
  newIndustry: document.getElementById('newIndustry'),
  cancelNewClientBtn: document.getElementById('cancelNewClientBtn'),
  pickerHint: document.getElementById('pickerHint'),
  clientArea: document.getElementById('clientArea'),
  tabs: document.querySelectorAll('.tab'),
  configForm: document.getElementById('configForm'),
  cfgGreeting: document.getElementById('cfgGreeting'),
  cfgPersona: document.getElementById('cfgPersona'),
  cfgLanguage: document.getElementById('cfgLanguage'),
  cfgOpen: document.getElementById('cfgOpen'),
  cfgClose: document.getElementById('cfgClose'),
  cfgSlotMin: document.getElementById('cfgSlotMin'),
  cfgDays: document.getElementById('cfgDays'),
  cfgEscalation: document.getElementById('cfgEscalation'),
  addFaqBtn: document.getElementById('addFaqBtn'),
  faqList: document.getElementById('faqList'),
  saveStatus: document.getElementById('saveStatus'),
  callsList: document.getElementById('callsList'),
  bookingsBody: document.getElementById('bookingsBody'),
  bookingsEmpty: document.getElementById('bookingsEmpty'),
};

let currentClientId = null;

/* ---------- fetch helpers ---------- */

async function api(path, opts) {
  const res = await fetch(API + path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  els.dbWarning.hidden = res.status !== 503;
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `request failed (${res.status})`);
  return res.status === 204 ? null : res.json();
}

/* ---------- client list / selection ---------- */

async function loadClients(selectId) {
  const clients = await api('');
  els.clientSel.innerHTML = '<option value="">— select a business —</option>';
  for (const c of clients) {
    const opt = document.createElement('option');
    opt.value = c._id;
    opt.textContent = c.businessName + (c.industry ? ` (${c.industry})` : '');
    els.clientSel.appendChild(opt);
  }
  if (selectId) {
    els.clientSel.value = selectId;
    await selectClient(selectId);
  }
}

async function selectClient(id) {
  currentClientId = id || null;
  if (!currentClientId) {
    els.clientArea.hidden = true;
    els.pickerHint.hidden = false;
    return;
  }
  const client = await api(`/${currentClientId}`);
  populateConfigForm(client.config || {});
  els.pickerHint.hidden = true;
  els.clientArea.hidden = false;
  await Promise.all([loadCalls(), loadBookings()]);
}

/* ---------- config form ---------- */

function populateConfigForm(cfg) {
  els.cfgGreeting.value = cfg.greeting || '';
  els.cfgPersona.value = cfg.voicePersona || '';
  els.cfgLanguage.value = cfg.language || '';
  els.cfgOpen.value = cfg.businessHours?.open || '09:00';
  els.cfgClose.value = cfg.businessHours?.close || '18:00';
  els.cfgSlotMin.value = cfg.slotDurationMinutes ?? 30;
  els.cfgEscalation.value = (cfg.escalationKeywords || []).join(', ');

  const activeDays = new Set(cfg.businessHours?.days ?? [1, 2, 3, 4, 5]);
  els.cfgDays.innerHTML = '';
  DAY_LABELS.forEach((label, i) => {
    const wrap = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = String(i);
    box.checked = activeDays.has(i);
    wrap.appendChild(box);
    wrap.appendChild(document.createTextNode(label));
    els.cfgDays.appendChild(wrap);
  });

  els.faqList.innerHTML = '';
  for (const faq of cfg.faqKnowledgeBase || []) addFaqRow(faq.question, faq.answer);
}

function addFaqRow(question = '', answer = '') {
  const row = document.createElement('div');
  row.className = 'faq-row';
  row.innerHTML = `
    <label class="field">Question<input type="text" class="faq-q" value="${escapeAttr(question)}" /></label>
    <label class="field">Answer<input type="text" class="faq-a" value="${escapeAttr(answer)}" /></label>
    <button type="button" class="danger-ghost">Remove</button>
  `;
  row.querySelector('button').addEventListener('click', () => row.remove());
  els.faqList.appendChild(row);
}

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function readConfigForm() {
  const days = [...els.cfgDays.querySelectorAll('input:checked')].map((el) => Number(el.value));
  const faqKnowledgeBase = [...els.faqList.querySelectorAll('.faq-row')]
    .map((row) => ({
      question: row.querySelector('.faq-q').value.trim(),
      answer: row.querySelector('.faq-a').value.trim(),
    }))
    .filter((f) => f.question && f.answer);
  const escalationKeywords = els.cfgEscalation.value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    greeting: els.cfgGreeting.value.trim(),
    voicePersona: els.cfgPersona.value.trim(),
    language: els.cfgLanguage.value.trim(),
    businessHours: { open: els.cfgOpen.value, close: els.cfgClose.value, days },
    slotDurationMinutes: Number(els.cfgSlotMin.value) || 30,
    escalationKeywords,
    faqKnowledgeBase,
  };
}

async function saveConfig(ev) {
  ev.preventDefault();
  if (!currentClientId) return;
  try {
    await api(`/${currentClientId}/config`, { method: 'PATCH', body: JSON.stringify(readConfigForm()) });
    flashSaveStatus('Saved', false);
    await loadClients(currentClientId); // refresh dropdown label + re-sync form from server
  } catch (err) {
    flashSaveStatus(err.message, true);
  }
}

function flashSaveStatus(msg, isErr) {
  els.saveStatus.textContent = msg;
  els.saveStatus.classList.toggle('err', isErr);
  els.saveStatus.classList.add('show');
  setTimeout(() => els.saveStatus.classList.remove('show'), 2200);
}

/* ---------- calls tab ---------- */

async function loadCalls() {
  const calls = await api(`/${currentClientId}/calls`);
  els.callsList.innerHTML = '';
  if (!calls.length) {
    els.callsList.innerHTML = '<p class="dim">No calls yet.</p>';
    return;
  }
  for (const call of calls) {
    const row = document.createElement('div');
    row.className = 'call-row';
    const started = new Date(call.startedAt).toLocaleString();
    row.innerHTML = `
      <div class="call-head">
        <span>${started} · ${call.transcript.length} turns</span>
        <span class="outcome ${call.outcome}">${call.outcome.replace('_', ' ')}</span>
      </div>
      <div class="transcript"></div>
    `;
    const transcriptEl = row.querySelector('.transcript');
    for (const turn of call.transcript) {
      const t = document.createElement('div');
      t.className = `turn ${turn.speaker}`;
      t.innerHTML = `<span class="who">${turn.speaker}</span>${escapeAttr(turn.text)}`;
      transcriptEl.appendChild(t);
    }
    row.querySelector('.call-head').addEventListener('click', () => transcriptEl.classList.toggle('open'));
    els.callsList.appendChild(row);
  }
}

/* ---------- bookings tab ---------- */

async function loadBookings() {
  const bookings = await api(`/${currentClientId}/bookings`);
  els.bookingsBody.innerHTML = '';
  els.bookingsEmpty.hidden = bookings.length > 0;
  for (const b of bookings) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeAttr(b.customerName)}</td>
      <td>${escapeAttr(b.customerPhone || '—')}</td>
      <td>${new Date(b.slotTime).toLocaleString()}</td>
      <td>${b.status}</td>
    `;
    els.bookingsBody.appendChild(tr);
  }
}

/* ---------- wiring ---------- */

els.clientSel.addEventListener('change', () => selectClient(els.clientSel.value));

els.newClientBtn.addEventListener('click', () => {
  els.newClientForm.hidden = false;
  els.newClientBtn.hidden = true;
});
els.cancelNewClientBtn.addEventListener('click', () => {
  els.newClientForm.hidden = true;
  els.newClientBtn.hidden = false;
  els.newClientForm.reset();
});
els.newClientForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const businessName = els.newBizName.value.trim();
  if (!businessName) return;
  const industry = els.newIndustry.value.trim();
  const client = await api('', { method: 'POST', body: JSON.stringify({ businessName, industry }) });
  els.newClientForm.hidden = true;
  els.newClientBtn.hidden = false;
  els.newClientForm.reset();
  await loadClients(client._id);
});

els.tabs.forEach((tab) =>
  tab.addEventListener('click', () => {
    els.tabs.forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');
  }),
);

els.addFaqBtn.addEventListener('click', () => addFaqRow());
els.configForm.addEventListener('submit', saveConfig);

loadClients().catch((err) => flashSaveStatus(err.message, true));
