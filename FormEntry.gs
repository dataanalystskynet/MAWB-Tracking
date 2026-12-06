/**
 * ============================================================================
 *  FormEntry.gs — MAWB data-entry API (MAWB-Tracking app)
 *  Add this as a SECOND file in the SAME Apps Script project as the dashboard's
 *  Code.gs. The dashboard's doGet/doPost hand these actions over to it, so ONE
 *  Web App URL serves both the dashboard and the entry form.
 *    GET  ?action=bootstrap | check | latest | stats | history
 *    POST {action:"submit", data} | {action:"check", mawb}
 * ============================================================================
 */
/**
 * ============================================================================
 *  SKYNET WORLDWIDE EXPRESS
 *  Flight & MAWB Tracking Management System — Google Apps Script Backend
 * ============================================================================
 *  Database : Google Sheet  (ID below)  →  worksheet "Flight Data"
 *  API      : Deployed as a Web App (doGet / doPost) returning JSON
 *
 *  GET  ?action=bootstrap                → stats + latest 10 + sector list
 *  GET  ?action=check&mawb=XXXX          → duplicate MAWB check
 *  GET  ?action=latest                   → latest 10 records
 *  GET  ?action=stats                    → dashboard statistics
 *  GET  ?action=history&mawb=&flight=&sector=&status=&limit=10
 *  POST {"action":"submit","data":{...}} → validate + duplicate check + save
 *
 *  Safety rules implemented:
 *   - Records are ONLY appended. There is no update / delete endpoint.
 *   - Duplicate MAWB check runs again on the server inside a LockService lock,
 *     so two people submitting the same MAWB at the same moment cannot both save.
 *   - MAWB comparison ignores spaces, hyphens and letter case; the original
 *     MAWB text is stored unchanged (leading zeros preserved as plain text).
 * ============================================================================
 */

const SPREADSHEET_ID = '1rWzSKMDgVVw5oTzHWPXJI4Kz6vioGanmeN8BsFfCuyo';
const SHEET_NAME = 'Flight Data';

const HEADERS = [
  'Full Date', 'Sector', 'Flight', 'MAWB No.', 'Final Bags', 'Final Weight',
  'Departure Date', 'Departure Time', 'Arrival Date', 'Arrival Time', 'Status', 'Remarks'
];

// Column number formats: '@' = plain text (keeps leading zeros & stops auto date conversion)
const COLUMN_FORMATS = ['@', '@', '@', '@', '0', '0.00', '@', '@', '@', '@', '@', '@'];

const STATUSES = ['Accepted', 'Arrived', 'Delivered', 'Departed', 'Manifest', 'Off Load', 'Pending', 'Transit'];   // A → Z
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const DUPLICATE_MESSAGE = 'WARNING! This MAWB Number already exists in the database.';
const SUCCESS_MESSAGE = 'Congratulations! Your Flight & MAWB Data has been successfully submitted to Google Sheets.';

const LIMITS = { sector: 40, flight: 15, mawbMin: 8, mawbMax: 20, remarks: 500, bagsMax: 99999, weightMax: 1000000 };

/* ============================================================================
 *  WEB APP ENTRY POINTS
 * ========================================================================== */

function feDoGet(e) {
  const p = (e && e.parameter) || {};
  const action = String(p.action || 'bootstrap').toLowerCase();
  try {
    switch (action) {
      case 'ping':      return feJson_(ok_({ message: 'SKYNET Flight & MAWB API is running.' }));
      case 'bootstrap': return feJson_(getBootstrapData());
      case 'check':     return feJson_(checkDuplicateMAWB(p.mawb));
      case 'latest':    return feJson_(getLatest10Records());
      case 'stats':     return feJson_(getDashboardStatistics());
      case 'history':   return feJson_(getFlightHistory({
                          mawb: p.mawb, flight: p.flight, sector: p.sector, status: p.status, limit: p.limit
                        }));
      default:          return feJson_(fail_('UNKNOWN_ACTION', 'Unknown action: ' + action));
    }
  } catch (err) {
    console.error(err);
    return feJson_(fail_('SERVER_ERROR', 'Server error: ' + err.message));
  }
}

function feDoPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return feJson_(fail_('BAD_REQUEST', 'Invalid JSON request body.'));
  }
  try {
    const action = String(body.action || 'submit').toLowerCase();
    if (action === 'submit') return feJson_(submitFlightData(body.data || {}));
    if (action === 'check') return feJson_(checkDuplicateMAWB(body.mawb));
    return feJson_(fail_('UNKNOWN_ACTION', 'Unknown action: ' + action));
  } catch (err) {
    console.error(err);
    return feJson_(fail_('SERVER_ERROR', 'Server error: ' + err.message));
  }
}

/* ============================================================================
 *  1. initializeSheet()  — run once from the editor (also auto-runs when needed)
 * ========================================================================== */

function initializeSheet() {
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  let sheet = ss.getSheetByName(SHEET_NAME);
  let created = false;
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    created = true;
  }

  // Create headers only where they are missing — never overwrite existing text.
  const headerRange = sheet.getRange(1, 1, 1, HEADERS.length);
  const current = headerRange.getDisplayValues()[0];
  const mismatched = [];
  const newHeader = current.map(function (val, i) {
    if (String(val).trim() === '') return HEADERS[i];
    if (String(val).trim().toLowerCase() !== HEADERS[i].toLowerCase()) mismatched.push(columnLetter_(i + 1) + ': "' + val + '"');
    return val;
  });
  headerRange.setValues([newHeader]);

  headerRange
    .setFontWeight('bold')
    .setFontColor('#FFFFFF')
    .setBackground('#E32B24')
    .setHorizontalAlignment('center')
    .setVerticalAlignment('middle');
  sheet.setFrozenRows(1);
  sheet.setRowHeight(1, 32);

  // Apply column formats to the empty part of the sheet only (existing data untouched).
  const firstEmptyRow = Math.max(sheet.getLastRow() + 1, 2);
  const maxRows = sheet.getMaxRows();
  if (maxRows >= firstEmptyRow) {
    const rows = maxRows - firstEmptyRow + 1;
    const formats = [];
    for (let r = 0; r < rows; r++) formats.push(COLUMN_FORMATS.slice());
    sheet.getRange(firstEmptyRow, 1, rows, HEADERS.length).setNumberFormats(formats);
  }

  const widths = [95, 110, 90, 140, 85, 100, 115, 110, 100, 95, 100, 260];
  widths.forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });

  const result = ok_({
    message: created ? 'Worksheet "' + SHEET_NAME + '" created with headers.' : 'Worksheet "' + SHEET_NAME + '" verified.',
    sheetUrl: ss.getUrl() + '#gid=' + sheet.getSheetId(),
    warnings: mismatched.length ? ['Existing header text differs from expected in ' + mismatched.join(', ') + ' — left unchanged.'] : []
  });
  console.log(JSON.stringify(result, null, 2));
  return result;
}

/* ============================================================================
 *  2. submitFlightData()  — validate → lock → duplicate check → append
 * ========================================================================== */

function submitFlightData(data) {
  const v = validateAndSanitize_(data || {});
  if (!v.valid) {
    return fail_('VALIDATION_ERROR', 'Please correct the highlighted fields: ' + v.errors.map(function (x) { return x.message; }).join(' '), { errors: v.errors });
  }
  const rec = v.record;

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) {
    return fail_('SERVER_BUSY', 'Server is busy with another submission. Please try again in a few seconds.');
  }
  try {
    const sheet = getSheet_();

    // ---- Backend duplicate check (inside the lock) ----
    const existing = findRecordByMAWB_(sheet, normalizeMAWB_(rec.mawb));
    if (existing) {
      return fail_('DUPLICATE', DUPLICATE_MESSAGE, { exists: true, record: existing });
    }

    const row = [
      rec.fullDate, safeText_(rec.sector), safeText_(rec.flight), safeText_(rec.mawb),
      rec.finalBags, rec.finalWeight,
      rec.depDate, rec.depTime, rec.arrDate, rec.arrTime,
      rec.status, safeText_(rec.remarks)
    ];

    // Safe append: write into the next empty row with plain-text formats set first.
    const nextRow = sheet.getLastRow() + 1;
    if (nextRow > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), 50);
    const range = sheet.getRange(nextRow, 1, 1, HEADERS.length);
    range.setNumberFormats([COLUMN_FORMATS]);
    range.setValues([row]);
    SpreadsheetApp.flush();

    const saved = rowToRecord_(range.getDisplayValues()[0], nextRow);
    return ok_({ message: SUCCESS_MESSAGE, record: saved });
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 *  3. checkDuplicateMAWB()
 * ========================================================================== */

