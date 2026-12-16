/**
 * B2BKAR WhatsApp link service (QR login).
 *
 * Runs OUTSIDE the B2BKAR app, on any always-on Node host (VPS, Render,
 * Railway, Fly.io). It keeps a WhatsApp Web session alive per company and
 * exposes a tiny HTTP API that B2BKAR calls to show the QR and send messages.
 *
 * Start:  BRIDGE_TOKEN=your-long-secret node server.js
 */
import express from "express";
import QRCode from "qrcode";
import {
  default as makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import fs from "node:fs";
import path from "node:path";
import { sendChecked, deliveryError } from "./delivery.js";

const PORT = process.env.PORT || 8081;
const TOKEN = process.env.BRIDGE_TOKEN;
const DATA_DIR = process.env.DATA_DIR || "./sessions";
// Full B2BKAR incoming-message endpoint and the matching shared webhook secret.
const APP_WEBHOOK_URL = process.env.B2BKAR_WEBHOOK_URL;
const APP_WEBHOOK_SECRET = process.env.B2BKAR_WEBHOOK_SECRET;
if (!TOKEN || TOKEN.length < 16) {
  console.error("Set BRIDGE_TOKEN to a long random secret before starting.");
  process.exit(1);
}
fs.mkdirSync(DATA_DIR, { recursive: true });

/** sessionId -> { sock, status, qr, phone } */
const sessions = new Map();
const starting = new Map();

function safeId(id) {
  return String(id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

async function forwardIncoming(sessionId, msg) {
  if (!APP_WEBHOOK_URL || !APP_WEBHOOK_SECRET || !msg?.key?.id) return;
  const remoteJid = msg.key.remoteJid || "";
  const text = msg.message?.conversation
    || msg.message?.extendedTextMessage?.text
    || msg.message?.imageMessage?.caption
    || msg.message?.documentMessage?.caption
    || "";
  const payload = {
    sessionId,
    messageId: msg.key.id,
    phone: remoteJid.split("@")[0],
    text: String(text).slice(0, 4000),
    fromMe: !!msg.key.fromMe,
    isGroup: remoteJid.endsWith("@g.us"),
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(APP_WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-secret": APP_WEBHOOK_SECRET },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`B2BKAR callback returned ${res.status}`);
      return;
    } catch (error) {
      console.error(`[${sessionId}] incoming callback attempt ${attempt} failed`, error.message);
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }
}

async function startSession(rawId) {
  const id = safeId(rawId);
  if (!id) throw deliveryError("INVALID_SESSION", "A session ID is required.", 400);
  if (starting.has(id)) return starting.get(id);
  const pending = startSessionUnlocked(id).finally(() => starting.delete(id));
  starting.set(id, pending);
  return pending;
}

async function startSessionUnlocked(rawId) {
  const id = safeId(rawId);
  const existing = sessions.get(id);
  if (existing && existing.sock && ["connected", "qr", "connecting"].includes(existing.status)) return existing;

  const dir = path.join(DATA_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();

  const entry = existing ?? { status: "connecting", qr: null, phone: null };
  entry.status = entry.status === "qr" ? "qr" : "connecting";
  entry.since = Date.now();
  sessions.set(id, entry);

  // Desktop browser identity + no full history sync helps WhatsApp Business link reliably.
  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    browser: Browsers.ubuntu("Chrome"),
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined,
    markOnlineOnConnect: false,
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: 60_000,
    keepAliveIntervalMs: 25_000,
  });
  entry.sock = sock;

  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("messages.upsert", async ({ type, messages }) => {
    if (type !== "notify") return;
    for (const msg of messages) await forwardIncoming(id, msg);
  });
  sock.ev.on("connection.update", async (u) => {
    if (u.qr) {
      entry.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 });
      entry.status = "qr";
    }
    if (u.connection === "open") {
      entry.status = "connected";
      entry.qr = null;
      entry.failures = 0;
      entry.since = Date.now();
      entry.phone = sock.user?.id?.split(":")[0] ?? null;
    }
    if (u.connection) console.log(`[${id}] connection=${u.connection}`);
    if (u.connection === "close") {
      const code = new Boom(u.lastDisconnect?.error)?.output?.statusCode;
      console.log(`[${id}] closed code=${code}`);
      entry.lastClose = { code: code ?? null, at: new Date().toISOString() };
      heal.actions.unshift({ id, action: `connection closed (code ${code ?? "?"})`, at: entry.lastClose.at });
      heal.actions.length = Math.min(heal.actions.length, 50);
      entry.sock = null;
      if (code === DisconnectReason.loggedOut) {
        entry.status = "disconnected";
        entry.qr = null;
        fs.rmSync(dir, { recursive: true, force: true });
      } else if (code === DisconnectReason.restartRequired) {
        entry.status = "connecting";
        entry.qr = null;
        startSession(id).catch((e) => console.error(`[${id}] restart failed`, e));
      } else {
        entry.status = entry.status === "connected" ? "connecting" : "disconnected";
        entry.failures = (entry.failures || 0) + 1;
        const wait = Math.min(300_000, 3000 * 2 ** Math.min(entry.failures - 1, 7));
        setTimeout(() => startSession(id).catch(() => {}), wait);
      }
    }
  });

  for (let i = 0; i < 25 && entry.status === "connecting"; i++) {
    await new Promise((r) => setTimeout(r, 200));
  }
  return entry;
}

async function resetSession(id) {
  const e = sessions.get(id);
  if (e?.sock) {
    try {
      e.sock.ev.removeAllListeners("connection.update");
      e.sock.end(undefined);
    } catch {
      /* ignore */
    }
  }
  sessions.delete(id);
  fs.rmSync(path.join(DATA_DIR, id), { recursive: true, force: true });
}

async function requireSession(id) {
  id = safeId(id);
  if (!id) throw deliveryError("INVALID_SESSION", "A session ID is required.", 400);
  let current = sessions.get(id);
  const ws = current?.sock?.ws;
  const dead = ws?.isOpen === false;
  if ((!current?.sock || current.status !== "connected" || dead) && hasSavedLogin(id)) {
    await restartKeepingLogin(id, "pre-send reconnect");
    current = sessions.get(id);
  }
  const entry = sessions.get(safeId(id));
  if (!entry?.sock || entry.status !== "connected") {
    throw deliveryError("SESSION_NOT_READY", "WhatsApp is reconnecting or unlinked. Check connection status before trying again.", 409);
  }
  return entry;
}

const app = express();
app.use(express.json({ limit: "25mb" }));
app.use((req, res, next) => {
  if (req.path === "/health") return next();
  if (req.get("x-bridge-token") !== TOKEN) return res.status(401).json({ error: "Unauthorized" });
  next();
});

app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/session/start", async (req, res, next) => {
  try {
    const id = safeId(req.body?.sessionId);
    const current = sessions.get(id);
    const credsFile = path.join(DATA_DIR, id, "creds.json");
    let registered = false;
    try {
      registered = JSON.parse(fs.readFileSync(credsFile, "utf8"))?.registered === true || !!JSON.parse(fs.readFileSync(credsFile, "utf8"))?.me;
    } catch {
      /* no creds yet */
    }
    const busy = current?.status === "connected" || current?.status === "connecting" || registered;
    if (!busy && (req.body?.fresh ?? true)) await resetSession(id);
    const e = await startSession(id);
    res.json({ status: e.status, qr: e.qr, phone: e.phone });
  } catch (err) {
    next(err);
  }
});

