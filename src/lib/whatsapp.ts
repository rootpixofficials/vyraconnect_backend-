/**
 * Sends a login OTP with the WhatsApp Cloud API, using the approved
 * authentication template (WHATSAPP_OTP_TEMPLATE). Authentication templates
 * carry the code in the body and in the "Copy code" button; if the template
 * has no button parameter, the send is retried with the body only.
 */

type SendResult = { ok: true; messageId?: string } | { ok: false; error: string };

function config() {
  return {
    token: process.env.WHATSAPP_ACCESS_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    template: process.env.WHATSAPP_OTP_TEMPLATE || 'otp_auth_template',
    language: process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en',
    version: process.env.WHATSAPP_API_VERSION || 'v23.0'
  };
}

export function isWhatsAppConfigured(): boolean {
  const c = config();
  return Boolean(c.token && c.phoneNumberId);
}

async function post(components: unknown[], to: string): Promise<{ status: number; body: any }> {
  const c = config();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`https://graph.facebook.com/${c.version}/${c.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'template',
        template: { name: c.template, language: { code: c.language }, components }
      }),
      signal: controller.signal
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/** [mobile] is the 10-digit Indian number. */
export async function sendWhatsAppOtp(mobile: string, otp: string): Promise<SendResult> {
  if (!isWhatsAppConfigured()) return { ok: false, error: 'WhatsApp is not configured' };
  const to = `91${mobile}`;
  const body = { type: 'body', parameters: [{ type: 'text', text: otp }] };
  const button = { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: otp }] };

  try {
    let result = await post([body, button], to);
    const code = result.body?.error?.code;
    // 132000: parameter count mismatch · 132012: parameter format mismatch → template without a button parameter
    if (result.status >= 400 && (code === 132000 || code === 132012)) {
      result = await post([body], to);
    }
    if (result.status >= 200 && result.status < 300 && result.body?.messages?.[0]?.id) {
      return { ok: true, messageId: result.body.messages[0].id };
    }
    const err = result.body?.error;
    const detail = err ? `${err.code || ''} ${err.message || ''} ${err.error_data?.details || ''}`.trim() : `HTTP ${result.status}`;
    console.error('[WHATSAPP OTP FAILED]', `to=…${mobile.slice(-3)}`, detail);
    return { ok: false, error: detail };
  } catch (e: any) {
    console.error('[WHATSAPP OTP ERROR]', `to=…${mobile.slice(-3)}`, e?.message);
    return { ok: false, error: e?.message || 'Network error' };
  }
}
