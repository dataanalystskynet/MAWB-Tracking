/* =====================================================================
   SKYNET WORLDWIDE EXPRESS — Flight & MAWB Tracking Management System
   Frontend logic (talks to the Google Apps Script Web App in Code.gs)
   ===================================================================== */
'use strict';

/* ---------------------------------------------------------------------
   CONFIG — paste your deployed Web App URL here (ends with /exec)
   --------------------------------------------------------------------- */
const CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbyedJ8DzCw-vlcDr5kHBzwtpJi-IW0SbLFCJu-qSKPtOURseKo-WFxigBlcmH0JZ4ut8w/exec',
  TIMEOUT_MS: 30000,        // network timeout per request
  DUP_CHECK_DELAY: 650,     // ms after typing stops before MAWB duplicate check
  SEARCH_DELAY: 450,        // ms debounce for history search
  AUTO_REFRESH_MS: 5000,    // LIVE: re-read the Google Sheet every 5 seconds (only redraws when data changed)
  // LIVE READ: stats, history and the duplicate check read the sheet directly from
  // Google's CSV export (~1 s, sheet is shared "Anyone with the link – Viewer").
  // Apps Script is used only to SUBMIT a new MAWB. Set false to read via Apps Script.
  LIVE_READ_CSV: true,
  SPREADSHEET_ID: '1rWzSKMDgVVw5oTzHWPXJI4Kz6vioGanmeN8BsFfCuyo',
  SHEET_GID: 1591422968      // "Flight Data" tab
};

const STATUSES = [   // A → Z (same order as the dashboard)
  { name: 'Accepted',  color: '#2563EB' },
  { name: 'Arrived',   color: '#8B3FD9' },
  { name: 'Delivered', color: '#16A34A' },
  { name: 'Departed',  color: '#EA7A0C' },
  { name: 'Manifest',  color: '#0891B2' },
  { name: 'Off Load',  color: '#DC2626', cls: 'offload' },
  { name: 'Pending',   color: '#CA9A04' },
  { name: 'Transit',   color: '#4F46E5' }
];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DUPLICATE_MESSAGE = 'WARNING! This MAWB Number already exists in the database.';
const SUCCESS_MESSAGE = 'Congratulations! Your Flight & MAWB Data has been successfully submitted to Google Sheets.';

const FIELD_LABELS = {
  fullDate: 'Full Date', sector: 'Sector', flight: 'Flight', mawb: 'MAWB No.',
  finalBags: 'Final Bags', finalWeight: 'Final Weight', depDate: 'Departure Date', depTime: 'Departure Time',
  arrDate: 'Arrival Date', arrTime: 'Arrival Time', status: 'Status', remarks: 'Remarks'
};

/* ---------------------------------------------------------------------
   Helpers
   --------------------------------------------------------------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const pad2 = n => String(n).padStart(2, '0');

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Ignore spaces, hyphens and letter case — must match normalizeMAWB_() in Code.gs */
function normalizeMAWB(v) {
  return String(v == null ? '' : v).replace(/[\s ​-‍﻿\-‐-―]/g, '').toUpperCase();
}

/** 'YYYY-MM-DD' → 'DD-MMM-YY' */
function isoToDisplay(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  return m ? `${m[3]}-${MONTHS[+m[2] - 1]}-${m[1].slice(-2)}` : '';
}
function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function fmtNumber(n, decimals = 0) {
  return Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}
function statusInfo(name) {
  const k = String(name || '').replace(/\s+/g, '').toLowerCase();   // "Offload" = "Off Load"
  return STATUSES.find(s => s.name.replace(/\s+/g, '').toLowerCase() === k) || null;
}
function statusBadge(name) {
  const s = statusInfo(name);
  const cls = s ? (s.cls || s.name.toLowerCase()) : 'unknown';
  return name ? `<span class="badge badge-${cls}">${esc(s ? s.name : name)}</span>` : '<span class="muted">—</span>';
}
function isApiConfigured() {
  return CONFIG.LIVE_READ_CSV || /^https:\/\/script\.google(usercontent)?\.com\/.+/.test(CONFIG.API_URL);
}
function canSubmit() {
  return /^https:\/\/script\.google(usercontent)?\.com\/.+/.test(CONFIG.API_URL);
}
function friendlyError(err) {
  if (!err) return 'Unknown error.';
  if (err.timeout) return 'The server did not respond in time. Your entry may or may not have been saved — refresh the history before retrying.';
  if (err.message === 'Failed to fetch' || err.name === 'TypeError') return 'Cannot reach Google Apps Script. Check your internet connection and the Web App URL / access ("Anyone").';
  return err.message || String(err);
}

/* ---------------------------------------------------------------------
   API layer
   --------------------------------------------------------------------- */
