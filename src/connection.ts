/**
 * WhatsApp connection, via WAHA (WhatsApp HTTP API) running the GOWS engine.
 *
 * WAHA (a local Docker container, see waha/docker-compose.yaml) owns the
 * WhatsApp session and reconnects it by itself. This module:
 *   - listens to WAHA's websocket for realtime events and feeds them to WahaClient
 *   - tracks the session status (WORKING / STARTING / FAILED / SCAN_QR_CODE ...)
 *   - keeps the same exports the bot always used (getSocket, isStable, ...)
 *
 * There is no "max reconnect attempts": both
 * the websocket and the session are retried forever.
 */
import { checkIfCurrentlyShabbat } from './shabbatLocker';
import { handleRealtimeJoinRequest, isJoinRequestProcessingEnabled } from './joinRequestProcessor';
import { handleGroupParticipantsUpdate } from './blacklist';
import { WhatsAppClient, WahaClient } from './whatsapp';
import { getWahaConfig, wahaRequest, wahaWebsocketUrl, WahaError } from './whatsapp/waha-http';
import { fromWahaChatId } from './whatsapp/convert';

const ts = () => new Date().toISOString();

const WAHA_EVENTS = [
  'session.status',
  'message.any',
  'message.reaction',
  'message.edited',
  'poll.vote',
  'group.v2.participants',
  'group.v2.participants.join-request',
  'group.v2.update',
  'group.v2.join',
  'group.v2.leave',
];

const STATUS_POLL_MS = 20_000;
const STABLE_AFTER_MS = 10_000;
const SESSION_RESTART_MIN_INTERVAL_MS = 60_000;

let sock: WahaClient | null = null;
let sessionStatus = 'UNKNOWN';
let isStableConnection = false;
let stableConnectionTimer: NodeJS.Timeout | null = null;
let earlyShabbatTimer: NodeJS.Timeout | null = null;
let lastConnectedAt: number | null = null;
let botJid: string | null = null;
let botLid: string | null = null;

let ws: any = null;
let wsOpen = false;
let wsReconnectAttempts = 0;
let wsReconnectTimer: NodeJS.Timeout | null = null;
let statusPoller: NodeJS.Timeout | null = null;
let handlersAttached = false;
let lastSessionRestartAt = 0;
let lastNoticeAt = 0;
let lastNoticeKey = '';
let lastEventAt = 0;
const eventCounts: Record<string, number> = {};

/** Realtime event statistics (exposed through /api/health for diagnosing a silent bot). */
export function getConnectionStats(): { sessionStatus: string; websocketOpen: boolean; lastEventAt: number; eventCounts: Record<string, number> } {
  return { sessionStatus, websocketOpen: wsOpen, lastEventAt, eventCounts: { ...eventCounts } };
}

export type MessageHandler = (sock: WhatsAppClient) => void;
export type StabilityCallback = () => void | Promise<void>;

let onConnectedCallback: MessageHandler | null = null;
let onStabilityCallback: StabilityCallback | null = null;

/**
 * Register a callback to be called when connection becomes stable
 * Used for processing pending responses after reconnection
 */
export function setOnStabilityCallback(callback: StabilityCallback): void {
  onStabilityCallback = callback;
}

/** Log a recurring condition at most once per interval (unless it changes). */
function notice(key: string, message: string, everyMs = 5 * 60_000): void {
  if (key === lastNoticeKey && Date.now() - lastNoticeAt < everyMs) return;
  lastNoticeKey = key;
  lastNoticeAt = Date.now();
  console.log(`[${ts()}] ${message}`);
}

function clearTimers(): void {
  if (stableConnectionTimer) clearTimeout(stableConnectionTimer);
  if (earlyShabbatTimer) clearTimeout(earlyShabbatTimer);
  stableConnectionTimer = null;
  earlyShabbatTimer = null;
}

async function loadIdentity(): Promise<void> {
  const { session } = getWahaConfig();
  try {
    const info = await wahaRequest<any>('GET', `/api/sessions/${encodeURIComponent(session)}`, undefined, { timeoutMs: 15_000 });
    const me = info?.me || {};
    botJid = me.jid || fromWahaChatId(me.id) || null;
    botLid = me.lid || null;
    if (sock && botJid) sock.user = { id: botJid, ...(botLid ? { lid: botLid } : {}), ...(me.pushName ? { name: me.pushName } : {}) };
  } catch (err) {
    console.error(`[${ts()}] [WAHA] Failed to read the session identity:`, (err as Error).message);
  }
}

