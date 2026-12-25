/**
 * Fulham Cemetery tree map — combined Apps Script Web App
 *
 * Ported from park-treemap's apps-script.gs, adapted to this project's sheet
 * (tab "trees_master", "Tag"/"Photo" columns, per-row formulas) and to photos
 * being Google Photos URLs only — there is no file upload or GitHub storage.
 *
 * Handles these browser actions via a single Web App URL:
 *   1. action: 'feedback'       → appends a row to the Feedback sheet
 *   2. action: 'validateToken'  → checks a contributor token (enrolment)
 *   3. action: 'addTree'        → appends a tree row, fills its formulas, sorts the sheet
 *   4. action: 'editTree'       → updates editable fields of an existing tree row
 *   5. action: 'deleteTree'     → removes a tree's row
 *   6. action: 'repositionTree' → updates the Latitude and Longitude of a tree
 *   7. action: 'appendPhotos'   → adds Google Photos URLs to a tree's Photo cell
 *   8. action: 'removePhoto'    → strips one URL from a tree's Photo cell
 *   9. action: 'reorderPhotos'  → rewrites the order of a tree's Photo cell
 *
 * Every tree/photo action on trees_master also appends a row to the History
 * sheet (created on first use) — see appendHistory(). Future trees are not
 * recorded there.
 *
 * Tree and photo actions work on "trees_master" unless the request has
 * layer: 'future', in which case they work on the "Future trees" tab
 * (planned trees, shown on the map's "Future trees" layer).
 *
 * TREE IDS (#17)
 * --------------
 * Each tree has a permanent 'Ref': six lowercase letters/digits, written
 * only by this script, never a formula, and unchanged when the tree is
 * moved. 'OldRef' is the earlier lat/lng-derived ref (a per-row formula,
 * e.g. 48033.21595), kept so links shared before #17 still work. The two
 * can't be confused: an OldRef always contains a '.', a Ref never does.
 * A tree is found by Ref, then OldRef, then its Latitude/Longitude — see
 * findTreeRow(). Both tabs (trees_master and Future trees) work this way.
 *
 * SETUP
 * -----
 * 1. In script.google.com create a new project and paste this entire file.
 * 2. Project Settings → Script Properties — add:
 *      CONTRIBUTOR_TOKEN  (a long random password; the magic enrolment link
 *                          is the map URL + ?enrol=<this token>)
 *    If CONTRIBUTOR_TOKEN is unset, every request is accepted (open mode).
 * 3. Deploy → New deployment → type "Web app":
 *      Execute as: Me
 *      Who has access: Anyone
 * 4. Copy the deployment URL into APPS_SCRIPT_URL in index.html.
 *
 * After editing this file later, use Deploy → Manage deployments → Edit →
 * Version: New version, so the /exec URL stays the same.
 *
 * Permanent IDs (#17), once per sheet, on both tabs (trees_master and
 * Future trees): rename the 'Ref' header to 'OldRef', add an empty column
 * headed 'Ref', deploy this version, then run backfillTreeIds() once.
 */

const SHEET_ID       = '16056CHjRL4-hbd4hbIb1czvrryGKcwMFYWCDeMDDAHM'; // Fulham Cemetery tree master sheet
const TREES_SHEET    = 'trees_master';
const FUTURE_SHEET   = 'Future trees';
const FEEDBACK_SHEET = 'Feedback';
const HISTORY_SHEET  = 'History';
const FIRST_DATA_ROW = 2; // row 1 is the header; formulas are per-row, so every data row sorts

