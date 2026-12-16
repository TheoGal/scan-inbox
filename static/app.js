// Built from @zxing/library v0.21.3 via esbuild — the official package ships no single-file
// ESM build, so this is a custom bundle of just the five exports we use. Note on licensing:
// the package's package.json declares MIT, but the LICENSE file it actually ships is
// Apache-2.0 (from the original Google ZXing project this is a JS port of) — see
// vendor/zxing.LICENSE, which is that file verbatim.
import { BrowserMultiFormatReader, DecodeHintType, BarcodeFormat } from '/vendor/zxing.min.js';
// Custom bundle of qrcode-generator (MIT, Kazuhiko Arase) via esbuild, with its official
// UTF-8 string-encoding add-on folded in — see vendor/qrcode.LICENSE. Tiny (~20KB), unlike
// the ZXing decoder, so it's loaded unconditionally for everyone rather than kept behind
// any native-API check.
import qrcode from '/vendor/qrcode.min.js';

const POLL_MS = 5000;       // how often the list refreshes while the tab is visible
const COOLDOWN_MS = 4000;   // a code must be out of view this long before it counts again
const PENDING_KEY = 'scan-inbox.pending';

const $ = (id) => document.getElementById(id);

/* Theme: dark is the default; the choice is remembered per browser. */
const themeToggle = $('theme-toggle');
function isLight() { return document.documentElement.dataset.theme === 'light'; }
function syncThemeLabel() { themeToggle.setAttribute('aria-label', isLight() ? 'Switch to dark theme' : 'Switch to light theme'); }
function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
themeToggle.addEventListener('click', () => {
  const light = !isLight();
  if (light) document.documentElement.dataset.theme = 'light'; else delete document.documentElement.dataset.theme;
  document.querySelector('meta[name=theme-color]').content = light ? '#d2e3f5' : '#0a1428';
  document.querySelector('meta[name=color-scheme]').content = light ? 'light' : 'dark';
  syncThemeLabel();
  try { localStorage.setItem('scan-inbox-theme', light ? 'light' : 'dark'); } catch { /* storage unavailable */ }
  if (els.qrDialog?.open) updateQr(); // redraw the open QR preview in the new colours
});
syncThemeLabel();
const els = {
  scanner: $('scanner'), viewfinder: $('viewfinder'), video: $('video'), idle: $('idle'),
  toggle: $('toggle'), status: $('status'),
  insertOpen: $('insert-open'), photoOpen: $('photo-open'), uploadOpen: $('upload-open'),
  photoInput: $('photo-input'), uploadInput: $('upload-input'),
  banner: $('banner'), bannerText: $('banner-text'), bannerReload: $('banner-reload'),
  list: $('list'), empty: $('empty'), pager: $('pager'), pagerNav: $('pager-nav'), newer: $('newer'), older: $('older'),
  range: $('range'), unseen: $('unseen'),
  insert: $('insert'), insertText: $('insert-text'),
  insertSave: $('insert-save'), insertCancel: $('insert-cancel'),
  detail: $('detail'), detailText: $('detail-text'), detailCopy: $('detail-copy'), detailClose: $('detail-close'),
  qrOpen: $('qr-open'), qrDialog: $('qr-dialog'), qrText: $('qr-text'), qrPreview: $('qr-preview'),
  qrEmpty: $('qr-empty'), qrError: $('qr-error'), qrClose: $('qr-close'), qrDownload: $('qr-download'),
  sourceControls: $('source-controls'),
  selectToggle: $('select-toggle'),
  deleteConfirm: $('delete-confirm'), deleteConfirmYes: $('delete-confirm-yes'), deleteConfirmCancel: $('delete-confirm-cancel'),
};

/* ---------- API ------------------------------------------------------- */

class SessionError extends Error {}

// redirect:'manual' + X-Requested-With: an expired Authelia session shows up as a
// 401 (or an opaque redirect) instead of silently following the login page.
async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    credentials: 'same-origin',
    redirect: 'manual',
    headers: {
      'X-Requested-With': 'XMLHttpRequest',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) {
    throw new SessionError('session expired');
  }
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
}

/* ---------- Scans that could not be sent yet -------------------------- */

