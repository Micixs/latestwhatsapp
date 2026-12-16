/**
 * B2BKAR WhatsApp link service (QR login).
 *
 * Runs OUTSIDE the B2BKAR app on Render / VPS.
 * Keeps WhatsApp Web sessions alive and handles validated sends.
 */
import express from "express";
import QRCode from "qrcode";
import {
  default as makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { toWhatsAppJid, classifySendError } from "./delivery.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSIONS_DIR = path.resolve(process.env.SESSIONS_DIR || path.join(__dirname, "sessions"));
const PORT = process.env.PORT || 3000;
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || process.env.WA_BRIDGE_TOKEN || "";

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

const app = express();
app.use(express.json({ limit: "50mb" }));

// Auth middleware
app.use((req, res, next) => {
  if (req.path === "/" || req.path === "/health") return next();
  const token = req.headers["x-bridge-token"] || req.headers["authorization"]?.replace(/^Bearer\s+/i, "");
  if (!BRIDGE_TOKEN || token !== BRIDGE_TOKEN) {
    return res.status(401).json({ error: "Unauthorized: Invalid bridge token" });
  }
  next();
});

const sessions = new Map();

function getSessionDir(companyId) {
  const safe = String(companyId).replace(/[^a-zA-Z0-9_-]/g, "_");
  const dir = path.join(SESSIONS_DIR, safe);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function initSession(companyId, forceNew = false) {
  if (!forceNew && sessions.has(companyId)) {
    const existing = sessions.get(companyId);
    if (existing.sock) return existing;
  }

  const sessionDir = getSessionDir(companyId);
  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const record = {
    companyId,
    sock: null,
    qrDataUrl: null,
    connected: false,
    phone: null,
    lastDisconnect: null,
    error: null,
  };
  sessions.set(companyId, record);

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    syncFullHistory: false,
    defaultQueryTimeoutMs: 60000,
  });

  record.sock = sock;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      record.qrDataUrl = await QRCode.toDataURL(qr);
      record.connected = false;
    }

    if (connection === "open") {
      record.connected = true;
      record.qrDataUrl = null;
      record.error = null;
      record.phone = sock.user?.id ? sock.user.id.split(":")[0] : null;
      console.log(`[WA] Session open for company: ${companyId}`);
    }

    if (connection === "close") {
      record.connected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      record.lastDisconnect = { statusCode, message: lastDisconnect?.error?.message };

      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) {
        setTimeout(() => initSession(companyId, true), 3000);
      } else {
        record.error = "Logged out from phone. Scan QR again.";
        try {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        } catch (_) {}
      }
    }
  });

  return record;
}

// 1. Health check
app.get("/health", (req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

// 2. Detailed health
app.get("/health/details", (req, res) => {
  res.json({
    ok: true,
    activeSessions: sessions.size,
    sessions: Array.from(sessions.entries()).map(([k, v]) => ({
      companyId: k,
      connected: v.connected,
      phone: v.phone,
      hasQr: !!v.qrDataUrl,
    })),
  });
});

// 3. Status
app.get("/session/:companyId/status", async (req, res) => {
  const { companyId } = req.params;
  const s = sessions.get(companyId) || (await initSession(companyId));
  res.json({
    connected: s.connected,
    phone: s.phone,
    hasQr: !!s.qrDataUrl,
    error: s.error,
  });
});

// 4. QR Code
app.get("/session/:companyId/qr", async (req, res) => {
  const { companyId } = req.params;
  const s = sessions.get(companyId) || (await initSession(companyId));
  if (s.connected) {
    return res.json({ connected: true, qr: null });
  }
  res.json({ connected: false, qr: s.qrDataUrl });
});

// 5. Send Text
app.post("/session/:companyId/send", async (req, res) => {
  const { companyId } = req.params;
  const { to, message } = req.body;

  const s = sessions.get(companyId);
  if (!s || !s.connected || !s.sock) {
    return res.status(503).json({ error: "SESSION_NOT_READY", message: "WhatsApp is not connected." });
  }

  const jid = toWhatsAppJid(to);
  if (!jid) {
    return res.status(400).json({ error: "INVALID_PHONE", message: "Invalid recipient phone number." });
  }

  try {
    // Check if recipient is on WhatsApp
    const [result] = await s.sock.onWhatsApp(jid);
    if (!result?.exists) {
      return res.status(404).json({ error: "NOT_ON_WHATSAPP", message: "Recipient is not registered on WhatsApp." });
    }

    const sent = await s.sock.sendMessage(result.jid, { text: message });
    res.json({ ok: true, id: sent.key.id });
  } catch (err) {
    const info = classifySendError(err);
    res.status(info.isRecipient ? 400 : 500).json({
      error: info.isRecipient ? "RECIPIENT_REJECTED" : "SEND_FAILED",
      reason: info.reason,
    });
  }
});

// 6. Send File/Image
app.post("/session/:companyId/send-file", async (req, res) => {
  const { companyId } = req.params;
  const { to, message, fileBase64, filename, mimeType } = req.body;

  const s = sessions.get(companyId);
  if (!s || !s.connected || !s.sock) {
    return res.status(503).json({ error: "SESSION_NOT_READY", message: "WhatsApp is not connected." });
  }

  const jid = toWhatsAppJid(to);
  if (!jid) {
    return res.status(400).json({ error: "INVALID_PHONE", message: "Invalid recipient phone number." });
  }

  try {
    const [result] = await s.sock.onWhatsApp(jid);
    if (!result?.exists) {
      return res.status(404).json({ error: "NOT_ON_WHATSAPP", message: "Recipient is not registered on WhatsApp." });
    }

    const buffer = Buffer.from(fileBase64, "base64");
    const isImage = (mimeType || "").startsWith("image/");

    const payload = isImage
      ? { image: buffer, caption: message || "" }
      : { document: buffer, mimetype: mimeType || "application/pdf", fileName: filename || "attachment.pdf", caption: message || "" };

    const sent = await s.sock.sendMessage(result.jid, payload);
    res.json({ ok: true, id: sent.key.id });
  } catch (err) {
    const info = classifySendError(err);
    res.status(info.isRecipient ? 400 : 500).json({
      error: info.isRecipient ? "RECIPIENT_REJECTED" : "SEND_FAILED",
      reason: info.reason,
    });
  }
});

// 7. Disconnect / Unlink
app.post("/session/:companyId/disconnect", async (req, res) => {
  const { companyId } = req.params;
  const s = sessions.get(companyId);
  if (s?.sock) {
    try {
      await s.sock.logout();
    } catch (_) {}
  }
  sessions.delete(companyId);
  const sessionDir = getSessionDir(companyId);
  try {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  } catch (_) {}
  res.json({ ok: true, unlinked: true });
});

app.listen(PORT, () => {
  console.log(`WhatsApp Bridge running on port ${PORT}`);
});