async function request(url, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONFIG.TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, redirect: 'follow', signal: ctrl.signal });
    if (!res.ok) throw new Error(`Server returned HTTP ${res.status}.`);
    const text = await res.text();
    try { return JSON.parse(text); }
    catch { throw new Error('Unexpected response from server. Make sure the Web App is deployed with access "Anyone" and the URL ends with /exec.'); }
  } catch (err) {
    if (err.name === 'AbortError') { const e = new Error('Request timed out.'); e.timeout = true; throw e; }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------------------------------------------------------------
   LIVE sheet reader — reads "Flight Data" straight from Google Sheets
   (same answers as the Apps Script GET actions, computed in the browser)
   --------------------------------------------------------------------- */
const sheetLive = {
  cache: null, at: 0, pending: null,
  parseCsv(text) {
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (c !== '\r') cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows;
  },
  async load(maxAgeMs = 2500) {
    if (this.cache && Date.now() - this.at < maxAgeMs) return this.cache;
    if (this.pending) return this.pending;
    const url = `https://docs.google.com/spreadsheets/d/${CONFIG.SPREADSHEET_ID}/export?format=csv&gid=${CONFIG.SHEET_GID}&_=${Date.now()}`;
    this.pending = (async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 20000);
      try {
        let text = null;
        const pre = window.__sheetPrefetch;   // request started by index.html
        if (pre) { window.__sheetPrefetch = null; if (Date.now() - pre.at < 15000) text = await pre.p; }
        if (text == null) {
          const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
          text = await res.text();
          if (!res.ok) throw new Error('Google Sheet is not publicly readable.');
        }
        if (/^\s*</.test(text)) throw new Error('Google Sheet is not publicly readable.');
        const rows = this.parseCsv(text);
        const records = [];
        for (let i = 1; i < rows.length; i++) {
          const r = rows[i];
          if (!r || r.every(c => String(c).trim() === '')) continue;
          const g = k => (r[k] == null ? '' : String(r[k]).trim());
          records.push({ row: i + 1, fullDate: g(0), sector: g(1), flight: g(2), mawb: g(3), finalBags: g(4), finalWeight: g(5),
            depDate: g(6), depTime: g(7), arrDate: g(8), arrTime: g(9), status: g(10), remarks: g(11) });
        }
        this.cache = { records, text }; this.at = Date.now();
        return this.cache;
      } finally { clearTimeout(t); this.pending = null; }
    })();
    return this.pending;
  },
  canonStatus(s) {
    const k = String(s || '').replace(/\s+/g, '').toLowerCase();
    const hit = STATUSES.find(x => x.name.replace(/\s+/g, '').toLowerCase() === k);
    return hit ? hit.name : null;
  },
  num(v) { const n = parseFloat(String(v == null ? '' : v).replace(/,/g, '')); return isNaN(n) ? 0 : n; },
  stats(all) {
    let bags = 0, weight = 0; const statusCounts = {};
    STATUSES.forEach(s => { statusCounts[s.name] = 0; });
    all.forEach(r => { bags += this.num(r.finalBags); weight += this.num(r.finalWeight); const s = this.canonStatus(r.status); if (s) statusCounts[s]++; });
    return { totalRecords: all.length, totalBags: bags, totalWeight: Math.round(weight * 100) / 100,
      pending: statusCounts.Pending, delivered: statusCounts.Delivered, inTransit: statusCounts.Transit, statusCounts };
  },
  async get(params) {
    const { records: all } = await this.load(params.action === 'bootstrap' ? 0 : 2500);
    switch (params.action) {
      case 'bootstrap': {
        const sectors = [...new Set(all.map(r => r.sector.toUpperCase()).filter(Boolean))].sort();
        return { success: true, stats: this.stats(all), latest: all.slice(-10).reverse(), sectors, total: all.length, live: true };
      }
      case 'check': {
        const norm = normalizeMAWB(params.mawb);
        if (!norm) return { success: false, message: 'MAWB Number is required.' };
        const rec = all.find(r => normalizeMAWB(r.mawb) === norm);
        return rec ? { success: true, exists: true, message: DUPLICATE_MESSAGE, record: rec } : { success: true, exists: false, message: 'MAWB Number is available.' };
      }
      case 'history': {
        const mq = normalizeMAWB(params.mawb), fq = String(params.flight || '').replace(/\s+/g, '').toUpperCase();
        const sq = String(params.sector || '').trim().toUpperCase(), stq = this.canonStatus(params.status);
        const limit = Math.min(+params.limit > 0 ? +params.limit : 10, 200);
        const m = [];
        for (let i = all.length - 1; i >= 0; i--) {
          const r = all[i];
          if (mq && normalizeMAWB(r.mawb).indexOf(mq) === -1) continue;
          if (fq && r.flight.replace(/\s+/g, '').toUpperCase().indexOf(fq) === -1) continue;
          if (sq && r.sector.toUpperCase() !== sq) continue;
          if (stq && this.canonStatus(r.status) !== stq) continue;
          m.push(r);
        }
        return { success: true, records: m.slice(0, limit), totalMatches: m.length, total: all.length };
      }
      default: throw new Error('Unknown action');
    }
  }
};

const api = {
  async get(params) {
    if (CONFIG.LIVE_READ_CSV && ['bootstrap', 'check', 'history'].includes(params.action)) {
      try { return await sheetLive.get(params); }
      catch (e) { console.warn('[live read] ' + e.message + ' → using Apps Script'); }
    }
    const qs = new URLSearchParams({ ...params, _ts: Date.now() });
    return request(`${CONFIG.API_URL}?${qs.toString()}`);
  },
  // text/plain avoids a CORS pre-flight, which Apps Script does not support
  post(body) {
    return request(CONFIG.API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body)
    });
  }
};

/* ---------------------------------------------------------------------
   State
   --------------------------------------------------------------------- */
const state = {
  submitting: false,
  latest: [],
  sectors: [],
  highlightNorm: null,
  historyReq: 0,
  mawb: { norm: '', status: 'idle', record: null, reqId: 0, dismissedNorm: null }
};

/* =====================================================================
   HEADER CLOCK
   ===================================================================== */
function startClock() {
  const clock = $('#liveClock'), date = $('#liveDate');
  const tick = () => {
    const d = new Date();
    clock.textContent = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    date.textContent = d.toLocaleDateString('en-GB', { weekday: 'long', day: '2-digit', month: 'short', year: 'numeric' });
  };
  tick();
  setInterval(tick, 1000);
}