function attachHandlersOnce(): void {
  if (handlersAttached || !sock) return;
  handlersAttached = true;
  const socket = sock;

  // Message handler (spam detection, logging, mentions, ...)
  if (onConnectedCallback) onConnectedCallback(socket);

  // Real-time join request handler
  if (isJoinRequestProcessingEnabled()) {
    socket.ev.on('group.join-request', async event => {
      await handleRealtimeJoinRequest(socket, event.id, event.participant, event.action);
    });
    console.log(`[${ts()}] Real-time join request handler: ENABLED`);
  }

  // Blacklist watcher: the moment anyone joins a monitored group,
  // check them against the spam blacklist and remove instantly if listed.
  // Also keeps an append-only ledger of every participant add/remove.
  socket.ev.on('group-participants.update', async event => {
    await handleGroupParticipantsUpdate(socket, event);
  });
  console.log(`[${ts()}] Blacklist group-participants watcher: ENABLED`);
}

async function onSessionWorking(): Promise<void> {
  lastConnectedAt = Date.now();
  await loadIdentity();
  console.log(`[${ts()}] Connected to WhatsApp (WAHA session "${getWahaConfig().session}" is WORKING)`);
  console.log(`[${ts()}] Bot JID: ${botJid}`);
  console.log(`[${ts()}] Bot LID: ${botLid || 'not available'}`);
  console.log(`[${ts()}] Waiting for stability...`);

  attachHandlersOnce();
  clearTimers();

  // Shabbat lock ASAP - do not wait for the full stability window
  earlyShabbatTimer = setTimeout(async () => {
    if (sessionStatus !== 'WORKING') return;
    console.log(`[${ts()}] Running early Shabbat check (3s)...`);
    try {
      await checkIfCurrentlyShabbat();
    } catch (err) {
      console.error(`[${ts()}] Early Shabbat check error:`, err);
    }
  }, 3000);

  // Only report "stable" after the session stayed up for a while
  stableConnectionTimer = setTimeout(async () => {
    if (sessionStatus !== 'WORKING') return;
    isStableConnection = true;
    console.log(`[${ts()}] ✓ Connection stable for ${STABLE_AFTER_MS / 1000}s - ready for messages`);

    try {
      await checkIfCurrentlyShabbat();
    } catch (err) {
      console.error(`[${ts()}] Shabbat check error:`, err);
    }

    if (onStabilityCallback) {
      try {
        await onStabilityCallback();
      } catch (err) {
        console.error(`[${ts()}] Stability callback error:`, err);
      }
    }
  }, STABLE_AFTER_MS);
}

function onSessionNotWorking(previous: string, status: string): void {
  clearTimers();
  isStableConnection = false;
  if (previous === 'WORKING') {
    const connectedFor = lastConnectedAt ? Math.round((Date.now() - lastConnectedAt) / 1000) : 0;
    console.log(`[${ts()}] WhatsApp session left WORKING after ${connectedFor}s. Status: ${status}. WAHA reconnects on its own.`);
  }
}

async function restartSessionIfNeeded(status: string): Promise<void> {
  if (status !== 'FAILED' && status !== 'STOPPED') return;
  if (Date.now() - lastSessionRestartAt < SESSION_RESTART_MIN_INTERVAL_MS) return;
  lastSessionRestartAt = Date.now();
  const { session } = getWahaConfig();
  const action = status === 'STOPPED' ? 'start' : 'restart';
  console.log(`[${ts()}] [WAHA] Session is ${status} - asking WAHA to ${action} it`);
  try {
    await wahaRequest('POST', `/api/sessions/${encodeURIComponent(session)}/${action}`, undefined, { timeoutMs: 30_000 });
  } catch (err) {
    console.error(`[${ts()}] [WAHA] Session ${action} failed:`, (err as Error).message);
  }
}

function applyStatus(status: string): void {
  const previous = sessionStatus;
  if (status === previous) {
    if (status === 'SCAN_QR_CODE') {
      notice('qr', '⚠️ WhatsApp is NOT linked: the WAHA session is waiting for a QR scan. Run: bash waha/qr-watch.sh  and scan from the phone (Linked devices).');
    }
    if (status === 'FAILED' || status === 'STOPPED') void restartSessionIfNeeded(status);
    return;
  }
  sessionStatus = status;
  console.log(`[${ts()}] [WAHA] Session status: ${previous} -> ${status}`);

  if (status === 'WORKING') {
    void onSessionWorking();
    return;
  }
  onSessionNotWorking(previous, status);
  if (status === 'SCAN_QR_CODE') {
    notice('qr', '⚠️ WhatsApp is NOT linked: the WAHA session is waiting for a QR scan. Run: bash waha/qr-watch.sh  and scan from the phone (Linked devices).', 0);
  }
  void restartSessionIfNeeded(status);
}