// Appends a row whose first cell is the current time, displayed in the
// format the Feedback tab already uses (e.g. 2026-11-10 13:28:48).
function appendTimestampedRow(sheet, values) {
  sheet.appendRow([new Date()].concat(values));
  sheet.getRange(sheet.getLastRow(), 1).setNumberFormat('yyyy-mm-dd hh:mm:ss');
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// Trusted-contributor check. Returns a response to return early, or null
// when the request is allowed to proceed.
//   • If the CONTRIBUTOR_TOKEN Script Property is unset → all submissions
//     are accepted (open mode).
//   • If it is set → the request's `token` field must match exactly.
function requireContributorToken(data) {
  const expected = PropertiesService.getScriptProperties()
    .getProperty('CONTRIBUTOR_TOKEN');
  if (!expected) return null;
  if (!data.token || data.token !== expected) {
    return jsonResponse({ status: 'error', message: 'Not authorised' });
  }
  return null;
}

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    console.log('doPost ' + data.action + (data.ref ? ' ' + data.ref : ''));
    switch (data.action) {
      case 'feedback':       return handleFeedback(data);
      case 'validateToken':  return requireContributorToken(data) || jsonResponse({ status: 'ok' });
      case 'addTree':        return requireContributorToken(data) || handleAddTree(data);
      case 'editTree':       return requireContributorToken(data) || handleEditTree(data);
      case 'deleteTree':     return requireContributorToken(data) || handleDeleteTree(data);
      case 'repositionTree': return requireContributorToken(data) || handleRepositionTree(data);
      case 'appendPhotos':   return requireContributorToken(data) || handleAppendPhotos(data);
      case 'removePhoto':    return requireContributorToken(data) || handleRemovePhoto(data);
      case 'reorderPhotos':  return requireContributorToken(data) || handleReorderPhotos(data);
      default:               return jsonResponse({ status: 'error', message: 'Unknown action: ' + data.action });
    }
  } catch (err) {
    Logger.log('doPost error: ' + err);
    return jsonResponse({ status: 'error', message: String(err && err.message || err) });
  }
}

// Visiting the Web App URL in a browser returns a simple OK, to sanity-check
// that the deployment is reachable.
function doGet() {
  return jsonResponse({ status: 'ok', message: 'Fulham Cemetery tree map Apps Script is running.' });
}

// The sheet a tree/photo action works on: trees_master, or the Future
// trees tab when the request says layer: 'future'.
function treesSheet(data) {
  const name  = isFuture(data) ? FUTURE_SHEET : TREES_SHEET;
  const sheet = SpreadsheetApp.openById(SHEET_ID).getSheetByName(name);
  if (!sheet) throw new Error('Sheet "' + name + '" not found');
  return sheet;
}

function isFuture(data) {
  return data.layer === 'future';
}

// History records changes to existing trees only; planned (future) trees
// are left out.
function logHistory(data, action, ref, count, prevRef) {
  if (isFuture(data)) return;
  // Inside withScriptLock, History rows wait until the lock is released, so
  // the lock is held only for the change to the tree itself.
  if (deferredHistory) deferredHistory.push([action, ref, data.tree, count, prevRef]);
  else appendHistory(action, ref, data.tree, count, prevRef);
}

// ── Script lock ───────────────────────────────────────────────────────────────
// Changes that read-modify-write a tree row run one at a time. Each run logs
// how long it waited for the lock and how long it held it; these lines show
// in the Apps Script editor under Executions → (a run) → logs, which is the
// place to look if a run ever hangs again.
const LOCK_WAIT_MS = 30000;
let deferredHistory = null;

function withScriptLock(data, fn) {
  const label = data.action + (data.ref ? ' ' + data.ref : '');
  const lock = LockService.getScriptLock();
  const t0 = Date.now();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    console.warn(label + ': gave up waiting for the lock after ' + (Date.now() - t0) + ' ms');
    return jsonResponse({ status: 'error', message: 'The sheet is busy with another change. Please try again in a minute.' });
  }
  const t1 = Date.now();
  console.log(label + ': got the lock after ' + (t1 - t0) + ' ms');
  deferredHistory = [];
  try {
    return fn();
  } finally {
    lock.releaseLock();
    console.log(label + ': held the lock for ' + (Date.now() - t1) + ' ms');
    const queued = deferredHistory;
    deferredHistory = null;
    queued.forEach(args => {
      try { appendHistory.apply(null, args); }
      catch (err) { console.error(label + ': History entry failed: ' + err); }
    });
  }
}

// ── Permanent tree IDs ────────────────────────────────────────────────────────
// See TREE IDS at the top. Ported from park-treemap (#12, #32), adapted to
// this sheet's header-only row 1 (data starts at FIRST_DATA_ROW).
const TREE_ID_LENGTH = 6;
const TREE_ID_CHARS  = '0123456789abcdefghijklmnopqrstuvwxyz';