const loadPending = () => {
  try { return JSON.parse(localStorage.getItem(PENDING_KEY)) || []; } catch { return []; }
};
const savePending = (items) => {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(items)); } catch { /* storage unavailable */ }
};

let flushing = false;
async function flushPending() {
  if (flushing) return;
  flushing = true;
  try {
    const queue = loadPending();
    while (queue.length) {
      try {
        await api('/api/scans', { method: 'POST', body: JSON.stringify(queue[0]) });
      } catch (e) {
        // A scan the server permanently rejects must not block the ones behind it.
        if (e.status !== 400 && e.status !== 413) throw e;
      }
      queue.shift();
      savePending(queue);
    }
  } finally {
    flushing = false;
  }
}

/* ---------- Banner / status ------------------------------------------- */

function showBanner(kind) {
  if (!kind) { els.banner.hidden = true; return; }
  const pending = loadPending().length;
  const kept = pending ? ` ${pending} unsent scan${pending === 1 ? ' is' : 's are'} kept on this device.` : '';
  els.bannerText.textContent = kind === 'auth'
    ? `Your session expired. Reload to sign in again.${kept}`
    : `Can't reach the server.${kept} It will retry automatically.`;
  els.bannerReload.hidden = kind !== 'auth';
  els.banner.hidden = false;
}
els.bannerReload.addEventListener('click', () => location.reload());

let statusTimer;
function setStatus(message) {
  els.status.textContent = message;
  clearTimeout(statusTimer);
  if (message) statusTimer = setTimeout(() => { els.status.textContent = ''; }, 3000);
}

function handleError(error) {
  showBanner(error instanceof SessionError ? 'auth' : 'offline');
}

/* ---------- List + paging --------------------------------------------- */

const desktop = window.matchMedia('(pointer: fine)');
const MOBILE_PER_PAGE = 10;
const ROW_REM = 2.75; // desktop row height; keep in sync with --row-h in style.css

let latest = [];        // newest data from the server
let view = [];          // what the pager is paging through (newest first)
let page = 0;
let unseen = 0;         // scans that arrived while browsing an older page
let loaded = false;
let hasData = false;   // true as soon as the first server response arrives, whether empty or not
let selectionMode = false;
const selectedIds = new Set();
let knownIds = new Set();
let lastSig = '';

function perPage() {
  if (!desktop.matches) return MOBILE_PER_PAGE;
  const rowPx = ROW_REM * parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Math.max(1, Math.floor(els.list.clientHeight / rowPx));
}

function whenLabel(ts) {
  const date = new Date(ts * 1000);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const day = date.toDateString() === new Date().toDateString()
    ? 'today'
    : date.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return [time, day];
}

function asHttpUrl(text) {
  if (/\s/.test(text.trim())) return null;
  try {
    const url = new URL(text.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    const label = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = label; }, 1200);
  } catch {
    setStatus('Copy failed. Select the text manually.');
  }
}

function openDetail(text) {
  els.detailText.textContent = text;
  els.detail.showModal();
}
els.detailCopy.addEventListener('click', () => copyText(els.detailText.textContent, els.detailCopy));
els.detailClose.addEventListener('click', () => els.detail.close());
// Deliberately no outside-click-to-close: a dialog only closes via its own
// button (or Escape, which stays as the browser's native dialog behavior).

/* ---------- Bulk select / delete ---------------------------------------- */

function exitSelectionMode() {
  selectionMode = false;
  selectedIds.clear();
  els.selectToggle.classList.remove('on');
  render();
}

// Switching to any other toolbar action drops selection mode entirely, selections
// included — captured (not bubble) so this runs before that button's own handler,
// and excludes select-toggle itself and the pager, which stays usable mid-selection
// (selections are tracked by scan id, so paging to tick more rows elsewhere works).
els.sourceControls.addEventListener('click', (e) => {
  if (!selectionMode) return;
  const btn = e.target.closest('button');
  if (btn && btn !== els.selectToggle) exitSelectionMode();
}, true);