async function refreshSessionStatus(): Promise<void> {
  const { session, url } = getWahaConfig();
  try {
    const info = await wahaRequest<any>('GET', `/api/sessions/${encodeURIComponent(session)}`, undefined, { timeoutMs: 15_000 });
    applyStatus(String(info?.status || 'UNKNOWN'));
  } catch (err) {
    if (err instanceof WahaError && err.status === 404) {
      console.log(`[${ts()}] [WAHA] Session "${session}" does not exist yet - creating it`);
      try {
        await wahaRequest('POST', '/api/sessions', { name: session, start: true, config: { ignore: { status: true } } }, { timeoutMs: 30_000 });
      } catch (createErr) {
        console.error(`[${ts()}] [WAHA] Failed to create the session:`, (createErr as Error).message);
      }
      return;
    }
    applyStatus('UNREACHABLE');
    notice('unreachable', `⚠️ WAHA is not reachable at ${url} (${(err as Error).message}). Is Docker running? Start it with: docker compose -f waha/docker-compose.yaml up -d`, 60_000);
  }
}

function scheduleWebsocketReconnect(): void {
  if (wsReconnectTimer) return;
  wsReconnectAttempts++;
  const delay = Math.min(1000 * Math.pow(2, Math.min(wsReconnectAttempts - 1, 4)), 15_000);
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    openWebsocket();
  }, delay);
}

function openWebsocket(): void {
  const WebSocketImpl = (globalThis as any).WebSocket;
  if (!WebSocketImpl) {
    console.error(`[${ts()}] [WAHA] This Node.js has no built-in WebSocket. Node 22 or newer is required.`);
    process.exit(1);
  }

  try {
    ws = new WebSocketImpl(wahaWebsocketUrl(WAHA_EVENTS));
  } catch (err) {
    console.error(`[${ts()}] [WAHA] Could not open the events websocket:`, (err as Error).message);
    scheduleWebsocketReconnect();
    return;
  }
  const current = ws;

  current.onopen = () => {
    if (ws !== current) return;
    wsOpen = true;
    if (wsReconnectAttempts > 0) console.log(`[${ts()}] [WAHA] Events websocket reconnected`);
    else console.log(`[${ts()}] [WAHA] Events websocket connected`);
    wsReconnectAttempts = 0;
    void refreshSessionStatus();
  };

  current.onmessage = (message: any) => {
    if (ws !== current) return;
    let parsed: any;
    try {
      parsed = JSON.parse(typeof message.data === 'string' ? message.data : String(message.data));
    } catch {
      return;
    }
    const event = parsed?.event;
    if (!event) return;
    lastEventAt = Date.now();
    eventCounts[event] = (eventCounts[event] || 0) + 1;
    if (eventCounts[event] === 1) console.log(`[${ts()}] [WAHA] First "${event}" event received`);
    if (event === 'session.status') {
      if (parsed.payload?.status) applyStatus(String(parsed.payload.status));
      return;
    }
    try {
      sock?.handleWahaEvent(event, parsed.payload);
    } catch (err) {
      console.error(`[${ts()}] [WAHA] Failed to handle event ${event}:`, err);
    }
  };

  current.onerror = () => {
    // onclose follows and schedules the reconnect
  };

  current.onclose = () => {
    if (ws !== current) return;
    if (wsOpen) console.log(`[${ts()}] [WAHA] Events websocket closed - reconnecting`);
    wsOpen = false;
    scheduleWebsocketReconnect();
  };
}

export async function connectToWhatsApp(onConnected: MessageHandler): Promise<void> {
  onConnectedCallback = onConnected;
  if (!sock) sock = new WahaClient();

  const { url, session } = getWahaConfig();
  console.log(`[${ts()}] Connecting to WhatsApp through WAHA at ${url} (session "${session}", GOWS engine)`);

  if (!ws) openWebsocket();
  if (!statusPoller) {
    // Safety net: catches status changes the websocket missed and WAHA restarts
    statusPoller = setInterval(() => {
      void refreshSessionStatus();
      if (!wsOpen && !wsReconnectTimer) scheduleWebsocketReconnect();
    }, STATUS_POLL_MS);
  }
  await refreshSessionStatus();
}

/** The WhatsApp socket, or null while the session is not connected. */
export function getSocket(): WhatsAppClient | null {
  return sessionStatus === 'WORKING' ? sock : null;
}

export function isConnected(): boolean {
  return sessionStatus === 'WORKING' && sock !== null;
}

// Check if connection is stable (connected for >10s)
export function isStable(): boolean {
  return isStableConnection && sessionStatus === 'WORKING' && sock !== null;
}

// Wait for connection to become stable (with timeout)
export async function waitForStability(timeoutMs: number = 15000): Promise<boolean> {
  if (isStable()) {
    return true;
  }

  const startTime = Date.now();

  return new Promise((resolve) => {
    const checkInterval = setInterval(() => {
      if (isStable()) {
        clearInterval(checkInterval);
        resolve(true);
      } else if (Date.now() - startTime >= timeoutMs) {
        clearInterval(checkInterval);
        resolve(false);
      }
    }, 500); // Check every 500ms
  });
}

// Get the bot's own JID (phone number format)
export function getBotJid(): string | null {
  return botJid;
}

// Get the bot's LID (internal WhatsApp ID)
export function getBotLid(): string | null {
  return botLid;
}