function randomTreeId() {
  let id = '';
  for (let i = 0; i < TREE_ID_LENGTH; i++) {
    id += TREE_ID_CHARS.charAt(Math.floor(Math.random() * TREE_ID_CHARS.length));
  }
  return id;
}

// Every Ref already used on either tab, so an ID stays unique even when a
// planned tree is later moved over to trees_master with its Ref.
function usedTreeIds() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const used = new Set();
  [TREES_SHEET, FUTURE_SHEET].forEach(name => {
    const sheet = ss.getSheetByName(name);
    if (!sheet) return;
    const idCol = headersOf(sheet).indexOf('Ref') + 1;
    const lastRow = sheet.getLastRow();
    if (!idCol || lastRow < FIRST_DATA_ROW) return;
    sheet.getRange(FIRST_DATA_ROW, idCol, lastRow - FIRST_DATA_ROW + 1, 1).getValues()
      .forEach(r => { const v = String(r[0] || '').trim(); if (v) used.add(v); });
  });
  return used;
}

// A new ID not in `used` (re-rolls on a clash), added to `used`.
function genTreeId(used) {
  used = used || usedTreeIds();
  let id;
  do { id = randomTreeId(); } while (used.has(id));
  used.add(id);
  return id;
}

// Gives this row a permanent Ref if it hasn't one yet, and returns it either
// way. A tab with no 'Ref' column (the sheet not yet changed for #17) makes
// this a no-op returning '', so the script still works there as before.
function ensureTreeId(sheet, headers, rowNum) {
  const idCol = headers.indexOf('Ref') + 1;
  if (!idCol || headers.indexOf('OldRef') === -1) return '';
  const cell = sheet.getRange(rowNum, idCol);
  const existing = String(cell.getValue() || '').trim();
  if (existing) return existing;
  const id = genTreeId();
  cell.setNumberFormat('@').setValue(id);
  return id;
}

// One-time, run by hand (choose it in the editor's function menu → Run)
// after adding the 'Ref' column and deploying this version: gives every
// tree on both tabs a Ref straight away, so "Copy link" hands out
// permanent links for all trees, not just the ones changed since.
// Safe to run again: rows that already have a Ref keep it.
function backfillTreeIds() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const used = usedTreeIds();
  [TREES_SHEET, FUTURE_SHEET].forEach(name => {
    const sheet = ss.getSheetByName(name);
    if (!sheet) { Logger.log('Sheet "' + name + '" not found'); return; }
    const headers = headersOf(sheet);
    const idCol = headers.indexOf('Ref') + 1;
    if (!idCol || headers.indexOf('OldRef') === -1) {
      Logger.log(name + ': needs both a "Ref" and an "OldRef" column first — skipped.');
      return;
    }
    const lastRow = sheet.getLastRow();
    if (lastRow < FIRST_DATA_ROW) { Logger.log(name + ': no rows.'); return; }
    const range  = sheet.getRange(FIRST_DATA_ROW, idCol, lastRow - FIRST_DATA_ROW + 1, 1);
    const values = range.getValues();
    let assigned = 0;
    for (let i = 0; i < values.length; i++) {
      if (String(values[i][0] || '').trim()) continue;
      values[i][0] = genTreeId(used);
      assigned++;
    }
    range.setNumberFormat('@').setValues(values);
    Logger.log(name + ': gave a Ref to ' + assigned + ' row(s) of ' + values.length + '.');
  });
}

function headersOf(sheet) {
  return sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
}

// ── Feedback ──────────────────────────────────────────────────────────────────
function handleFeedback(data) {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let sheet = ss.getSheetByName(FEEDBACK_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(FEEDBACK_SHEET);
    sheet.appendRow(['Timestamp', 'Ref', 'Tree', 'Comment']);
  }
  appendTimestampedRow(sheet, [data.ref || '', data.tree || '', data.comment || '']);
  return jsonResponse({ status: 'ok' });
}