function setConn(kind, text) {
  const el = $('#connStatus');
  el.className = `conn ${kind}`;
  $('.conn-text', el).textContent = text;
}

/* =====================================================================
   TOASTS
   ===================================================================== */
function toast(type, title, msg = '', ms = 6000) {
  const icon = type === 'success' ? 'i-check' : 'i-warn';
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.innerHTML = `<svg><use href="#${icon}"/></svg><div><strong>${esc(title)}</strong>${msg ? `<span>${esc(msg)}</span>` : ''}</div>
                  <button class="t-close" aria-label="Dismiss"><svg><use href="#i-x"/></svg></button>`;
  const close = () => { el.classList.add('out'); setTimeout(() => el.remove(), 300); };
  $('.t-close', el).addEventListener('click', close);
  $('#toastStack').appendChild(el);
  if (ms) setTimeout(close, ms);
}

/* =====================================================================
   MODALS
   ===================================================================== */
let lastFocus = null;
function openModal(id) {
  const m = document.getElementById(id);
  lastFocus = document.activeElement;
  m.hidden = false;
  document.body.classList.add('modal-open');
  const focusable = m.querySelector('#confirmSubmitBtn:not(:disabled), #dupEditBtn, [data-close]');
  if (focusable) setTimeout(() => focusable.focus(), 50);
}
function closeModal(id) {
  const m = document.getElementById(id);
  if (!m || m.hidden) return;
  m.hidden = true;
  if (!$$('.modal-backdrop').some(x => !x.hidden)) document.body.classList.remove('modal-open');
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
}
function initModals() {
  $$('.modal-backdrop').forEach(m => {
    m.addEventListener('click', e => {
      if (e.target === m || e.target.closest('[data-close]')) closeModal(m.id);
    });
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || state.submitting) return;
    const open = $$('.modal-backdrop').filter(m => !m.hidden).pop();
    if (!open) return;
    if (open.id === 'duplicateModal') state.mawb.dismissedNorm = state.mawb.norm;
    closeModal(open.id);
  });
}
function showLoader(text) { $('#loaderText').textContent = text; $('#loader').hidden = false; }
function hideLoader() { $('#loader').hidden = true; }

/* =====================================================================
   FORM CONTROLS
   ===================================================================== */
const supportsShowPicker = 'showPicker' in HTMLInputElement.prototype;

function initDateFields() {
  if (!supportsShowPicker) document.documentElement.classList.add('no-showpicker');
  $$('.date-wrap').forEach(wrap => {
    const display = $('.date-display', wrap);
    const native = $('.date-native', wrap);
    const clear = $('.clear-btn', wrap);
    const open = () => { try { native.showPicker(); } catch { native.focus(); native.click(); } };
    wrap.addEventListener('click', e => { if (!e.target.closest('.clear-btn') && supportsShowPicker) open(); });
    display.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') { e.preventDefault(); open(); }
      if ((e.key === 'Backspace' || e.key === 'Delete') && clear) { e.preventDefault(); setDate(native, ''); }
    });
    native.addEventListener('change', () => setDate(native, native.value));
    native.addEventListener('input', () => setDate(native, native.value));
    if (clear) clear.addEventListener('click', e => { e.stopPropagation(); setDate(native, ''); display.focus(); });
  });
}
function setDate(native, iso) {
  native.value = iso || '';
  const wrap = native.closest('.date-wrap');
  $('.date-display', wrap).value = isoToDisplay(native.value);
  wrap.classList.toggle('has-value', !!native.value);
  clearFieldError(native.name);
}

function initTimeFields() {
  $$('.time-input').forEach(inp => {
    inp.addEventListener('input', e => {
      let d = inp.value.replace(/\D/g, '').slice(0, 4);
      if (e.inputType && e.inputType.startsWith('delete')) { inp.value = inp.value.replace(/[^\d:]/g, ''); return; }
      if (d.length >= 1 && +d[0] > 2) d = '0' + d;             // 7 → 07
      inp.value = d.length > 2 ? `${d.slice(0, 2)}:${d.slice(2)}` : (d.length === 2 ? `${d}:` : d);
      clearFieldError(inp.name);
    });
    inp.addEventListener('blur', () => {
      const d = inp.value.replace(/\D/g, '');
      if (d.length === 3) inp.value = `0${d[0]}:${d.slice(1)}`;
      else if (d.length === 2 && inp.value.endsWith(':')) inp.value = `${d}:00`;
      else if (d.length === 1) inp.value = `0${d}:00`;
    });
  });
}

function initNumericFields() {
  const bags = $('#finalBags'), weight = $('#finalWeight');
  bags.addEventListener('input', () => { bags.value = bags.value.replace(/\D/g, '').slice(0, 5); clearFieldError('finalBags'); });
  weight.addEventListener('input', () => {
    let v = weight.value.replace(/,/g, '.').replace(/[^\d.]/g, '');
    const i = v.indexOf('.');
    if (i !== -1) v = v.slice(0, i + 1) + v.slice(i + 1).replace(/\./g, '').slice(0, 3);
    weight.value = v;
    clearFieldError('finalWeight');
  });
  ['sector', 'flight'].forEach(id => $('#' + id).addEventListener('input', () => clearFieldError(id)));
  const remarks = $('#remarks');
  remarks.addEventListener('input', () => { $('#remarksCount').textContent = remarks.value.length; });
}

