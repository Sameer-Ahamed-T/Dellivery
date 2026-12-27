import nodemailer from 'nodemailer';
import { config, safeLog, scrubSecrets } from './config.js';

let mailer = null;
function getMailer() {
  if (mailer) return mailer;
  if (!config.smtpUser || !config.smtpPass) return null;
  mailer = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: config.smtpUser,
      pass: config.smtpPass,
    },
  });
  return mailer;
}

export async function notifyCustomerEmail({ to, subject, text }) {
  const tx = getMailer();
  if (!tx || !to) return { sent: false, reason: 'smtp_not_configured' };
  try {
    await tx.sendMail({
      from: config.smtpUser,
      to,
      subject: scrubSecrets(subject),
      text: scrubSecrets(text),
    });
    return { sent: true };
  } catch (err) {
    safeLog('warn', `Email notification skipped: ${err.message}`);
    return { sent: false, reason: scrubSecrets(err.message) };
  }
}

// Bonus: outbound Twilio test-mode voice call for non-responders (runs ONLY when keys are set)
export async function triggerTwilioVoiceReminder({ to, awb, brand }) {
  if (!config.twilioSid || !config.twilioToken || !config.twilioFrom || !to) {
    return { called: false, reason: 'twilio_not_configured' };
  }
  try {
    const auth = Buffer.from(`${config.twilioSid}:${config.twilioToken}`).toString('base64');
    const twiml = `<Response><Say>Hello, this is Dellivery calling about your ${brand} shipment ${awb}. Please check your chat link to reschedule delivery.</Say></Response>`;
    const params = new URLSearchParams({
      To: String(to).startsWith('+') ? String(to) : `+91${String(to).replace(/\D/g, '')}`,
      From: config.twilioFrom,
      Twiml: twiml,
    });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${config.twilioSid}/Calls.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { called: false, reason: scrubSecrets(data.message || `HTTP ${res.status}`) };
    return { called: true, sid: data.sid };
  } catch (err) {
    safeLog('warn', `Twilio voice hook error: ${err.message}`);
    return { called: false, reason: scrubSecrets(err.message) };
  }
}