// ── History log ───────────────────────────────────────────────────────────────
// A static, append-only log. Every mutation below writes its own row at the
// moment it happens. `count` is only meaningful for 'appendPhotos'; leave it
// undefined elsewhere.
//
// `prevRef` is only meaningful for 'repositionTree': the tree's OldRef just
// before this move (OldRef is lat/lng-derived, so the move changes it),
// while `ref` is its permanent Ref. resolveStaleRef() in index.html walks
// these Prev Ref → Ref pairs, which is how a link shared before #17 still
// finds a tree however often it has moved since.
function appendHistory(action, ref, treeLabel, count, prevRef) {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let sheet = ss.getSheetByName(HISTORY_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(HISTORY_SHEET);
    sheet.appendRow(['Timestamp', 'Action', 'Ref', 'Tree', 'Count', 'Prev Ref']);
  } else {
    // Sheets created before 'Prev Ref' existed — add the column in place so
    // existing rows and their positions are undisturbed.
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    if (headers.indexOf('Prev Ref') === -1) {
      sheet.getRange(1, headers.length + 1).setValue('Prev Ref');
    }
  }
  appendTimestampedRow(sheet, [action, ref || '', treeLabel || '', count || '', prevRef || '']);
}

// ── Locate a tree row ─────────────────────────────────────────────────────────
// True if lat/lng are both present, i.e. usable to find a row by position.
function hasLatLng(lat, lng) {
  return lat !== undefined && lat !== '' && lng !== undefined && lng !== '';
}

// Returns { rowNum, photoCol, headers } if the tree is found, null if not,
// or { error } if the sheet is missing a required column. Tries, in order:
//   1. the permanent Ref (exact text match);
//   2. the legacy OldRef, compared as a number as well as text, since it may
//      be stored as 48098.2141 or "48098.21410" — the same tree. On a tab not
//      yet changed for #17, 'Ref' still holds these, so it gets the same
//      numeric comparison there;
//   3. the tree's own Latitude/Longitude, when given — for a row with
//      neither (e.g. typed into the sheet by hand, formula not filled in).
function findTreeRow(sheet, ref, lat, lng) {
  const headers   = headersOf(sheet);
  const idCol     = headers.indexOf('Ref') + 1;
  const oldRefCol = headers.indexOf('OldRef') + 1;
  const photoCol  = headers.indexOf('Photo') + 1;
  const latCol    = headers.indexOf('Latitude') + 1;
  const lngCol    = headers.indexOf('Longitude') + 1;
  if (!photoCol) return { error: 'Photo column not found' };
  const lastRow = sheet.getLastRow();
  if (lastRow < FIRST_DATA_ROW) return null;
  const n = lastRow - FIRST_DATA_ROW + 1;
  const found = i => ({ rowNum: i + FIRST_DATA_ROW, photoCol: photoCol, headers: headers });
  const legacyCol = oldRefCol || idCol; // where lat/lng-derived refs live
  if (ref && idCol && idCol !== legacyCol) {
    const ids = sheet.getRange(FIRST_DATA_ROW, idCol, n, 1).getValues();
    for (let i = 0; i < n; i++) {
      if (ids[i][0] !== '' && String(ids[i][0]).trim() === String(ref)) return found(i);
    }
  }
  if (ref && legacyCol) {
    const refs = sheet.getRange(FIRST_DATA_ROW, legacyCol, n, 1).getValues();
    const target = parseFloat(ref);
    const numeric = String(ref).indexOf('.') !== -1 && !isNaN(target);
    for (let i = 0; i < n; i++) {
      if (refs[i][0] === '') continue;
      if (String(refs[i][0]) === String(ref) || (numeric && parseFloat(refs[i][0]) === target)) return found(i);
    }
  }
  if (hasLatLng(lat, lng) && latCol && lngCol) {
    const targetLat = parseFloat(lat), targetLng = parseFloat(lng);
    if (!isNaN(targetLat) && !isNaN(targetLng)) {
      const lats = sheet.getRange(FIRST_DATA_ROW, latCol, n, 1).getValues();
      const lngs = sheet.getRange(FIRST_DATA_ROW, lngCol, n, 1).getValues();
      for (let i = 0; i < n; i++) {
        if (parseFloat(lats[i][0]) === targetLat && parseFloat(lngs[i][0]) === targetLng) return found(i);
      }
    }
  }
  return null;
}

