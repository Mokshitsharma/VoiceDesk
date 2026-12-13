const API = '/api/clients';
const KEY_STORAGE = 'voicedesk_client_api_key';

let apiKey = localStorage.getItem(KEY_STORAGE) || '';

const $ = (id) => document.getElementById(id);
const els = {
  dbWarning: $('dbWarning'),
  authGate: $('authGate'),
  authForm: $('authForm'),
  authToken: $('authToken'),
  authError: $('authError'),
  mainArea: $('mainArea'),
  bizName: $('bizName'),
  bizIndustry: $('bizIndustry'),
  signOutBtn: $('signOutBtn'),
  tabs: document.querySelectorAll('.tab'),
  productsForm: $('productsForm'),
  productsBody: $('productsBody'),
  addProductBtn: $('addProductBtn'),
  productsStatus: $('productsStatus'),
  configForm: $('configForm'),
  cfgMaxRounds: $('cfgMaxRounds'),
  cfgStyle: $('cfgStyle'),
  cfgOpening: $('cfgOpening'),
  cfgFinal: $('cfgFinal'),
  cfgGreeting: $('cfgGreeting'),
  cfgPersona: $('cfgPersona'),
  cfgLanguage: $('cfgLanguage'),
  cfgEscalation: $('cfgEscalation'),
  addFaqBtn: $('addFaqBtn'),
  faqList: $('faqList'),
  saveStatus: $('saveStatus'),
  leadsTab: $('leadsTab'),
  leadsBody: $('leadsBody'),
  leadsEmpty: $('leadsEmpty'),
  ordersBody: $('ordersBody'),
  ordersEmpty: $('ordersEmpty'),
  dealsBody: $('dealsBody'),
  dealsEmpty: $('dealsEmpty'),
  customersBody: $('customersBody'),
  customersEmpty: $('customersEmpty'),
  callsList: $('callsList'),
};

/* ---------- fetch helpers ---------- */

async function api(path, opts) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['x-api-key'] = apiKey;
  const res = await fetch(API + path, { headers, ...opts });
  els.dbWarning.hidden = res.status !== 503;
  if (res.status === 401) {
    apiKey = '';
    localStorage.removeItem(KEY_STORAGE);
    showAuthGate(true);
    throw new Error('unauthorized');
  }
  if (res.status === 429) throw new Error('rate limited — please wait a moment and try again');
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `request failed (${res.status})`);
  return res.status === 204 ? null : res.json();
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;');
}
const rupees = (v) => (v == null ? '—' : `₹${Number(v).toLocaleString('en-IN')}`);

function flash(el, msg, isErr) {
  el.textContent = msg;
  el.classList.toggle('err', isErr);
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), isErr ? 5000 : 2200);
}

/* ---------- API key gate ---------- */

function showAuthGate(withError) {
  els.authGate.hidden = false;
  els.mainArea.hidden = true;
  els.authError.hidden = !withError;
  els.authToken.value = '';
  els.authToken.focus();
}

async function unlock() {
  els.authGate.hidden = true;
  els.mainArea.hidden = false;
  try {
    const client = await api('/me');
    els.bizName.textContent = client.businessName;
    els.bizIndustry.textContent = [client.industry, client.isPublicDemo ? 'public demo business' : ''].filter(Boolean).join(' · ');
    populateProducts(client.config?.products || []);
    populateConfig(client.config || {});
    await Promise.all([loadOrders(), loadLeads(), loadDeals(), loadCustomers(), loadCalls()]);
  } catch (err) {
    if (els.authGate.hidden) flash(els.saveStatus, err.message, true);
  }
}

els.authForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  apiKey = els.authToken.value.trim();
  localStorage.setItem(KEY_STORAGE, apiKey);
  unlock();
});

els.signOutBtn.addEventListener('click', () => {
  apiKey = '';
  localStorage.removeItem(KEY_STORAGE);
  showAuthGate(false);
});

/* ---------- products ---------- */

const tiersToText = (tiers) => (tiers || []).map((t) => `${t.minQty}@${t.pricePerUnit}`).join(', ');
function textToTiers(text) {
  return String(text)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [q, p] = s.split('@').map((x) => Number(x.trim()));
      return { minQty: q, pricePerUnit: p };
    });
}