/* ---------- Status searchable dropdown ---------- */
const combo = { activeIndex: -1, items: [] };
function initStatusCombo() {
  const wrap = $('#statusCombo'), input = $('#statusInput'), hidden = $('#status'), list = $('#statusList');

  const render = (filter = '') => {
    const f = filter.trim().toLowerCase();
    combo.items = STATUSES.filter(s => !f || s.name.toLowerCase().includes(f));
    combo.activeIndex = combo.items.length ? 0 : -1;
    list.innerHTML = combo.items.length
      ? combo.items.map((s, i) => `<li role="option" id="st-opt-${i}" data-value="${s.name}" aria-selected="${hidden.value === s.name}" class="${i === 0 ? 'active' : ''}"><span class="sw" style="background:${s.color}"></span>${s.name}</li>`).join('')
      : '<li class="empty">No matching status</li>';
  };
  const openList = () => { wrap.classList.add('open'); input.setAttribute('aria-expanded', 'true'); };
  const closeList = () => { wrap.classList.remove('open'); input.setAttribute('aria-expanded', 'false'); };
  const highlight = i => {
    $$('li', list).forEach((li, idx) => li.classList.toggle('active', idx === i));
    combo.activeIndex = i;
    const li = $(`#st-opt-${i}`);
    if (li) { li.scrollIntoView({ block: 'nearest' }); input.setAttribute('aria-activedescendant', li.id); }
  };

  input.addEventListener('focus', () => { render(''); openList(); input.select(); });
  input.addEventListener('click', () => { if (!wrap.classList.contains('open')) { render(''); openList(); } });
  input.addEventListener('input', () => { hidden.value = ''; updateStatusDot(); render(input.value); openList(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!wrap.classList.contains('open')) { render(input.value); openList(); } else highlight(Math.min(combo.activeIndex + 1, combo.items.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); highlight(Math.max(combo.activeIndex - 1, 0)); }
    else if (e.key === 'Enter') { if (wrap.classList.contains('open')) { e.preventDefault(); if (combo.items[combo.activeIndex]) selectStatus(combo.items[combo.activeIndex].name); closeList(); } }
    else if (e.key === 'Escape') { if (wrap.classList.contains('open')) { e.stopPropagation(); closeList(); } }
    else if (e.key === 'Tab') { if (wrap.classList.contains('open') && input.value && combo.items.length === 1) selectStatus(combo.items[0].name); closeList(); }
  });
  input.addEventListener('blur', () => setTimeout(() => {
    closeList();
    const exact = statusInfo(input.value);
    if (exact) selectStatus(exact.name); else if (!hidden.value) input.value = input.value.trim();
  }, 150));
  list.addEventListener('mousedown', e => {
    const li = e.target.closest('li[data-value]');
    if (!li) return;
    e.preventDefault();
    selectStatus(li.dataset.value);
    closeList();
  });
  $('.combo-toggle', wrap).addEventListener('click', () => {
    if (wrap.classList.contains('open')) closeList(); else { input.focus(); }
  });
}
function selectStatus(name) {
  $('#status').value = name || '';
  $('#statusInput').value = name || '';
  updateStatusDot();
  clearFieldError('status');
}
function updateStatusDot() {
  const s = statusInfo($('#status').value);
  $('#statusDot').style.background = s ? s.color : '';
}

/* =====================================================================
   MAWB LIVE DUPLICATE CHECK (frontend check #1)
   ===================================================================== */
let mawbTimer = null;
function initMawbField() {
  const input = $('#mawb');
  input.addEventListener('input', () => {
    clearFieldError('mawb');
    const norm = normalizeMAWB(input.value);
    clearTimeout(mawbTimer);
    state.mawb.reqId++;                                   // cancel any in-flight check
    state.mawb.norm = norm;
    state.mawb.record = null;
    state.mawb.status = 'idle';
    updateMawbUI();
    if (!isApiConfigured()) return;
    if (norm.length >= 8 && /^[A-Za-z0-9\- ]+$/.test(input.value.trim())) {
      mawbTimer = setTimeout(() => checkMawb({ showModal: true }).catch(() => {}), CONFIG.DUP_CHECK_DELAY);
    }
  });
  input.addEventListener('blur', () => {
    const v = input.value.trim();
    if (v !== input.value) input.value = v;
  });
}

/**
 * Checks the current MAWB value against Google Sheets.
 * Returns {exists, record} or throws on network/server error.
 */
async function checkMawb({ showModal = true, force = false } = {}) {
  const raw = $('#mawb').value.trim();
  const norm = normalizeMAWB(raw);
  if (!norm) return { exists: false };
  const id = ++state.mawb.reqId;
  clearTimeout(mawbTimer);
  state.mawb.status = 'checking';
  updateMawbUI();
  try {
    const res = await api.get({ action: 'check', mawb: raw });
    if (id !== state.mawb.reqId) return { stale: true };
    if (!res.success) throw new Error(res.message || 'Duplicate check failed.');
    state.mawb.norm = norm;
    if (res.exists) {
      state.mawb.status = 'duplicate';
      state.mawb.record = res.record;
      updateMawbUI();
      if (showModal && (force || state.mawb.dismissedNorm !== norm)) openDuplicateModal(res.record);
    } else {
      state.mawb.status = 'unique';
      state.mawb.record = null;
      updateMawbUI();
    }
    return { exists: !!res.exists, record: res.record || null };
  } catch (err) {
    if (id === state.mawb.reqId) { state.mawb.status = 'error'; updateMawbUI(); }
    throw err;
  }
}