function checkDuplicateMAWB(mawb) {
  const norm = normalizeMAWB_(mawb);
  if (!norm) return fail_('VALIDATION_ERROR', 'MAWB Number is required.');
  const sheet = getSheet_();
  const existing = findRecordByMAWB_(sheet, norm);
  if (existing) return ok_({ exists: true, message: DUPLICATE_MESSAGE, record: existing });
  return ok_({ exists: false, message: 'MAWB Number is available.' });
}

/* ============================================================================
 *  4. getLatest10Records()
 * ========================================================================== */

function getLatest10Records() {
  const all = readAllRecords_(getSheet_());
  return ok_({ records: all.slice(-10).reverse(), total: all.length });
}

/* ============================================================================
 *  5. getDashboardStatistics()
 * ========================================================================== */

function getDashboardStatistics() {
  const all = readAllRecords_(getSheet_());
  return ok_({ stats: buildStats_(all) });
}

/* ============================================================================
 *  6. getFlightHistory()  — search all records (latest first)
 * ========================================================================== */

function getFlightHistory(filters) {
  filters = filters || {};
  const mawbQ = normalizeMAWB_(filters.mawb);
  const flightQ = String(filters.flight || '').replace(/\s+/g, '').toUpperCase();
  const sectorQ = String(filters.sector || '').trim().toUpperCase();
  const statusQ = canonicalStatus_(filters.status);
  let limit = parseInt(filters.limit, 10);
  if (!(limit > 0)) limit = 10;
  limit = Math.min(limit, 200);

  const all = readAllRecords_(getSheet_());
  const matches = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const r = all[i];
    if (mawbQ && normalizeMAWB_(r.mawb).indexOf(mawbQ) === -1) continue;
    if (flightQ && String(r.flight).replace(/\s+/g, '').toUpperCase().indexOf(flightQ) === -1) continue;
    if (sectorQ && String(r.sector).trim().toUpperCase() !== sectorQ) continue;
    if (statusQ && canonicalStatus_(r.status) !== statusQ) continue;
    matches.push(r);
  }
  return ok_({ records: matches.slice(0, limit), totalMatches: matches.length, total: all.length });
}

/* ============================================================================
 *  Bootstrap (one call for the page load: stats + latest 10 + sectors)
 * ========================================================================== */

function getBootstrapData() {
  const all = readAllRecords_(getSheet_());
  return ok_({
    stats: buildStats_(all),
    latest: all.slice(-10).reverse(),
    sectors: distinctSectors_(all),
    statuses: STATUSES,
    total: all.length,
    serverTime: Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd-MMM-yy HH:mm:ss')
  });
}

/* ============================================================================
 *  HELPERS
 * ========================================================================== */

function getSheet_() {
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet || sheet.getRange(1, 4).getDisplayValue().trim() === '') {
    initializeSheet();
    sheet = ss.getSheetByName(SHEET_NAME);
  }
  return sheet;
}

/** Remove spaces / hyphens / invisible chars and upper-case: " 176-1234 5678 " → "17612345678" */
function normalizeMAWB_(v) {
  return String(v == null ? '' : v).replace(/[\s ​-‍﻿\-‐-―]/g, '').toUpperCase();
}

function findRecordByMAWB_(sheet, norm) {
  if (!norm) return null;
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const col = sheet.getRange(2, 4, lastRow - 1, 1).getDisplayValues();
  for (let i = 0; i < col.length; i++) {
    if (normalizeMAWB_(col[i][0]) === norm) {
      const rowNum = i + 2;
      return rowToRecord_(sheet.getRange(rowNum, 1, 1, HEADERS.length).getDisplayValues()[0], rowNum);
    }
  }
  return null;
}