function addProductRow(p = {}) {
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td><input class="sku" data-k="sku" required value="${esc(p.sku)}" /></td>
    <td><input data-k="name" required value="${esc(p.name)}" /></td>
    <td><input data-k="aliases" value="${esc((p.aliases || []).join(', '))}" placeholder="chawal, चावल" /></td>
    <td><input class="num" data-k="unit" required value="${esc(p.unit)}" placeholder="bori" /></td>
    <td><input class="num" data-k="mrp" type="number" min="0" step="0.5" value="${esc(p.mrp ?? '')}" /></td>
    <td><input class="num" data-k="sellingPrice" type="number" min="0" step="0.5" required value="${esc(p.sellingPrice ?? '')}" /></td>
    <td><input class="num" data-k="costPrice" type="number" min="0" step="0.5" required value="${esc(p.costPrice ?? '')}" /></td>
    <td><input class="num" data-k="floorPrice" type="number" min="0" step="0.5" required value="${esc(p.floorPrice ?? '')}" /></td>
    <td><input class="tiers" data-k="bulkTiers" value="${esc(tiersToText(p.bulkTiers))}" placeholder="10@2300" /></td>
    <td><button type="button" class="danger-ghost">Delete</button></td>
  `;
  tr.querySelector('button').addEventListener('click', () => tr.remove());
  els.productsBody.appendChild(tr);
  return tr;
}

function populateProducts(products) {
  els.productsBody.innerHTML = '';
  for (const p of products) addProductRow(p);
}

function readProducts() {
  return [...els.productsBody.querySelectorAll('tr')].map((tr) => {
    const v = (k) => tr.querySelector(`[data-k="${k}"]`).value.trim();
    const n = (k) => (v(k) === '' ? undefined : Number(v(k)));
    return {
      sku: v('sku'),
      name: v('name'),
      aliases: v('aliases').split(',').map((s) => s.trim()).filter(Boolean),
      unit: v('unit'),
      mrp: n('mrp') ?? 0,
      sellingPrice: n('sellingPrice'),
      costPrice: n('costPrice'),
      floorPrice: n('floorPrice'),
      bulkTiers: textToTiers(v('bulkTiers')),
    };
  });
}

els.addProductBtn.addEventListener('click', () => addProductRow().querySelector('input').focus());
els.productsForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const client = await api('/me/config', { method: 'PATCH', body: JSON.stringify({ products: readProducts() }) });
    populateProducts(client.config.products);
    flash(els.productsStatus, 'Saved', false);
  } catch (err) {
    flash(els.productsStatus, err.message, true);
  }
});

/* ---------- negotiation + voice config ---------- */

function populateConfig(cfg) {
  const n = cfg.negotiation || {};
  els.cfgMaxRounds.value = n.maxRounds ?? 4;
  els.cfgStyle.value = n.concessionStyle || 'normal';
  els.cfgOpening.value = n.openingMarginPct ?? 0;
  els.cfgFinal.value = String(n.allowFinalOffer !== false);
  els.cfgGreeting.value = cfg.greeting || '';
  els.cfgPersona.value = cfg.voicePersona || '';
  els.cfgLanguage.value = ['hinglish', 'hi', 'en'].includes(cfg.language) ? cfg.language : 'hinglish';
  els.cfgEscalation.value = (cfg.escalationKeywords || []).join(', ');
  els.faqList.innerHTML = '';
  for (const faq of cfg.faqKnowledgeBase || []) addFaqRow(faq.question, faq.answer);
}

function addFaqRow(question = '', answer = '') {
  const row = document.createElement('div');
  row.className = 'faq-row';
  row.innerHTML = `
    <label class="field">Question<input type="text" class="faq-q" value="${esc(question)}" /></label>
    <label class="field">Answer<input type="text" class="faq-a" value="${esc(answer)}" /></label>
    <button type="button" class="danger-ghost">Remove</button>
  `;
  row.querySelector('button').addEventListener('click', () => row.remove());
  els.faqList.appendChild(row);
}

function readConfig() {
  return {
    negotiation: {
      maxRounds: Number(els.cfgMaxRounds.value) || 4,
      concessionStyle: els.cfgStyle.value,
      openingMarginPct: Number(els.cfgOpening.value) || 0,
      allowFinalOffer: els.cfgFinal.value === 'true',
    },
    greeting: els.cfgGreeting.value.trim(),
    voicePersona: els.cfgPersona.value.trim(),
    language: els.cfgLanguage.value,
    escalationKeywords: els.cfgEscalation.value.split(',').map((s) => s.trim()).filter(Boolean),
    faqKnowledgeBase: [...els.faqList.querySelectorAll('.faq-row')]
      .map((row) => ({ question: row.querySelector('.faq-q').value.trim(), answer: row.querySelector('.faq-a').value.trim() }))
      .filter((f) => f.question && f.answer),
  };
}

els.addFaqBtn.addEventListener('click', () => addFaqRow());
els.configForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const client = await api('/me/config', { method: 'PATCH', body: JSON.stringify(readConfig()) });
    populateConfig(client.config);
    flash(els.saveStatus, 'Saved', false);
  } catch (err) {
    flash(els.saveStatus, err.message, true);
  }
});

/* ---------- demo visitors (public demo business only) ---------- */

const ROLE_LABEL = { recruiter: 'Recruiter', founder: 'CEO / founder', business_owner: 'Runs a business', other: 'Other' };
const today = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

async function loadLeads() {
  let leads;
  try {
    leads = await api('/me/leads');
  } catch {
    els.leadsTab.hidden = true; // not the demo business
    return;
  }
  els.leadsTab.hidden = false;
  els.leadsBody.innerHTML = '';
  els.leadsEmpty.hidden = leads.length > 0;
  for (const l of leads) {
    const tr = document.createElement('tr');
    const todayCalls = l.callsDay === today() ? l.callsToday : 0;
    tr.innerHTML = `
      <td>${esc(new Date(l.createdAt).toLocaleString())}</td>
      <td>${esc(l.name)}</td>
      <td class="money">${esc(l.phone || '—')}</td>
      <td>${esc(l.email)}</td>
      <td>${esc(ROLE_LABEL[l.role] || l.role)}</td>
      <td>${esc(l.company || '—')}</td>
      <td class="money">${esc(l.calls || 0)} (${esc(todayCalls)})</td>
      <td>${esc((l.shopsTried || []).join(', ') || '—')}</td>
      <td>${esc(l.lastCallAt ? new Date(l.lastCallAt).toLocaleString() : '—')}</td>
    `;
    els.leadsBody.appendChild(tr);
  }
}

/* ---------- orders ---------- */

const ORDER_STATUSES = ['confirmed', 'done', 'cancelled'];

async function loadOrders() {
  const orders = await api('/me/orders');
  els.ordersBody.innerHTML = '';
  els.ordersEmpty.hidden = orders.length > 0;
  for (const o of orders) {
    const tr = document.createElement('tr');
    const items = (o.items || []).map((it) => `${esc(it.productName)}: ${esc(it.qty)} ${esc(it.unit || '')} × ${rupees(it.price)}`).join('<br>');
    const options = ORDER_STATUSES.map((s) => `<option value="${s}"${s === o.status ? ' selected' : ''}>${s}</option>`).join('');
    tr.innerHTML = `
      <td>${esc(new Date(o.createdAt).toLocaleString())}</td>
      <td>${esc(o.customerName || '—')}</td>
      <td class="money">${esc(o.phone || '—')}</td>
      <td>${items}</td>
      <td class="money">${rupees(o.total)}</td>
      <td><select class="order-status" aria-label="Order status">${options}</select></td>
    `;
    const sel = tr.querySelector('.order-status');
    sel.addEventListener('change', async () => {
      try {
        await api(`/me/orders/${encodeURIComponent(o._id)}`, { method: 'PATCH', body: JSON.stringify({ status: sel.value }) });
        sel.title = '';
      } catch (err) {
        sel.title = err.message;
      }
    });
    els.ordersBody.appendChild(tr);
  }
}

/* ---------- deals ---------- */

async function loadDeals() {
  const deals = await api('/me/deals');
  els.dealsBody.innerHTML = '';
  els.dealsEmpty.hidden = deals.length > 0;
  for (const d of deals) {
    const tr = document.createElement('tr');
    const cls = d.marginAboveFloor > 0 ? 'margin-ok' : 'margin-low';
    tr.innerHTML = `
      <td>${esc(new Date(d.createdAt).toLocaleString())}</td>
      <td>${esc(d.productName)}</td>
      <td class="money">${esc(d.qty)} ${esc(d.unit || '')}</td>
      <td class="money">${rupees(d.finalPrice)}</td>
      <td class="money">${rupees(d.floorPrice)}</td>
      <td class="money ${cls}">${rupees(d.marginAboveFloor)} (${esc(d.marginAboveFloorPct ?? '—')}%)</td>
      <td class="money">${esc(d.rounds)}</td>
      <td>${esc(d.customerName || '—')}</td>
      <td><span class="outcome ${esc(d.outcome)}">${esc(d.outcome)}</span></td>
    `;
    els.dealsBody.appendChild(tr);
  }
}

/* ---------- customers ---------- */

async function loadCustomers() {
  const customers = await api('/me/customers');
  els.customersBody.innerHTML = '';
  els.customersEmpty.hidden = customers.length > 0;
  for (const c of customers) {
    const tr = document.createElement('tr');
    const last = (c.lastPurchases || [])
      .slice(-3)
      .reverse()
      .map((p) => `${p.qty} ${p.unit || ''} ${p.productName} @ ${rupees(p.price)}`)
      .join('; ');
    tr.innerHTML = `
      <td>${esc(c.name || '—')}</td>
      <td class="money">${esc(c.phone || '—')}</td>
      <td class="money">${esc(c.typicalQty ?? '—')}</td>
      <td>${esc(last || '—')}</td>
      <td><input type="text" class="notes" value="${esc(c.notes)}" placeholder="add a note" /></td>
    `;
    const notes = tr.querySelector('.notes');
    notes.addEventListener('change', async () => {
      try {
        await api(`/me/customers/${encodeURIComponent(c._id)}`, { method: 'PATCH', body: JSON.stringify({ notes: notes.value }) });
      } catch (err) {
        notes.title = err.message;
      }
    });
    els.customersBody.appendChild(tr);
  }
}

/* ---------- calls ---------- */

async function loadCalls() {
  const calls = await api('/me/calls');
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
        <span>${esc(started)} · ${call.transcript.length} turns${call.durationSec != null ? ` · ${esc(call.durationSec)}s` : ''}${call.isPublicDemo ? ' · public demo' : ''}</span>
        <span class="outcome ${esc(call.outcome)}">${esc(call.outcome.replace('_', ' '))}</span>
      </div>
      <div class="transcript"></div>
    `;
    const transcriptEl = row.querySelector('.transcript');
    for (const turn of call.transcript) {
      const t = document.createElement('div');
      t.className = `turn ${esc(turn.speaker)}`;
      t.innerHTML = `<span class="who">${esc(turn.speaker)}</span>${esc(turn.text)}`;
      transcriptEl.appendChild(t);
    }
    if (call.timings?.length) {
      const ms = (v) => (v == null ? '–' : `${Math.round(v)} ms`);
      const t = document.createElement('div');
      t.className = 'turn timings';
      t.innerHTML =
        '<span class="who">timings</span>' +
        call.timings
          .map((x) => `${x.intent}: stt ${ms(x.sttMs)}, llm first token ${ms(x.llmMs)}, first sentence ${ms(x.firstSentenceMs)}, speech start ${ms(x.ttsMs)}, total ${ms(x.totalMs)}`)
          .map(esc)
          .join('<br>');
      transcriptEl.appendChild(t);
    }
    row.querySelector('.call-head').addEventListener('click', () => transcriptEl.classList.toggle('open'));
    els.callsList.appendChild(row);
  }
}

/* ---------- wiring ---------- */

els.tabs.forEach((tab) =>
  tab.addEventListener('click', () => {
    els.tabs.forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    tab.classList.add('active');
    $(`tab-${tab.dataset.tab}`).classList.add('active');
  }),
);

if (apiKey) unlock();
else showAuthGate(false);