function updateMawbUI() {
  const field = $('[data-field="mawb"]');
  const box = $('#mawbStatus');
  const st = state.mawb.status;
  field.dataset.mawb = st;
  box.className = 'mawb-status';
  if (st === 'checking') { box.classList.add('checking'); box.textContent = 'Checking Google Sheets for duplicates…'; }
  else if (st === 'unique') { box.classList.add('ok'); box.textContent = '✓ MAWB Number is available — no duplicate found.'; }
  else if (st === 'duplicate') {
    box.classList.add('dup');
    box.innerHTML = `<svg><use href="#i-warn"/></svg> Duplicate Record Found — this MAWB already exists. <button type="button" class="link-btn" id="viewDupBtn">View details</button>`;
    $('#viewDupBtn').addEventListener('click', () => openDuplicateModal(state.mawb.record));
  }
  else if (st === 'error') { box.classList.add('err'); box.textContent = 'Could not verify MAWB right now — it will be checked again on submit.'; }
  else box.textContent = '';
}

/* ---------- Duplicate warning popup ---------- */
function openDuplicateModal(rec) {
  if (!rec) return;
  closeModal('previewModal');
  const items = [
    ['MAWB Number', rec.mawb, true, true],
    ['Full Date', rec.fullDate],
    ['Sector', rec.sector],
    ['Flight', rec.flight],
    ['Final Bags', rec.finalBags !== '' ? fmtNumber(String(rec.finalBags).replace(/,/g, '')) : ''],
    ['Final Weight', rec.finalWeight !== '' ? `${fmtNumber(String(rec.finalWeight).replace(/,/g, ''), 2)} KG` : ''],
    ['Status', null, false, false, statusBadge(rec.status)]
  ];
  $('#dupGrid').innerHTML = items.map(([k, v, mono, hl, html]) =>
    `<div class="${hl ? 'hl' : ''}"><dt>${k}</dt><dd class="${mono ? 'mono' : ''}">${html || (v ? esc(v) : '<span class="empty">—</span>')}</dd></div>`
  ).join('');
  $('#dupRow').textContent = rec.row ? `(Row ${rec.row})` : '';
  $('#dupMsg').textContent = DUPLICATE_MESSAGE;
  openModal('duplicateModal');
}
function initDuplicateModal() {
  $('#dupCancelBtn').addEventListener('click', () => {
    // Cancel the submission: discard the duplicate MAWB so it cannot be submitted.
    closeModal('duplicateModal');
    closeModal('previewModal');
    const input = $('#mawb');
    input.value = '';
    state.mawb = { norm: '', status: 'idle', record: null, reqId: state.mawb.reqId + 1, dismissedNorm: null };
    updateMawbUI();
    input.focus();
    toast('warn', 'Submission cancelled', 'The duplicate MAWB Number was not saved.');
  });
  $('#dupEditBtn').addEventListener('click', () => {
    state.mawb.dismissedNorm = state.mawb.norm;
    closeModal('duplicateModal');
    const input = $('#mawb');
    setTimeout(() => { input.focus(); input.select(); }, 60);
  });
  // Closing via X / backdrop / Esc counts as "dismissed" so it doesn't pop up again for the same number
  $('#duplicateModal').addEventListener('click', e => {
    if (e.target.id === 'duplicateModal') state.mawb.dismissedNorm = state.mawb.norm;
  });
  $('#dupBadgeBtn').addEventListener('click', () => $('#dupGrid').scrollIntoView({ behavior: 'smooth', block: 'center' }));
}

/* =====================================================================
   VALIDATION
   ===================================================================== */
function getFormData() {
  return {
    fullDate: $('#fullDate').value,
    sector: $('#sector').value.trim().toUpperCase(),
    flight: $('#flight').value.trim().toUpperCase(),
    mawb: $('#mawb').value.trim(),
    finalBags: $('#finalBags').value.trim(),
    finalWeight: $('#finalWeight').value.trim(),
    depDate: $('#depDate').value,
    depTime: $('#depTime').value.trim(),
    arrDate: $('#arrDate').value,
    arrTime: $('#arrTime').value.trim(),
    status: $('#status').value || (statusInfo($('#statusInput').value) || {}).name || '',
    remarks: $('#remarks').value.trim()
  };
}

function validate(d) {
  const e = {};
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;

  if (!d.fullDate) e.fullDate = 'Please select the Full Date.';

  if (!d.sector) e.sector = 'Please select or enter a Sector.';
  else if (d.sector.length < 2 || !/^[A-Z0-9 \-\/&().,]+$/.test(d.sector)) e.sector = 'Sector may contain letters, numbers, spaces and - / & ( ) . ,';

  if (!d.flight) e.flight = 'Please enter the Flight number.';
  else if (d.flight.length < 2 || !/^[A-Z0-9 \-\/]+$/.test(d.flight)) e.flight = 'Flight may contain letters, numbers, spaces, - and /.';

  const norm = normalizeMAWB(d.mawb);
  if (!norm) e.mawb = 'Please enter the MAWB Number.';
  else if (!/^[A-Za-z0-9\- ]+$/.test(d.mawb)) e.mawb = 'MAWB may contain only letters, digits, spaces and hyphens.';
  else if (norm.length < 8 || norm.length > 20) e.mawb = 'MAWB must be 8–20 characters (excluding spaces/hyphens).';

  if (d.finalBags === '') e.finalBags = 'Please enter Final Bags.';
  else if (!/^\d+$/.test(d.finalBags)) e.finalBags = 'Final Bags must be a whole number.';

  if (d.finalWeight === '') e.finalWeight = 'Please enter Final Weight.';
  else if (!/^\d+(\.\d{1,3})?$/.test(d.finalWeight)) e.finalWeight = 'Final Weight must be a valid number (e.g. 125.50).';

  const pair = (dateKey, timeKey, label) => {
    const dv = d[dateKey], tv = d[timeKey];
    if (tv && !timeRe.test(tv)) e[timeKey] = `${label} Time must be HH:MM in 24-hour format.`;
    if (dv && !tv) e[timeKey] = `Please enter ${label} Time.`;
    if (tv && !dv) e[dateKey] = `Please select ${label} Date.`;
    return dv && timeRe.test(tv) ? new Date(`${dv}T${tv}:00`).getTime() : null;
  };
  const dep = pair('depDate', 'depTime', 'Departure');
  const arr = pair('arrDate', 'arrTime', 'Arrival');
  if (dep && arr && arr < dep) e.arrDate = 'Arrival date/time cannot be earlier than Departure date/time.';

  if (!statusInfo(d.status)) e.status = 'Please select a Status from the list.';
  if (d.remarks.length > 500) e.remarks = 'Remarks can be at most 500 characters.';

  return e;
}