els.selectToggle.addEventListener('click', () => {
  if (!selectionMode) {
    selectionMode = true;
    selectedIds.clear();
    els.selectToggle.classList.add('on');
    render();
    return;
  }
  if (selectedIds.size === 0) {
    exitSelectionMode();
    return;
  }
  els.deleteConfirm.showModal();
});

els.deleteConfirmCancel.addEventListener('click', () => {
  els.deleteConfirm.close();
  exitSelectionMode();
});


els.deleteConfirmYes.addEventListener('click', async () => {
  els.deleteConfirmYes.disabled = true;
  const ids = [...selectedIds];
  const results = await Promise.allSettled(
    ids.map((id) => api(`/api/scans/${id}`, { method: 'DELETE' })),
  );
  els.deleteConfirmYes.disabled = false;
  els.deleteConfirm.close();
  exitSelectionMode();
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) handleError(failed.reason);
  refresh(true);
});

function scanRow(scan, isNew) {
  const li = document.createElement('li');
  li.className = 'scan' + (isNew ? ' new' : '');

  const when = document.createElement('div');
  when.className = 'when';
  const [time, day] = whenLabel(scan.ts);
  when.append(time, document.createElement('br'), ' ', day);

  const body = document.createElement('div');
  body.className = 'body';
  const payload = document.createElement('p');
  payload.className = 'payload';
  const href = asHttpUrl(scan.text);
  if (href) {
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = scan.text;
    payload.append(a);
  } else {
    payload.textContent = scan.text;
  }
  payload.title = scan.text;
  payload.addEventListener('click', (e) => {
    if (desktop.matches && !selectionMode && !e.target.closest('a')) openDetail(scan.text);
  });

  const actions = document.createElement('div');
  actions.className = 'actions';

  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = 'Copy';
  copy.addEventListener('click', () => copyText(scan.text, copy));

  const del = document.createElement('button');
  del.type = 'button';
  del.textContent = 'Delete';
  del.addEventListener('click', async () => {
    if (!del.dataset.armed) {
      del.dataset.armed = '1';
      del.textContent = 'Confirm delete';
      setTimeout(() => { delete del.dataset.armed; del.textContent = 'Delete'; }, 3000);
      return;
    }
    try {
      await api(`/api/scans/${scan.id}`, { method: 'DELETE' });
      refresh(true);
    } catch (error) {
      handleError(error);
    }
  });

  actions.append(copy, del);
  body.append(payload, actions);

  if (selectionMode) {
    const select = document.createElement('div');
    select.className = 'select';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selectedIds.has(scan.id);
    checkbox.setAttribute('aria-label', 'Select this scan');
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedIds.add(scan.id); else selectedIds.delete(scan.id);
    });
    select.append(checkbox);
    li.append(select, when, body);
  } else {
    li.append(when, body);
  }
  return li;
}

function render() {
  els.list.classList.toggle('selecting', selectionMode);
  const size = perPage();
  const pages = Math.max(1, Math.ceil(view.length / size));
  page = Math.min(page, pages - 1);
  const slice = view.slice(page * size, page * size + size);

  const fragment = document.createDocumentFragment();
  for (const scan of slice) fragment.append(scanRow(scan, loaded && !knownIds.has(scan.id)));
  els.list.replaceChildren(fragment);

  els.empty.hidden = !hasData || view.length > 0;
  // Desktop keeps this row up permanently — it's the GitHub link's home, not just
  // a pager, and it reuses space already reserved rather than adding a new row.
  // The Newer/Older group within it still disappears exactly as before when
  // there's nothing to page through; only the icon's row survives that.
  const needsPaging = view.length > size || unseen;
  els.pager.hidden = desktop.matches ? false : !needsPaging;
  els.pagerNav.hidden = !needsPaging;
  els.range.textContent = view.length ? `${page * size + 1}-${page * size + slice.length} of ${view.length}` : '';
  els.newer.disabled = page === 0;
  els.older.disabled = page >= pages - 1;
  els.unseen.hidden = !unseen;
  els.unseen.textContent = `${unseen} new`;
}

