/**
 * Delivery validation and rejection categorization for B2BKAR bridge.
 */

export function normalizePhone(raw) {
  if (!raw) return "";
  let digits = String(raw).replace(/\D+/g, "");
  if (digits.length === 10) {
    digits = `91${digits}`;
  }
  return digits;
}

export function toWhatsAppJid(raw) {
  const digits = normalizePhone(raw);
  if (!digits || digits.length < 10 || digits.length > 15) {
    return null;
  }
  return `${digits}@s.whatsapp.net`;
}

export function isRecipientRejection(error) {
  if (!error) return false;
  const msg = (error.message || "").toLowerCase();
  const code = error.output?.statusCode ?? error.status ?? error.code;

  if (code === 400 || code === 404) return true;
  if (msg.includes("not on whatsapp") || msg.includes("invalid jid") || msg.includes("bad-request")) {
    return true;
  }
  return false;
}

export function classifySendError(error) {
  const code = error?.output?.statusCode ?? error?.status ?? error?.code ?? null;
  const msg = String(error?.message || error || "").trim();
  const isRecipient = isRecipientRejection(error);

  return {
    isRecipient,
    providerCode: code,
    reason: msg || (isRecipient ? "bad-request" : "send_failed"),
  };
}
