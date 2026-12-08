'use strict';
const { app, BrowserWindow, Tray, Menu, nativeImage, dialog, ipcMain, desktopCapturer, screen, session, powerSaveBlocker, systemPreferences, safeStorage, shell } = require('electron');
const path = require('path');
const WebSocket = require('ws');
const { Config, normalizeServerUrl } = require('./config');
const { InputHelper, toHelperCommand } = require('./input');

const REAUTH_WINDOW_MS = 120000; // quick reconnects from the same viewer don't re-prompt
let config, tray, ws = null, captureWin = null, pairWin = null, helper;
let status = 'Starting…', backoff = 2000, reconnectTimer = null, stopReconnect = false;
let current = null;            // active session { sid, viewer, bounds }
let lastApproved = null;       // { viewer, at }
const pending = new Set();     // session ids awaiting the user's decision

if (process.platform !== 'darwin') { console.error('MacLink agent only runs on macOS.'); app.exit(1); }
if (!app.requestSingleInstanceLock()) app.exit(0);
if (app.dock) app.dock.hide(); // menu-bar app, runs in the background

// ---------------------------------------------------------------- permissions
const perms = () => ({ screen: systemPreferences.getMediaAccessStatus('screen') === 'granted', accessibility: systemPreferences.isTrustedAccessibilityClient(false) });
async function promptForPermissions() {
  const p = perms();
  if (!p.accessibility) systemPreferences.isTrustedAccessibilityClient(true); // shows the official macOS prompt
  if (!p.screen) await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {}); // triggers the Screen Recording prompt
  return perms();
}
function reportStatus() { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'status', permissions: perms() })); }

// ---------------------------------------------------------------- tray
function setStatus(s) { status = s; buildTray(); }
function buildTray() {
  if (!tray) { tray = new Tray(nativeImage.createEmpty()); }
  tray.setTitle(current ? '🔴 MacLink' : (ws && ws.readyState === WebSocket.OPEN ? '🟢 MacLink' : '⚪️ MacLink'));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: status, enabled: false },
    { type: 'separator' },
    { label: 'Stop sharing now', enabled: !!current, click: () => endSession('stopped-on-mac', true) },
    { label: config && config.paired ? 'Re-pair with website…' : 'Pair with website…', click: openPair },
    { label: 'Check permissions…', click: checkPermissions },
    { label: 'Launch at login', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked }) },
    { label: 'Allow access without approval', type: 'checkbox', enabled: !!(config && config.paired), checked: !!(config && config.unattended), click: toggleUnattended },
    { label: 'Forget this pairing', enabled: !!(config && config.paired), click: forget },
    { type: 'separator' },
    { label: 'Quit MacLink', click: () => app.quit() },
  ]));
}
async function checkPermissions() {
  const p = await promptForPermissions();
  const r = await dialog.showMessageBox({ type: p.screen && p.accessibility ? 'info' : 'warning', message: 'macOS permissions',
    detail: `Screen Recording: ${p.screen ? 'granted' : 'NOT granted'}\nAccessibility (mouse & keyboard control): ${p.accessibility ? 'granted' : 'NOT granted'}\n\nGrant them in System Settings → Privacy & Security, then restart MacLink.`,
    buttons: ['OK', 'Open Privacy settings'], defaultId: 0 });
  if (r.response === 1) shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy');
  reportStatus();
}
async function toggleUnattended(item) {
  let on = item.checked;
  if (on) {
    app.focus({ steal: true });
    const r = await dialog.showMessageBox({ type: 'warning', message: 'Allow access without approval?', detail: 'Anyone who signs in to your MacLink website can then see and control this Mac without a prompt. Use a strong, unique password.', buttons: ['Cancel', 'Allow'], defaultId: 0, cancelId: 0 });
    on = r.response === 1;
  }
  config.setUnattended(on); buildTray();
}
function forget() { endSession('forgotten', true); stopReconnect = true; if (ws) ws.close(); config.clear(); setStatus('Not paired'); }