function readAllRecords_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getDisplayValues();
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    if (row.every(function (c) { return String(c).trim() === ''; })) continue;
    out.push(rowToRecord_(row, i + 2));
  }
  return out;
}

function rowToRecord_(row, rowNumber) {
  return {
    row: rowNumber,
    fullDate: row[0], sector: row[1], flight: row[2], mawb: row[3],
    finalBags: row[4], finalWeight: row[5],
    depDate: row[6], depTime: row[7], arrDate: row[8], arrTime: row[9],
    status: row[10], remarks: row[11]
  };
}

function buildStats_(all) {
  let bags = 0, weight = 0;
  const statusCounts = {};
  STATUSES.forEach(function (s) { statusCounts[s] = 0; });
  all.forEach(function (r) {
    bags += toNumber_(r.finalBags);
    weight += toNumber_(r.finalWeight);
    const s = canonicalStatus_(r.status);
    if (s) statusCounts[s]++;
  });
  return {
    totalRecords: all.length,
    totalBags: bags,
    totalWeight: Math.round(weight * 100) / 100,
    pending: statusCounts.Pending,
    delivered: statusCounts.Delivered,
    inTransit: statusCounts.Transit,
    statusCounts: statusCounts
  };
}

function distinctSectors_(all) {
  const seen = {};
  all.forEach(function (r) {
    const s = String(r.sector || '').trim().toUpperCase();
    if (s) seen[s] = true;
  });
  return Object.keys(seen).sort();
}

function toNumber_(v) {
  const n = parseFloat(String(v == null ? '' : v).replace(/,/g, ''));
  return isNaN(n) ? 0 : n;
}

function canonicalStatus_(s) {
  // Ignores case and spaces, so old "Offload" rows still count as "Off Load"
  const k = String(s || '').replace(/\s+/g, '').toLowerCase();
  for (let i = 0; i < STATUSES.length; i++) if (STATUSES[i].replace(/\s+/g, '').toLowerCase() === k) return STATUSES[i];
  return null;
}

/** Stop text that starts with = + - @ from being treated as a formula. */
function safeText_(s) {
  s = String(s == null ? '' : s);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function cleanText_(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, max);
}

function pad2_(n) { return (n < 10 ? '0' : '') + n; }

/** Accepts "YYYY-MM-DD" or "DD-MMM-YY" / "DD-MMM-YYYY". Returns {y, mo, d} or null. */
function parseDate_(s) {
  s = String(s || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  let y, mo, d;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else {
    m = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[-\s](\d{2}|\d{4})$/);
    if (!m) return null;
    mo = MONTHS.map(function (x) { return x.toLowerCase(); }).indexOf(m[2].toLowerCase()) + 1;
    if (!mo) return null;
    d = +m[1]; y = +m[3]; if (y < 100) y += 2000;
  }
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  if (y < 2000 || y > 2099) return null;
  return { y: y, mo: mo, d: d };
}

function formatDate_(p) { return pad2_(p.d) + '-' + MONTHS[p.mo - 1] + '-' + String(p.y).slice(-2); }

function parseTime_(s) {
  s = String(s || '').trim();
  const m = s.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!m) return null;
  return { h: +m[1], mi: +m[2] };
}

function formatTime_(t) { return pad2_(t.h) + ':' + pad2_(t.mi); }