function showErrors(errors) {
  $$('.field').forEach(f => {
    const key = f.dataset.field;
    const msg = errors[key] || '';
    f.classList.toggle('has-error', !!msg);
    $('.error-msg', f).textContent = msg;
  });
  const first = Object.keys(FIELD_LABELS).find(k => errors[k]);
  if (first) {
    const f = $(`[data-field="${first}"]`);
    f.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const inp = $('input:not([type=hidden]):not(.date-native), textarea', f);
    if (inp) setTimeout(() => inp.focus({ preventScroll: true }), 300);
  }
}
function clearFieldError(key) {
  const f = $(`[data-field="${key}"]`);
  if (!f) return;
  f.classList.remove('has-error');
  $('.error-msg', f).textContent = '';
}
function applyServerErrors(list) {
  const map = {};
  (list || []).forEach(x => { if (x.field && !map[x.field]) map[x.field] = x.message; });
  showErrors(map);
}

/* =====================================================================
   PREVIEW + SUBMIT
   ===================================================================== */
function renderPreview(d, errors) {
  const val = (k) => {
    const v = d[k];
    if (k === 'fullDate' || k === 'depDate' || k === 'arrDate') return isoToDisplay(v);
    if (k === 'finalWeight') return v ? `${v} KG` : '';
    return v;
  };
  $('#previewGrid').innerHTML = Object.keys(FIELD_LABELS).map(k => {
    const v = val(k);
    const content = k === 'status' && v ? statusBadge(v) : (v ? esc(v) : '<span class="empty">— not entered —</span>');
    const mono = ['mawb', 'fullDate', 'depDate', 'arrDate', 'depTime', 'arrTime'].includes(k);
    return `<div class="${k === 'remarks' ? 'full' : ''}"><dt>${FIELD_LABELS[k]}</dt><dd class="${mono ? 'mono' : ''}">${content}</dd></div>`;
  }).join('');

  const errBox = $('#previewErrors');
  const list = Object.keys(FIELD_LABELS).filter(k => errors[k]).map(k => `<li>${esc(errors[k])}</li>`);
  if (state.mawb.status === 'duplicate') list.unshift(`<li>${esc(DUPLICATE_MESSAGE)}</li>`);
  errBox.hidden = !list.length;
  errBox.innerHTML = list.length ? `Please fix the following before submitting:<ul>${list.join('')}</ul>` : '';
  $('#confirmSubmitBtn').disabled = !!list.length || !canSubmit();
}

function previewOnly() {
  const d = getFormData();
  const errors = validate(d);
  renderPreview(d, errors);
  openModal('previewModal');
}

async function handleSubmit(e) {
  e.preventDefault();
  if (state.submitting) return;

  if (!canSubmit()) {
    toast('error', 'Web App URL not configured', 'Set CONFIG.API_URL in script.js first.');
    return;
  }
  const d = getFormData();
  const errors = validate(d);
  if (Object.keys(errors).length) {
    showErrors(errors);
    toast('error', 'Please check the form', `${Object.keys(errors).length} field(s) need attention.`);
    return;
  }

  // Fresh duplicate check right before showing the confirmation preview
  setSubmitBusy(true, 'Checking MAWB…');
  try {
    const r = await checkMawb({ showModal: true, force: true });
    if (r.exists) return;                       // duplicate popup is already showing
  } catch (err) {
    toast('error', 'Could not verify MAWB Number', friendlyError(err));
    return;
  } finally {
    setSubmitBusy(false);
  }

  renderPreview(d, {});
  openModal('previewModal');
}

async function confirmSubmit() {
  if (state.submitting) return;
  const d = getFormData();
  const errors = validate(d);
  if (Object.keys(errors).length || state.mawb.status === 'duplicate') { renderPreview(d, errors); return; }

  state.submitting = true;
  setSubmitBusy(true, 'Submitting…');
  $('#confirmSubmitBtn').disabled = true;
  closeModal('previewModal');
  showLoader('Saving to Google Sheets…');

  try {
    const res = await api.post({ action: 'submit', data: d });   // backend re-checks duplicates under a lock
    hideLoader();

    if (res.success) {
      state.highlightNorm = normalizeMAWB(res.record && res.record.mawb || d.mawb);
      $('#successMeta').textContent = res.record ? `MAWB ${res.record.mawb} · Flight ${res.record.flight} · Row ${res.record.row}` : '';
      openModal('successModal');
      resetForm(true);
      clearFilters(false);
      await loadDashboard({ silent: true });
    } else if (res.code === 'DUPLICATE') {
      state.mawb.status = 'duplicate';
      state.mawb.record = res.record;
      updateMawbUI();
      openDuplicateModal(res.record);
    } else if (res.code === 'VALIDATION_ERROR') {
      applyServerErrors(res.errors);
      toast('error', 'Submission rejected', res.message, 9000);
    } else {
      toast('error', 'Submission failed', `${res.message || 'Unknown server error.'} Your data is still in the form — you can retry.`, 10000);
    }
  } catch (err) {
    hideLoader();
    toast('error', 'Submission failed', `${friendlyError(err)} Your data is still in the form.`, 12000);
  } finally {
    state.submitting = false;
    setSubmitBusy(false);
    $('#confirmSubmitBtn').disabled = false;
  }
}