app.post("/session/pair", async (req, res, next) => {
  try {
    const phone = String(req.body?.phone ?? "").replace(/\D/g, "");
    if (phone.length < 10) return res.status(400).json({ error: "Valid phone number required" });
    const id = safeId(req.body?.sessionId);
    const current = sessions.get(id);
    if (current?.status === "connected") return res.json({ code: null, status: "connected" });
    await resetSession(id);
    const e = await startSession(id);
    if (!e.sock) return res.status(503).json({ error: "Link service is starting, try again" });
    await new Promise((r) => setTimeout(r, 2500));
    const code = await e.sock.requestPairingCode(phone);
    res.json({ code });
  } catch (err) {
    next(err);
  }
});

app.get("/session/status", async (req, res, next) => {
  try {
    const id = safeId(req.query.sessionId);
    let e = sessions.get(id);
    if (!e) e = await startSession(id);
    res.json({ status: e.status, qr: e.qr, phone: e.phone, lastClose: e.lastClose ?? null });
  } catch (err) {
    next(err);
  }
});

app.post("/session/logout", async (req, res, next) => {
  try {
    const id = safeId(req.body?.sessionId);
    const e = sessions.get(id);
    try {
      e?.sock?.ev.removeAllListeners("connection.update");
      e?.sock?.ev.removeAllListeners("creds.update");
    } catch {
      /* ignore */
    }
    try {
      await e?.sock?.logout();
    } catch {
      /* already gone */
    }
    sessions.delete(id);
    fs.rmSync(path.join(DATA_DIR, id), { recursive: true, force: true });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post("/send/text", async (req, res, next) => {
  try {
    const { sessionId, to, text } = req.body ?? {};
    if (!to || !text) return res.status(400).json({ error: "to and text are required" });
    const e = await requireSession(sessionId);
    const sent = await sendChecked(e.sock, to, { text: String(text).slice(0, 4000) });
    res.json({ messageId: sent?.key?.id ?? null });
  } catch (err) {
    next(err);
  }
});

app.post("/send/image", async (req, res, next) => {
  try {
    const { sessionId, to, caption, base64, mimetype } = req.body ?? {};
    if (!to || !base64) return res.status(400).json({ error: "to and base64 are required" });
    const e = await requireSession(sessionId);
    const sent = await sendChecked(e.sock, to, {
      image: Buffer.from(base64, "base64"),
      mimetype: mimetype || "image/jpeg",
      caption: caption ? String(caption).slice(0, 1020) : undefined,
    });
    res.json({ messageId: sent?.key?.id ?? null });
  } catch (err) {
    next(err);
  }
});

app.post("/send/document", async (req, res, next) => {
  try {
    const { sessionId, to, filename, caption, base64, mimetype } = req.body ?? {};
    if (!to || !base64) return res.status(400).json({ error: "to and base64 are required" });
    const e = await requireSession(sessionId);
    const sent = await sendChecked(e.sock, to, {
      document: Buffer.from(base64, "base64"),
      mimetype: mimetype || "application/pdf",
      fileName: filename || "catalogue.pdf",
      caption: caption ? String(caption).slice(0, 1020) : undefined,
    });
    res.json({ messageId: sent?.key?.id ?? null });
  } catch (err) {
    next(err);
  }
});

app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.code ? err.message : "WhatsApp link service could not complete the request.", code: err.code || "BRIDGE_ERROR" });
});