// The ref to report for this row in History and to the client: its Ref
// (assigned now if missing), or on a tab not yet changed for #17, the ref
// the client sent.
function rowRef(sheet, row, data) {
  return ensureTreeId(sheet, row.headers, row.rowNum) || data.ref || '';
}

// 'Tree not found' message naming whatever the client identified it by.
function notFound(data) {
  return jsonResponse({ status: 'error', message: 'Tree not found: ' + (data.ref || (data.lat + ', ' + data.lng)) });
}

function splitPhotos(cellValue) {
  const s = String(cellValue || '').trim();
  return s ? s.split(',').map(p => p.trim()).filter(Boolean) : [];
}

// ── Add tree ──────────────────────────────────────────────────────────────────
function handleAddTree(data) {
  return withScriptLock(data, () => {
    const sheet   = treesSheet(data);
    const headers = headersOf(sheet);
    const col = name => headers.indexOf(name); // 0-based; -1 if missing

    const lat = parseFloat(data.lat);
    const lng = parseFloat(data.lng);
    if (isNaN(lat) || isNaN(lng)) return jsonResponse({ status: 'error', message: 'Invalid lat/lng' });

    const row = new Array(headers.length).fill('');
    const set = (colName, value) => {
      const i = col(colName);
      if (i >= 0) row[i] = value || '';
    };
    set('Latitude',          lat);
    set('Longitude',         lng);
    set('Scientific name',   data.sci);
    set('Common name',       data.common);
    set('Short name',        data.short_name);
    set('Tag',               data.tag);
    set('Notes',             data.notes);
    set('Year planted',      data.year_planted);
    set('Est. year planted', data.est_year_planted);
    set('Form',              data.form_field);
    set('Condition',         data.condition);
    set('Photo',             data.photos);

    // The permanent Ref goes straight into the new row (if the tab has the
    // #17 columns), so there's nothing to read back after the sort.
    const hasIds = col('Ref') >= 0 && col('OldRef') >= 0;
    const id = hasIds ? genTreeId() : '';
    if (hasIds) row[col('Ref')] = id;

    // Formula columns (OldRef, Map link, Treemap link, Est. age, …) are per-row
    // formulas. Copy every formula from the current last row into the new
    // one in R1C1 form, so its relative references point at the new row.
    // Only cells the new row leaves blank are filled.
    const templateRow = sheet.getLastRow();
    const templateFormulas = templateRow >= FIRST_DATA_ROW
      ? sheet.getRange(templateRow, 1, 1, headers.length).getFormulasR1C1()[0]
      : [];

    sheet.appendRow(row);
    const newRowNum = sheet.getLastRow();
    templateFormulas.forEach((f, i) => {
      if (f && row[i] === '') sheet.getRange(newRowNum, i + 1).setFormulaR1C1(f);
    });

    // Sort by Scientific name, then FCF number.
    const sciCol = col('Scientific name');
    const fcfCol = col('FCF number');
    if (sciCol >= 0 && sheet.getLastRow() > FIRST_DATA_ROW) {
      const sortSpec = [{ column: sciCol + 1, ascending: true }];
      if (fcfCol >= 0) sortSpec.push({ column: fcfCol + 1, ascending: true });
      sheet.getRange(FIRST_DATA_ROW, 1, sheet.getLastRow() - FIRST_DATA_ROW + 1, sheet.getLastColumn())
           .sort(sortSpec);
    }

    logHistory(data, 'addTree', id);
    return jsonResponse({ status: 'ok', id: id });
  });
}

