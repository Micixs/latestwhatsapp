// Never retry after sendMessage: a lost acknowledgement can hide a successful send.
export function deliveryError(code, message, status = 503) {
  return Object.assign(new Error(message), { code, status });
}

export async function sendChecked(sock, to, content) {
  const digits = String(to).replace(/\D/g, "");
  if (!/^[1-9]\d{10,14}$/.test(digits)) {
    throw deliveryError("INVALID_RECIPIENT", "Invalid recipient phone number. Include the country code.", 422);
  }
  let recipients;
  try {
    recipients = await sock.onWhatsApp(`${digits}@s.whatsapp.net`);
  } catch {
    throw deliveryError("LOOKUP_FAILED", "Could not check the recipient on WhatsApp. No message was sent; try again later.");
  }
  const recipient = recipients?.find((row) => row.exists && row.jid);
  if (!recipient) {
    throw deliveryError("RECIPIENT_NOT_ON_WHATSAPP", "Recipient is not registered on WhatsApp. Check their number.", 422);
  }
  try {
    const sent = await sock.sendMessage(recipient.jid, content);
    if (!sent?.key?.id) throw deliveryError("SEND_UNKNOWN", "Send outcome unknown. Check WhatsApp before retrying.");
    return sent;
  } catch (error) {
    if (error.code === "SEND_UNKNOWN") throw error;
    const providerCode = error?.output?.statusCode ?? error?.data?.attrs?.code ?? null;
    console.error("[send rejection]", { providerCode, reason: String(error.message || "Unknown").slice(0, 200) });
    if (error.message === "bad-request" || Number(providerCode) === 400) {
      throw deliveryError("WHATSAPP_REJECTED", "WhatsApp rejected the message. Check the recipient and linked device, then try a short text. If it persists, relink WhatsApp.", 502);
    }
    throw deliveryError("SEND_UNKNOWN", "WhatsApp did not confirm this send. Check the chat before retrying to avoid duplicates.");
  }
}