function validateAndSanitize_(d) {
  const errors = [];
  const err = function (field, message) { errors.push({ field: field, message: message }); };
  const rec = {};

  // Full Date
  const fd = parseDate_(d.fullDate);
  if (!fd) err('fullDate', 'Full Date is required (valid date).');
  else rec.fullDate = formatDate_(fd);

  // Sector
  rec.sector = cleanText_(d.sector, LIMITS.sector).toUpperCase();
  if (!rec.sector) err('sector', 'Sector is required.');
  else if (!/^[A-Z0-9 \-\/&().,]{2,}$/.test(rec.sector)) err('sector', 'Sector contains invalid characters.');

  // Flight
  rec.flight = cleanText_(d.flight, LIMITS.flight).toUpperCase();
  if (!rec.flight) err('flight', 'Flight number is required.');
  else if (!/^[A-Z0-9 \-\/]{2,}$/.test(rec.flight)) err('flight', 'Flight number contains invalid characters.');

  // MAWB (original text preserved, only trimmed)
  rec.mawb = cleanText_(d.mawb, 40).replace(/\s+/g, ' ');
  const norm = normalizeMAWB_(rec.mawb);
  if (!norm) err('mawb', 'MAWB No. is required.');
  else if (!/^[A-Za-z0-9\- ]+$/.test(rec.mawb)) err('mawb', 'MAWB No. may contain only letters, digits, spaces and hyphens.');
  else if (norm.length < LIMITS.mawbMin || norm.length > LIMITS.mawbMax) err('mawb', 'MAWB No. must be ' + LIMITS.mawbMin + '–' + LIMITS.mawbMax + ' characters (excluding spaces/hyphens).');

  // Final Bags
  const bagsStr = String(d.finalBags == null ? '' : d.finalBags).trim();
  if (!/^\d+$/.test(bagsStr)) err('finalBags', 'Final Bags must be a whole number.');
  else if (+bagsStr > LIMITS.bagsMax) err('finalBags', 'Final Bags value is too large.');
  else rec.finalBags = parseInt(bagsStr, 10);

  // Final Weight
  const wStr = String(d.finalWeight == null ? '' : d.finalWeight).trim();
  if (!/^\d+(\.\d{1,3})?$/.test(wStr)) err('finalWeight', 'Final Weight must be a number (up to 3 decimals).');
  else if (+wStr > LIMITS.weightMax) err('finalWeight', 'Final Weight value is too large.');
  else rec.finalWeight = Math.round(parseFloat(wStr) * 1000) / 1000;

  // Departure / Arrival (optional, but date + time must be given together)
  const dep = parseDateTimePair_(d.depDate, d.depTime, 'dep', 'Departure', err);
  const arr = parseDateTimePair_(d.arrDate, d.arrTime, 'arr', 'Arrival', err);
  rec.depDate = dep.date; rec.depTime = dep.time;
  rec.arrDate = arr.date; rec.arrTime = arr.time;
  if (dep.ts && arr.ts && arr.ts < dep.ts) err('arrDate', 'Arrival date/time cannot be earlier than Departure date/time.');

  // Status
  rec.status = canonicalStatus_(d.status);
  if (!rec.status) err('status', 'Status must be one of: ' + STATUSES.join(', ') + '.');

  // Remarks
  rec.remarks = cleanText_(d.remarks, LIMITS.remarks);

  return { valid: errors.length === 0, errors: errors, record: rec };
}

function parseDateTimePair_(dateStr, timeStr, prefix, label, err) {
  const hasD = String(dateStr || '').trim() !== '';
  const hasT = String(timeStr || '').trim() !== '';
  const out = { date: '', time: '', ts: null };
  if (!hasD && !hasT) return out;
  const pd = hasD ? parseDate_(dateStr) : null;
  const pt = hasT ? parseTime_(timeStr) : null;
  if (hasD && !pd) err(prefix + 'Date', label + ' Date is invalid.');
  if (hasT && !pt) err(prefix + 'Time', label + ' Time must be HH:MM (24-hour).');
  if (hasD && !hasT) err(prefix + 'Time', label + ' Time is required when ' + label + ' Date is entered.');
  if (hasT && !hasD) err(prefix + 'Date', label + ' Date is required when ' + label + ' Time is entered.');
  if (pd) out.date = formatDate_(pd);
  if (pt) out.time = formatTime_(pt);
  if (pd && pt) out.ts = new Date(pd.y, pd.mo - 1, pd.d, pt.h, pt.mi).getTime();
  return out;
}

function columnLetter_(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function ok_(obj) { obj = obj || {}; obj.success = true; return obj; }
function fail_(code, message, extra) {
  const o = extra || {};
  o.success = false; o.code = code; o.message = message;
  return o;
}
function feJson_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ============================================================================
 *  Optional: quick self-test from the Apps Script editor (read-only)
 * ========================================================================== */
function testReadOnly() {
  console.log(JSON.stringify(getDashboardStatistics(), null, 2));
  console.log(JSON.stringify(getLatest10Records(), null, 2));
}