// ── Edit an existing tree ─────────────────────────────────────────────────────
// Updates the editable fields of a tree row. Never touches Ref, OldRef,
// Latitude, Longitude, Photo, or the formula columns. No re-sort.
function handleEditTree(data) {
  if (!data.ref && !hasLatLng(data.lat, data.lng)) return jsonResponse({ status: 'error', message: 'Missing ref' });
  const sheet   = treesSheet(data);
  const headers = headersOf(sheet);
  const row = findTreeRow(sheet, data.ref, data.lat, data.lng);
  if (row && row.error) return jsonResponse({ status: 'error', message: row.error });
  if (!row) return notFound(data);
  const id = rowRef(sheet, row, data);
  const set = (colName, value) => {
    const i = headers.indexOf(colName);
    if (i >= 0 && value !== undefined) sheet.getRange(row.rowNum, i + 1).setValue(value || '');
  };
  set('Scientific name',   data.sci);
  set('Common name',       data.common);
  set('Short name',        data.short_name);
  set('Other names',       data.other_names);
  set('Tag',               data.tag);
  set('Notes',             data.notes);
  set('Year planted',      data.year_planted);
  set('Est. year planted', data.est_year_planted);
  set('Year died',         data.year_died);
  set('Form',              data.form_field);
  set('Condition',         data.condition);
  set('Spread',            data.spread);
  set('Height',            data.height);
  logHistory(data, 'editTree', id);
  return jsonResponse({ status: 'ok', id: id });
}

// ── Reposition a tree (update Latitude / Longitude only) ─────────────────────
// The tree is found by data.ref, or by where it was *before* the move
// (data.fromLat/fromLng) — never by data.lat/lng, the destination, which
// matches nothing on the sheet yet.
function handleRepositionTree(data) {
  if ((!data.ref && !hasLatLng(data.fromLat, data.fromLng)) || data.lat === undefined || data.lng === undefined) {
    return jsonResponse({ status: 'error', message: 'Missing ref, lat, or lng' });
  }
  const lat = parseFloat(data.lat);
  const lng = parseFloat(data.lng);
  if (isNaN(lat) || isNaN(lng)) return jsonResponse({ status: 'error', message: 'Invalid lat/lng' });
  const sheet   = treesSheet(data);
  const headers = headersOf(sheet);
  const row = findTreeRow(sheet, data.ref, data.fromLat, data.fromLng);
  if (row && row.error) return jsonResponse({ status: 'error', message: row.error });
  if (!row) return notFound(data);

  // With a permanent Ref, a move is just a lat/lng update: the Ref, and every
  // link built from it, stays the same. But OldRef is still a lat/lng
  // formula, so the move changes it — and links shared before #17 use it.
  // So the History row records the OldRef from just *before* the move as
  // Prev Ref, with the permanent Ref: resolveStaleRef() in index.html then
  // follows any old link, through the moves before #17, to this Ref.
  // Earlier History rows needn't change. (Read it before Lat/Lng change.)
  const oldRefCol = headers.indexOf('OldRef') + 1;
  const prevRef = (oldRefCol && String(sheet.getRange(row.rowNum, oldRefCol).getValue() || '').trim()) || data.ref || '';
  const id = ensureTreeId(sheet, headers, row.rowNum);
  if (!id) {
    // A tab without the #17 columns: its Ref is still the lat/lng formula
    // and would change with the move, which this version no longer tracks.
    return jsonResponse({ status: 'error', message: 'This tab needs "Ref" and "OldRef" columns before trees can be moved (see #17).' });
  }
  const set = (colName, value) => {
    const i = headers.indexOf(colName);
    if (i >= 0) sheet.getRange(row.rowNum, i + 1).setValue(value);
  };
  set('Latitude',  lat);
  set('Longitude', lng);

  logHistory(data, 'repositionTree', id, undefined, prevRef);
  return jsonResponse({ status: 'ok', id: id });
}

// ── Delete a tree ─────────────────────────────────────────────────────────────
// Removes the row. Google Photos images are left where they are — only their
// reference in the sheet disappears along with the row.
function handleDeleteTree(data) {
  if (!data.ref && !hasLatLng(data.lat, data.lng)) return jsonResponse({ status: 'error', message: 'Missing ref' });
  return withScriptLock(data, () => {
    const sheet = treesSheet(data);
    const row = findTreeRow(sheet, data.ref, data.lat, data.lng);
    if (row && row.error) return jsonResponse({ status: 'error', message: row.error });
    if (!row) return notFound(data);
    // Its Ref if it has one; no point giving one to a row about to go.
    const idCol = row.headers.indexOf('Ref') + 1;
    const id = (idCol && row.headers.indexOf('OldRef') !== -1 && String(sheet.getRange(row.rowNum, idCol).getValue() || '').trim()) || data.ref;
    sheet.deleteRow(row.rowNum);
    logHistory(data, 'deleteTree', id);
    return jsonResponse({ status: 'ok' });
  });
}