// While browsing an older page the view stays put; new scans are announced instead of shifting rows.
function applyData(scans, force) {
  latest = scans;
  hasData = true;
  if (page === 0 || force) {
    view = scans;
    unseen = 0;
  } else {
    const have = new Set(view.map((s) => s.id));
    unseen = scans.filter((s) => !have.has(s.id)).length;
    if (!unseen) view = scans;
  }
  render();
  loaded = true;
  knownIds = new Set(view.map((s) => s.id));
}

function goTo(target) {
  page = target;
  if (page === 0) applyData(latest, true); else render();
}
els.newer.addEventListener('click', () => goTo(page - 1));
els.older.addEventListener('click', () => goTo(page + 1));
els.unseen.addEventListener('click', () => goTo(0));

document.addEventListener('keydown', (e) => {
  if (!desktop.matches || document.querySelector('dialog[open]') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'ArrowLeft' && !els.newer.disabled) els.newer.click();
  if (e.key === 'ArrowRight' && !els.older.disabled) els.older.click();
});

// Re-fit the page size when the window is resized or zoomed.
let lastSize = 0;
new ResizeObserver(() => {
  const size = perPage();
  if (size !== lastSize) { lastSize = size; render(); }
}).observe(els.list);
desktop.addEventListener('change', render);

async function refresh(force = false) {
  try {
    await flushPending();
    const head = await api('/api/scans/latest');
    const signature = `${head.id}:${head.count}`;
    if (force || signature !== lastSig) {
      const { scans } = await api('/api/scans');
      lastSig = signature;
      applyData(scans, force);
    }
    showBanner(null);
  } catch (error) {
    handleError(error);
  }
}

let pollTimer;
function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (document.visibilityState === 'visible') await refresh();
    schedulePoll();
  }, POLL_MS);
}

/* ---------- Scanning -------------------------------------------------- */

let scanning = false;
let lastText = '';
let lastSeen = 0;

async function save(text) {
  const ts = Math.floor(Date.now() / 1000);
  try {
    await api('/api/scans', { method: 'POST', body: JSON.stringify({ text, ts }) });
    setStatus('Saved');
  } catch (error) {
    savePending([...loadPending(), { text, ts }]);
    setStatus('Not sent yet');
    handleError(error);
    return;
  }
  refresh();
}

function onDecode(result) {
  const text = result.data;
  if (!text) return;
  const now = Date.now();
  const repeat = text === lastText && now - lastSeen < COOLDOWN_MS;
  lastText = text;
  lastSeen = now; // keeps extending while the same code stays in view
  if (repeat) return;

  els.viewfinder.classList.add('hit');
  setTimeout(() => els.viewfinder.classList.remove('hit'), 500);
  if (navigator.vibrate) navigator.vibrate(60);
  save(text);
}

function cameraMessage(error) {
  const name = error && error.name;
  if (name === 'NotAllowedError') return 'Camera blocked. Allow it in the browser’s site settings.';
  if (name === 'NotFoundError') return 'No camera found.';
  if (name === 'NotReadableError') return 'Camera is in use by another app.';
  return String((error && error.message) || error || 'Could not start the camera.');
}

function setScanning(on) {
  scanning = on;
  els.viewfinder.classList.toggle('on', on);
  const label = on ? 'Stop camera' : 'Start camera';
  els.toggle.setAttribute('aria-label', label);
  els.toggle.title = label;
  els.toggle.classList.toggle('on', on);
}

// Prefer the browser's native BarcodeDetector (fast, on-device) when it's available —
// currently Android Chrome only. Everywhere else (desktop, iOS Safari), fall back to the
// bundled ZXing decoder, which reads the same set of formats, just in JavaScript.
const WANTED_FORMATS = ['qr_code', 'data_matrix', 'aztec', 'pdf417', 'code_128', 'code_39', 'ean_13', 'ean_8', 'upc_a', 'itf'];
const ZXING_FORMATS = [
  BarcodeFormat.QR_CODE, BarcodeFormat.DATA_MATRIX, BarcodeFormat.AZTEC, BarcodeFormat.PDF_417,
  BarcodeFormat.CODE_128, BarcodeFormat.CODE_39, BarcodeFormat.EAN_13, BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A, BarcodeFormat.ITF,
];