function setSubmitBusy(busy, label) {
  const btn = $('#submitBtn');
  btn.disabled = busy;
  btn.classList.toggle('is-loading', busy);
  $('.btn-label', btn).textContent = busy ? (label || 'Please wait…') : 'Submit Data';
  $('#previewBtn').disabled = busy;
  $('#resetBtn').disabled = busy;
}

function resetForm(keepDate = false) {
  const prevDate = $('#fullDate').value;
  $('#flightForm').reset();
  setDate($('#fullDate'), keepDate && prevDate ? prevDate : todayISO());
  setDate($('#depDate'), '');
  setDate($('#arrDate'), '');
  selectStatus('');
  $('#remarksCount').textContent = '0';
  clearTimeout(mawbTimer);
  state.mawb = { norm: '', status: 'idle', record: null, reqId: state.mawb.reqId + 1, dismissedNorm: null };
  updateMawbUI();
  showErrors({});
}

/* =====================================================================
   DASHBOARD + HISTORY
   ===================================================================== */
async function loadDashboard({ silent = false } = {}) {
  if (!isApiConfigured()) {
    $('#configBanner').hidden = false;
    setConn('offline', 'Not configured');
    $$('.stat-value').forEach(el => { el.classList.remove('loading'); el.textContent = '—'; });
    renderTableMessage('⚙️', 'Configure the Web App URL in script.js to load records from Google Sheets.');
    return;
  }
  if (state.loading) return;
  state.loading = true;
  if (!silent) { setConn('loading', 'Syncing…'); $$('.stat-value').forEach(el => el.classList.add('loading')); renderSkeleton(); }
  const btn = $('#refreshBtn');
  btn.disabled = true;
  const syncedLabel = () => `Live · synced ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  try {
    const res = await api.get({ action: 'bootstrap' });
    if (!res.success) throw new Error(res.message || 'Could not load data.');
    // background refresh: redraw only when the sheet actually changed
    const fp = res.live && sheetLive.cache ? sheetLive.cache.text : null;
    if (silent && fp && fp === state.lastFp) { setConn('online', syncedLabel()); state.failToasted = false; return; }
    const changedLive = silent && fp && state.lastFp && fp !== state.lastFp;
    state.lastFp = fp;
    state.latest = res.latest || [];
    state.sectors = res.sectors || [];
    renderStats(res.stats);
    populateSectors();
    if (filtersActive()) await runHistorySearch();
    else renderHistory(state.latest, `Live from Google Sheets — newest first · ${fmtNumber(res.total)} total record(s).`);
    setConn('online', syncedLabel());
    if (changedLive) toast('success', 'Google Sheet updated', 'New data loaded live.', 2500);
    state.failToasted = false;
  } catch (err) {
    setConn('offline', 'Offline');
    $$('.stat-value').forEach(el => { el.classList.remove('loading'); if (el.textContent === '') el.textContent = '—'; });
    if (!state.latest.length) renderTableMessage('⚠️', `Could not load records: ${friendlyError(err)}`);
    if (!silent || !state.failToasted) toast('error', 'Could not load data from Google Sheets', friendlyError(err));
    state.failToasted = true;
  } finally {
    btn.disabled = false;
    state.loading = false;
  }
}

function renderStats(s) {
  if (!s) return;
  $$('.stat-value').forEach(el => {
    el.classList.remove('loading');
    const key = el.dataset.stat;
    const dec = +(el.dataset.decimals || 0);
    animateNumber(el, Number(s[key] || 0), dec);
  });
}
function animateNumber(el, to, dec) {
  const from = Number(el.dataset.current || 0);
  el.dataset.current = to;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || from === to) { el.textContent = fmtNumber(to, dec); return; }
  const start = performance.now(), dur = 900;
  const step = now => {
    const p = Math.min((now - start) / dur, 1);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = fmtNumber(from + (to - from) * eased, dec);
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  // fallback: background tabs pause animations — always land on the final value
  setTimeout(() => { if (Number(el.dataset.current) === to) el.textContent = fmtNumber(to, dec); }, dur + 150);
}

function populateSectors() {
  $('#sectorList').innerHTML = state.sectors.map(s => `<option value="${esc(s)}"></option>`).join('');
  const sel = $('#filterSector');
  const cur = sel.value;
  sel.innerHTML = '<option value="">All Sectors</option>' + state.sectors.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  if (cur && state.sectors.includes(cur)) sel.value = cur;
}

function renderHistory(records, caption) {
  $('#historyCaption').textContent = caption;
  const body = $('#historyBody');
  if (!records.length) { renderTableMessage('📭', 'No records found.'); return; }
  const cell = v => (v === '' || v == null) ? '<span class="muted">—</span>' : esc(v);
  body.innerHTML = records.map(r => {
    const isNew = state.highlightNorm && normalizeMAWB(r.mawb) === state.highlightNorm;
    const w = String(r.finalWeight).replace(/,/g, '');
    return `<tr class="${isNew ? 'row-new' : ''}">
      <td class="mono">${cell(r.fullDate)}</td>
      <td><strong>${cell(r.sector)}</strong></td>
      <td class="mono">${cell(r.flight)}</td>
      <td class="mawb-cell">${cell(r.mawb)}</td>
      <td class="num">${cell(r.finalBags)}</td>
      <td class="num">${w !== '' && !isNaN(w) ? fmtNumber(w, 2) + ' KG' : cell(r.finalWeight)}</td>
      <td class="mono">${cell(r.depDate)}</td>
      <td class="mono">${cell(r.depTime)}</td>
      <td class="mono">${cell(r.arrDate)}</td>
      <td class="mono">${cell(r.arrTime)}</td>
      <td>${statusBadge(r.status)}</td>
      <td class="remarks-cell">${cell(r.remarks)}</td>
    </tr>`;
  }).join('');
  if (state.highlightNorm) setTimeout(() => { state.highlightNorm = null; }, 4000);
}
function renderTableMessage(icon, text) {
  $('#historyBody').innerHTML = `<tr class="table-msg"><td colspan="12"><span class="big">${icon}</span>${esc(text)}</td></tr>`;
}
function renderSkeleton() {
  $('#historyBody').innerHTML = Array.from({ length: 5 }, () =>
    `<tr class="skeleton-row">${'<td><span></span></td>'.repeat(12)}</tr>`).join('');
}

/* ---------- Search & filters ---------- */
function getFilters() {
  return {
    mawb: $('#searchMawb').value.trim(),
    flight: $('#searchFlight').value.trim(),
    sector: $('#filterSector').value,
    status: $('#filterStatus').value
  };
}
function filtersActive() { const f = getFilters(); return !!(f.mawb || f.flight || f.sector || f.status); }

async function runHistorySearch() {
  const f = getFilters();
  $('#clearFiltersBtn').hidden = !filtersActive();
  if (!filtersActive()) {
    renderHistory(state.latest, 'Live from Google Sheets — newest first.');
    return;
  }
  if (!isApiConfigured()) return;
  const id = ++state.historyReq;
  renderSkeleton();
  try {
    const res = await api.get({ action: 'history', ...f, limit: 10 });
    if (id !== state.historyReq) return;
    if (!res.success) throw new Error(res.message);
    const n = res.totalMatches || 0;
    renderHistory(res.records || [], n
      ? `${fmtNumber(n)} matching record(s) found — showing latest ${Math.min(n, 10)}.`
      : 'No records match your search.');
  } catch (err) {
    if (id !== state.historyReq) return;
    renderTableMessage('⚠️', `Search failed: ${friendlyError(err)}`);
  }
}
function clearFilters(reload = true) {
  $('#searchMawb').value = '';
  $('#searchFlight').value = '';
  $('#filterSector').value = '';
  $('#filterStatus').value = '';
  $('#clearFiltersBtn').hidden = true;
  state.historyReq++;
  if (reload) renderHistory(state.latest, 'Live from Google Sheets — newest first.');
}
function initHistory() {
  $('#filterStatus').innerHTML = '<option value="">All Statuses</option>' + STATUSES.map(s => `<option value="${s.name}">${s.name}</option>`).join('');
  const deb = debounce(runHistorySearch, CONFIG.SEARCH_DELAY);
  $('#searchMawb').addEventListener('input', deb);
  $('#searchFlight').addEventListener('input', deb);
  $('#filterSector').addEventListener('change', runHistorySearch);
  $('#filterStatus').addEventListener('change', runHistorySearch);
  $('#clearFiltersBtn').addEventListener('click', () => clearFilters(true));
  $('#refreshBtn').addEventListener('click', () => loadDashboard());
}

/* =====================================================================
   3D TILT (lightweight, pointer devices only)
   ===================================================================== */
function initTilt() {
  const fine = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!fine || reduce) return;
  $$('.tilt').forEach(card => {
    let raf = 0;
    card.addEventListener('pointermove', e => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const r = card.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width - 0.5;
        const y = (e.clientY - r.top) / r.height - 0.5;
        card.style.transform = `rotateY(${x * 14}deg) rotateX(${-y * 14}deg) translateY(-4px)`;
      });
    });
    card.addEventListener('pointerleave', () => { cancelAnimationFrame(raf); card.style.transform = ''; });
  });
}

/* =====================================================================
   INIT
   ===================================================================== */
document.addEventListener('DOMContentLoaded', () => {
  $('#year').textContent = new Date().getFullYear();
  startClock();
  initModals();
  initDateFields();
  initTimeFields();
  initNumericFields();
  initStatusCombo();
  initMawbField();
  initDuplicateModal();
  initHistory();
  initTilt();
  resetForm();

  $('#flightForm').addEventListener('submit', handleSubmit);
  $('#previewBtn').addEventListener('click', previewOnly);
  $('#confirmSubmitBtn').addEventListener('click', confirmSubmit);
  $('#resetBtn').addEventListener('click', () => { resetForm(); toast('success', 'Form reset', 'All fields have been cleared.', 2500); });

  loadDashboard();
  // coming back to the tab / internet → refresh immediately
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.submitting) loadDashboard({ silent: true }); });
  window.addEventListener('online', () => loadDashboard({ silent: true }));
  setInterval(() => {
    if (!document.hidden && !state.submitting && $$('.modal-backdrop').every(m => m.hidden)) loadDashboard({ silent: true });
  }, CONFIG.AUTO_REFRESH_MS);
});