// ── Append photos to an existing tree ─────────────────────────────────────────
// data.urls are Google Photos image URLs. Wrapped in a script lock so two
// simultaneous changes to the same tree can't lose data.
function handleAppendPhotos(data) {
  if ((!data.ref && !hasLatLng(data.lat, data.lng)) || !Array.isArray(data.urls) || data.urls.length === 0) {
    return jsonResponse({ status: 'error', message: 'Missing ref or urls' });
  }
  // Commas separate photos in the cell, so a URL can't contain one.
  if (data.urls.some(u => typeof u !== 'string' || !/^https:\/\//.test(u) || u.indexOf(',') !== -1)) {
    return jsonResponse({ status: 'error', message: 'Invalid photo URL' });
  }
  return withScriptLock(data, () => {
    const sheet = treesSheet(data);
    const row = findTreeRow(sheet, data.ref, data.lat, data.lng);
    if (row && row.error) return jsonResponse({ status: 'error', message: row.error });
    if (!row) return notFound(data);
    const id = rowRef(sheet, row, data);
    const cell = sheet.getRange(row.rowNum, row.photoCol);
    const next = splitPhotos(cell.getValue()).concat(data.urls).join(',');
    cell.setValue(next);
    logHistory(data, 'appendPhotos', id, data.urls.length);
    return jsonResponse({ status: 'ok', photos: next, id: id });
  });
}

// ── Remove a photo from a tree ────────────────────────────────────────────────
// Strips the URL from the Photo cell. The image itself stays in Google Photos.
function handleRemovePhoto(data) {
  if ((!data.ref && !hasLatLng(data.lat, data.lng)) || !data.url) return jsonResponse({ status: 'error', message: 'Missing ref or url' });
  return withScriptLock(data, () => {
    const sheet = treesSheet(data);
    const row = findTreeRow(sheet, data.ref, data.lat, data.lng);
    if (row && row.error) return jsonResponse({ status: 'error', message: row.error });
    if (!row) return notFound(data);
    const id = rowRef(sheet, row, data);
    const cell = sheet.getRange(row.rowNum, row.photoCol);
    const existing = splitPhotos(cell.getValue());
    if (existing.indexOf(data.url) === -1) {
      return jsonResponse({ status: 'error', message: 'Photo list changed — please reopen and try again' });
    }
    const next = existing.filter(p => p !== data.url).join(',');
    cell.setValue(next);
    logHistory(data, 'removePhoto', id);
    return jsonResponse({ status: 'ok', photos: next, id: id });
  });
}

// ── Reorder an existing tree's photos ─────────────────────────────────────────
// Rewrites the Photo cell to data.order, which must be exactly a permutation
// of what's there now — this guards against a stale client silently losing
// or duplicating a photo.
function handleReorderPhotos(data) {
  if ((!data.ref && !hasLatLng(data.lat, data.lng)) || !Array.isArray(data.order) || data.order.length === 0) {
    return jsonResponse({ status: 'error', message: 'Missing ref or order' });
  }
  return withScriptLock(data, () => {
    const sheet = treesSheet(data);
    const row = findTreeRow(sheet, data.ref, data.lat, data.lng);
    if (row && row.error) return jsonResponse({ status: 'error', message: row.error });
    if (!row) return notFound(data);
    const id = rowRef(sheet, row, data);
    const cell = sheet.getRange(row.rowNum, row.photoCol);
    const existing = splitPhotos(cell.getValue());
    const sameSet = existing.length === data.order.length &&
      existing.slice().sort().join('\u0000') === data.order.slice().sort().join('\u0000');
    if (!sameSet) {
      return jsonResponse({ status: 'error', message: 'Photo list changed — please reopen and try again' });
    }
    const next = data.order.join(',');
    cell.setValue(next);
    logHistory(data, 'reorderPhotos', id);
    return jsonResponse({ status: 'ok', photos: next, id: id });
  });
}