let detector = null;
// Two ZXing readers, not one: TRY_HARDER makes a real difference decoding a single still
// photo (confirmed directly against the library — a barcode photo that failed without it
// decoded correctly with it on), but it's noticeably slower, which is fine once per upload
// and wasteful dozens of times a second during live scanning, which gets many attempts anyway.
let zxingLive = null;
let zxingStill = null;
let stream = null;
let loopId = 0;
let engineReady = false;

async function initEngine() {
  if (engineReady) return;
  engineReady = true;
  try {
    if ('BarcodeDetector' in window) {
      const supported = await BarcodeDetector.getSupportedFormats();
      if (supported.includes('data_matrix')) {
        detector = new BarcodeDetector({ formats: WANTED_FORMATS.filter((f) => supported.includes(f)) });
      }
    }
  } catch { detector = null; }
  if (!detector) {
    zxingLive = new BrowserMultiFormatReader(new Map([[DecodeHintType.POSSIBLE_FORMATS, ZXING_FORMATS]]));
    zxingStill = new BrowserMultiFormatReader(new Map([
      [DecodeHintType.POSSIBLE_FORMATS, ZXING_FORMATS],
      [DecodeHintType.TRY_HARDER, true],
    ]));
  }
}

// One decode attempt against whichever engine is active; both resolve to a string or null,
// so the caller (the live-scan tick loop, and decodeImage for stills) doesn't need to care which.
async function attemptDecode(source, { thorough = false } = {}) {
  if (detector) {
    const codes = await detector.detect(source);
    return codes[0]?.rawValue || null;
  }
  try {
    return (thorough ? zxingStill : zxingLive).decode(source).getText();
  } catch {
    return null; // no code in this frame/image — expected, not an error
  }
}

async function startNative(deviceId) {
  stream = await navigator.mediaDevices.getUserMedia({
    video: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } }),
      width: { ideal: 1920 },
      height: { ideal: 1080 },
    },
  });
  els.video.srcObject = stream;
  await els.video.play();
  setupZoom();
  const run = ++loopId;
  const tick = async () => {
    if (run !== loopId) return;
    try {
      if (els.video.readyState >= 2) {
        const text = await attemptDecode(els.video);
        if (text) onDecode({ data: text });
      }
    } catch (e) { setStatus(String((e && e.message) || e)); }
    setTimeout(tick, 120);
  };
  tick();
}

function stopNative() {
  loopId++;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  els.video.srcObject = null;
}

/* ---------- Camera zoom ------------------------------------------------
   Zoom is controlled by a two-finger pinch directly on the camera preview.
   Browser/page zoom remains disabled; only the camera track is changed here.
*/

function currentTrack() {
  const t = els.video.srcObject && els.video.srcObject.getVideoTracks()[0];
  return t && t.readyState === 'live' ? t : null;
}

let zoomCaps = null;
let currentZoom = 1;
const pinchPointers = new Map();
let pinchStartDistance = 0;
let pinchStartZoom = 1;
let pinchActive = false;
let zoomApplyTimer = null;

function setupZoom() {
  const track = currentTrack();
  const caps = track && track.getCapabilities ? track.getCapabilities() : null;
  zoomCaps = caps && caps.zoom && caps.zoom.min !== caps.zoom.max ? caps.zoom : null;
  if (!zoomCaps) return;
  const settings = track.getSettings ? track.getSettings() : {};
  currentZoom = Number(settings.zoom ?? zoomCaps.min);
}

function clampZoom(value) {
  if (!zoomCaps) return value;
  return Math.min(zoomCaps.max, Math.max(zoomCaps.min, value));
}

function pointerDistance() {
  const points = [...pinchPointers.values()];
  if (points.length < 2) return 0;
  return Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
}

function applyPinchZoom(value) {
  const track = currentTrack();
  if (!track || !zoomCaps) return;
  const next = clampZoom(value);
  currentZoom = next;
  clearTimeout(zoomApplyTimer);
  zoomApplyTimer = setTimeout(() => {
    track.applyConstraints({ advanced: [{ zoom: next }] }).catch(() => {});
  }, 0);
}