// ---------------------------------------------------------------- windows
const webPrefs = { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true };
function lock(win) {
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}
function createCaptureWin() {
  captureWin = new BrowserWindow({ show: false, webPreferences: { ...webPrefs, backgroundThrottling: false } });
  lock(captureWin);
  captureWin.loadFile(path.join(__dirname, 'renderer', 'capture.html'));
  return new Promise((r) => captureWin.webContents.once('did-finish-load', r));
}
function openPair() {
  if (pairWin) return pairWin.focus();
  pairWin = new BrowserWindow({ width: 420, height: 420, resizable: false, title: 'Pair this Mac', webPreferences: webPrefs });
  lock(pairWin);
  pairWin.loadFile(path.join(__dirname, 'renderer', 'pair.html'));
  pairWin.on('closed', () => { pairWin = null; });
  app.focus({ steal: true });
}

// ---------------------------------------------------------------- pairing
ipcMain.handle('pair:submit', (e, { serverUrl, code, name }) => {
  if (!pairWin || e.sender !== pairWin.webContents) return { ok: false, error: 'Not allowed' };
  return new Promise((resolve) => {
    let urls;
    try { urls = normalizeServerUrl(serverUrl); } catch (err) { return resolve({ ok: false, error: err.message }); }
    const sock = new WebSocket(urls.wsUrl, { handshakeTimeout: 10000 });
    const finish = (r) => { clearTimeout(timer); try { sock.close(); } catch { /* ignore */ } resolve(r); };
    const timer = setTimeout(() => finish({ ok: false, error: 'Timed out talking to the server' }), 15000);
    sock.on('open', () => sock.send(JSON.stringify({ type: 'pair', code: String(code).trim(), name: String(name).slice(0, 40) })));
    sock.on('error', () => finish({ ok: false, error: 'Could not reach the server' }));
    sock.on('message', (data) => {
      let m; try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.type === 'paired') {
        try { config.setPairing({ wsUrl: urls.wsUrl, deviceId: m.deviceId, token: m.token, name }); } catch (err) { return finish({ ok: false, error: err.message }); }
        finish({ ok: true }); stopReconnect = false; connect();
      } else if (m.type === 'error') {
        finish({ ok: false, error: m.code === 'rate-limited' ? 'Too many wrong codes. Try again later.' : 'Wrong or expired pairing code' });
      }
    });
  });
});

// ---------------------------------------------------------------- server connection
function connect() {
  clearTimeout(reconnectTimer);
  if (stopReconnect || !config.paired) return setStatus(config.paired ? 'Stopped' : 'Not paired — use “Pair with website…”');
  const sock = (ws = new WebSocket(config.wsUrl, { handshakeTimeout: 10000, maxPayload: 64 * 1024 }));
  setStatus('Connecting…');
  sock.on('open', () => sock.send(JSON.stringify({ type: 'auth', deviceId: config.deviceId, token: config.token })));
  sock.on('message', (data) => { let m; try { m = JSON.parse(data.toString()); } catch { return; } onServer(m).catch((e) => console.error(e)); });
  sock.on('error', () => {});
  sock.on('close', () => {
    if (ws !== sock) return;
    endSession('server-disconnected', false);
    ws = null;
    if (stopReconnect) return;
    setStatus('Offline — retrying…');
    reconnectTimer = setTimeout(connect, backoff + Math.random() * 500);
    backoff = Math.min(backoff * 2, 30000);
  });
}
const out = (o) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };

async function onServer(m) {
  switch (m.type) {
    case 'ready': backoff = 2000; setStatus(`Online as “${config.name}” — waiting`); reportStatus(); break;
    case 'error':
      if (m.code === 'bad-credentials') { stopReconnect = true; config.clear(); setStatus('Pairing was removed. Pair again.'); dialog.showMessageBox({ type: 'warning', message: 'This Mac is no longer paired', detail: 'The website no longer recognizes this device. Pair it again from the menu.' }); }
      break;
    case 'revoked': stopReconnect = true; endSession('revoked', false); config.clear(); setStatus('Removed from website — pair again'); break;
    case 'replaced': stopReconnect = true; setStatus('Another MacLink instance took over'); break;
    case 'session-request': await onRequest(m); break;
    case 'signal': if (current && current.sid === m.sid && captureWin) captureWin.webContents.send('signal', m.data); break;
    case 'session-end': pending.delete(m.sid); if (current && current.sid === m.sid) endSession('remote-ended', false); break;
  }
}