/* ---------- Self-healing watchdog ---------- */
const STUCK_MS = 90_000;
const heal = { lastRun: null, actions: [] };

function hasSavedLogin(id) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(DATA_DIR, id, "creds.json"), "utf8"));
    return c?.registered === true || !!c?.me;
  } catch {
    return false;
  }
}

function logHeal(id, action) {
  console.log(`[watchdog] ${id}: ${action}`);
  heal.actions.unshift({ id, action, at: new Date().toISOString() });
  heal.actions.length = Math.min(heal.actions.length, 50);
}

async function restartKeepingLogin(id, why) {
  const e = sessions.get(id);
  try {
    e?.sock?.ev.removeAllListeners("connection.update");
    e?.sock?.end(undefined);
  } catch {
    /* ignore */
  }
  if (e) e.sock = null;
  logHeal(id, why);
  await startSession(id).catch((err) => logHeal(id, `restart failed: ${err.message}`));
}

async function watchdog() {
  heal.lastRun = new Date().toISOString();
  for (const [id, e] of sessions) {
    const age = Date.now() - (e.since || 0);
    const ws = e.sock?.ws;
    const wsOpen = ws == null ? undefined : (typeof ws.isOpen === "boolean" ? ws.isOpen : (ws.readyState === undefined ? undefined : ws.readyState === 1));
    if (e.status === "connected" && (!e.sock || wsOpen === false)) {
      await restartKeepingLogin(id, "connected socket was dead — reconnected");
    } else if (e.status === "connecting" && age > STUCK_MS) {
      await restartKeepingLogin(id, "stuck while connecting — restarted");
    } else if (e.status === "qr" && age > 5 * 60_000 && !hasSavedLogin(id)) {
      try { e.sock?.ev.removeAllListeners("connection.update"); e.sock?.end(undefined); } catch { /* ignore */ }
      sessions.delete(id);
      logHeal(id, "idle QR expired — cleared");
    } else if (e.status === "disconnected" && !e.sock && hasSavedLogin(id) && age > 60_000) {
      await restartKeepingLogin(id, "saved login found — reconnected");
    }
  }
}

function restoreSaved() {
  for (const id of fs.readdirSync(DATA_DIR)) {
    if (hasSavedLogin(id) && !sessions.has(id)) {
      logHeal(id, "restored after restart");
      startSession(id).catch(() => {});
    }
  }
}

setInterval(() => watchdog().catch((e) => console.error("[watchdog]", e)), 30_000);
setTimeout(restoreSaved, 2000);

app.get("/health/details", (_req, res) => {
  res.json({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    lastWatchdogRun: heal.lastRun,
    sessions: [...sessions].map(([id, e]) => ({ id, status: e.status, since: e.since, failures: e.failures || 0, lastClose: e.lastClose ?? null })),
    recentActions: heal.actions.slice(0, 20),
  });
});

app.post("/session/heal", async (req, res) => {
  try {
    const id = safeId(req.body?.sessionId);
    const current = sessions.get(id);
    if (current?.status === "connected" && current.sock?.ws?.isOpen !== false) {
      return res.json({ status: "connected", phone: current.phone });
    }
    if (!hasSavedLogin(id)) return res.json({ status: "needs_qr" });
    await restartKeepingLogin(id, "manual self-heal");
    const e = sessions.get(id);
    res.json({ status: e?.status ?? "connecting", phone: e?.phone ?? null });
  } catch (err) {
    res.status(500).json({ error: err.message || "Heal failed" });
  }
});

app.listen(PORT, () => console.log(`WhatsApp link service listening on :${PORT}`));