els.viewfinder.addEventListener('pointerdown', (event) => {
  if (!scanning || !zoomCaps) return;
  pinchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  els.viewfinder.setPointerCapture?.(event.pointerId);
  if (pinchPointers.size === 2) {
    pinchActive = true;
    pinchStartDistance = pointerDistance();
    pinchStartZoom = currentZoom;
    event.preventDefault();
  }
});

els.viewfinder.addEventListener('pointermove', (event) => {
  if (!pinchPointers.has(event.pointerId)) return;
  pinchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (!pinchActive || pinchPointers.size < 2 || !pinchStartDistance) return;
  const distance = pointerDistance();
  const ratio = distance / pinchStartDistance;
  applyPinchZoom(pinchStartZoom * ratio);
  event.preventDefault();
});

function endPinch(event) {
  pinchPointers.delete(event.pointerId);
  if (pinchPointers.size < 2) pinchActive = false;
}
els.viewfinder.addEventListener('pointerup', endPinch);
els.viewfinder.addEventListener('pointercancel', endPinch);
els.viewfinder.addEventListener('pointerleave', (event) => {
  if (event.pointerType !== 'touch') endPinch(event);
});

async function decodeImage(image) {
  await initEngine();
  return attemptDecode(image, { thorough: true });
}

async function scanStillFile(file) {
  if (!file) return;
  setStatus('Scanning image…');
  const url = URL.createObjectURL(file);
  try {
    // An HTMLImageElement, not an ImageBitmap: the native detector accepts either, but the
    // ZXing fallback only knows how to size an <img> or a live <video> frame — handing it a
    // bitmap silently decoded a blank 0x0 canvas every time, regardless of the file's content.
    const img = new Image();
    img.src = url;
    await img.decode();
    const text = await decodeImage(img);
    if (!text) {
      setStatus('No barcode or QR code found.');
      return;
    }
    onDecode({ data: text });
  } catch (error) {
    setStatus(`Could not scan image: ${error.message || error}`);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function startCamera() {
  els.toggle.disabled = true;
  try {
    await initEngine();
    await startNative();
    setScanning(true);
  } catch (error) {
    stopNative();
    setStatus(cameraMessage(error));
  } finally {
    els.toggle.disabled = false;
  }
}

function stopCamera() {
  stopNative();
  setScanning(false);
  zoomCaps = null;
  pinchPointers.clear();
  pinchActive = false;
}

els.toggle.addEventListener('click', () => (scanning ? stopCamera() : startCamera()));

// Release the camera when the tab is hidden (battery, privacy indicator).
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && scanning) stopCamera();
  if (document.visibilityState === 'visible') refresh();
});

async function setupScanner() {
  // The camera is for phones/tablets only; on a mouse-driven desktop the section stays hidden.
  if (!window.matchMedia('(pointer: coarse)').matches) {
    els.scanner.hidden = true;
    return;
  }
  if (!window.isSecureContext) {
    els.scanner.hidden = true;
    return;
  }
  let hasCamera = false;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    hasCamera = devices.some((d) => d.kind === 'videoinput');
  } catch { /* treat as no camera */ }
  els.scanner.hidden = !hasCamera;
}

/* ---------- Still images ------------------------------------------------ */

els.photoOpen.addEventListener('click', () => {
  // On phones this invokes the system camera. The returned photo is scanned
  // as an image, independently of the live camera preview.
  els.photoInput.value = '';
  els.photoInput.click();
});
els.photoInput.addEventListener('change', () => {
  const file = els.photoInput.files?.[0];
  if (file) scanStillFile(file);
});

els.uploadOpen.addEventListener('click', () => {
  els.uploadInput.value = '';
  els.uploadInput.click();
});
els.uploadInput.addEventListener('change', () => {
  const file = els.uploadInput.files?.[0];
  if (file) scanStillFile(file);
});

els.video.addEventListener('dblclick', (event) => event.preventDefault());

/* ---------- Insert text manually --------------------------------------- */

els.insertOpen.addEventListener('click', () => {
  els.insertText.value = '';
  els.insert.showModal();
  els.insertText.focus();
});
els.insertCancel.addEventListener('click', () => els.insert.close());