async function onRequest(m) {
  if (current) return out({ type: 'session-deny', sid: m.sid, reason: 'busy' });
  const p = perms();
  if (!p.screen || !p.accessibility) {
    out({ type: 'session-deny', sid: m.sid, reason: 'permissions' });
    await checkPermissions();
    return;
  }
  const viewer = String(m.viewer || 'someone').slice(0, 60);
  pending.add(m.sid);
  const quick = lastApproved && lastApproved.viewer === viewer && Date.now() - lastApproved.at < REAUTH_WINDOW_MS;
  if (!quick && !config.unattended) {
    app.focus({ steal: true });
    const r = await dialog.showMessageBox({ type: 'question', message: `Allow “${viewer}” to view and control this Mac?`,
      detail: 'They will see your whole screen and can use your mouse and keyboard until you stop sharing (menu bar → “Stop sharing now”).',
      buttons: ['Deny', 'Allow'], defaultId: 0, cancelId: 0 });
    if (r.response !== 1) { pending.delete(m.sid); return out({ type: 'session-deny', sid: m.sid, reason: 'denied' }); }
  }
  if (!pending.delete(m.sid)) return; // request expired while the dialog was open
  await startSession(m, viewer);
}

async function startSession(m, viewer) {
  const display = screen.getPrimaryDisplay();
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
  const src = sources.find((s) => s.display_id === String(display.id)) || sources[0];
  if (!src) return out({ type: 'session-deny', sid: m.sid, reason: 'no-screen' });
  current = { sid: m.sid, viewer, bounds: display.bounds };
  lastApproved = { viewer, at: Date.now() };
  helper.start();
  out({ type: 'session-accept', sid: m.sid });
  captureWin.webContents.send('start', { sid: m.sid, sourceId: src.id, iceServers: Array.isArray(m.iceServers) ? m.iceServers : [] });
  setStatus(`Being controlled by ${viewer}`);
}

function endSession(reason, notify) {
  if (!current) return;
  const sid = current.sid;
  current = null;
  if (captureWin) captureWin.webContents.send('stop');
  helper.send({ k: 'reset' });
  if (notify) out({ type: 'session-end', sid, reason });
  setStatus(ws && ws.readyState === WebSocket.OPEN ? 'Online — waiting' : 'Offline');
}

// ---------------------------------------------------------------- renderer IPC (capture window only)
const fromCapture = (e) => captureWin && e.sender === captureWin.webContents;
ipcMain.on('signal-out', (e, sid, data) => { if (fromCapture(e) && current && current.sid === sid) out({ type: 'signal', sid, data }); });
ipcMain.on('input', (e, msg) => { if (fromCapture(e) && current) helper.send(toHelperCommand(msg, current.bounds)); });
ipcMain.on('peer-state', (e, st) => { if (fromCapture(e) && (st === 'failed' || st === 'closed')) endSession('peer-' + st, true); });

// ---------------------------------------------------------------- startup
app.whenReady().then(async () => {
  config = new Config(app.getPath('userData'), safeStorage);
  helper = new InputHelper(path.join(__dirname, '..', 'bin', 'input-helper'));
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(permission === 'media' && !!captureWin && wc === captureWin.webContents));
  buildTray();
  powerSaveBlocker.start('prevent-app-suspension'); // stops idle sleep while MacLink runs
  await createCaptureWin();
  const p = perms();
  if (!p.screen || !p.accessibility) await checkPermissions();
  if (config.paired) connect(); else { setStatus('Not paired — use “Pair with website…”'); openPair(); }
});
app.on('window-all-closed', () => { /* keep running in the menu bar */ });
app.on('before-quit', () => { stopReconnect = true; endSession('quit', true); if (helper) helper.stop(); });