async function saveInserted() {
  const text = els.insertText.value.trim();
  if (!text) { els.insertText.focus(); return; }
  els.insertSave.disabled = true;
  await save(text); // on failure it is queued on this device and the banner explains
  els.insertSave.disabled = false;
  els.insert.close();
}
els.insertSave.addEventListener('click', saveInserted);
els.insertText.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveInserted(); }
});

/* ---------- QR code generator -------------------------------------------
   Pure client-side, nothing is saved: pasting an existing scan's text here
   (or typing anything new) just renders it as a QR to view or download —
   a separate thing from Insert text, which actually adds a new scan. */

const QR_MARGIN = 2; // quiet-zone modules on each side; real scanners expect one

// Builds the on-screen SVG: adjacent dark modules in a row are merged into a
// single wide rect rather than one <rect> per module, which keeps a dense
// code's markup light. The library's own matrix (isDark/getModuleCount) is
// reused for the PNG export too, so both paths always agree pixel for pixel.
function qrToSvg(qr) {
  const n = qr.getModuleCount();
  const size = n + QR_MARGIN * 2;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  const bg = document.createElementNS(svg.namespaceURI, 'rect');
  bg.setAttribute('width', size);
  bg.setAttribute('height', size);
  bg.setAttribute('fill', cssVar('--qr-bg'));
  svg.append(bg);
  for (let row = 0; row < n; row++) {
    let col = 0;
    while (col < n) {
      if (!qr.isDark(row, col)) { col++; continue; }
      const start = col;
      while (col < n && qr.isDark(row, col)) col++;
      const rect = document.createElementNS(svg.namespaceURI, 'rect');
      rect.setAttribute('x', start + QR_MARGIN);
      rect.setAttribute('y', row + QR_MARGIN);
      rect.setAttribute('width', col - start);
      rect.setAttribute('height', 1);
      rect.setAttribute('fill', cssVar('--qr-ink'));
      svg.append(rect);
    }
  }
  return svg;
}

// Builds a QR instance for the given text, or returns null if it's too long
// to encode at all (the library throws a plain string, not an Error, when
// even the largest QR version can't fit the data).
function buildQr(text) {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr;
  } catch {
    return null;
  }
}

let qrDebounce;
function updateQr() {
  const text = els.qrText.value.trim();
  els.qrPreview.querySelector('svg')?.remove();
  if (!text) {
    els.qrEmpty.hidden = false;
    els.qrError.hidden = true;
    els.qrDownload.disabled = true;
    return;
  }
  const qr = buildQr(text);
  if (!qr) {
    els.qrEmpty.hidden = true;
    els.qrError.hidden = false;
    els.qrDownload.disabled = true;
    return;
  }
  els.qrEmpty.hidden = true;
  els.qrError.hidden = true;
  els.qrDownload.disabled = false;
  els.qrPreview.append(qrToSvg(qr));
}

els.qrOpen.addEventListener('click', () => {
  els.qrText.value = '';
  updateQr();
  els.qrDialog.showModal();
  els.qrText.focus();
});
els.qrClose.addEventListener('click', () => els.qrDialog.close());

els.qrText.addEventListener('input', () => {
  clearTimeout(qrDebounce);
  qrDebounce = setTimeout(updateQr, 150);
});

els.qrDownload.addEventListener('click', () => {
  const qr = buildQr(els.qrText.value.trim());
  if (!qr) return; // button is disabled whenever this would happen; just a safety net
  const n = qr.getModuleCount();
  const cell = Math.max(4, Math.round(640 / (n + QR_MARGIN * 2)));
  const size = (n + QR_MARGIN * 2) * cell;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = cssVar('--qr-bg');
  ctx.fillRect(0, 0, size, size);
  // Modules are drawn from (0,0); offset so the quiet-zone margin matches the SVG preview.
  ctx.translate(QR_MARGIN * cell, QR_MARGIN * cell);
  ctx.fillStyle = cssVar('--qr-ink');
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      if (qr.isDark(row, col)) ctx.fillRect(col * cell, row * cell, cell, cell);
    }
  }
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'scan-inbox-qr.png';
    a.click();
    URL.revokeObjectURL(url);
  });
});

/* ---------- Boot ------------------------------------------------------ */

setupScanner();
refresh();
schedulePoll();
