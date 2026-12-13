const nodemailer = require('nodemailer');

const APP_NAME = process.env.APP_NAME || 'SoundWave';

function getSmtpTransporter() {
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  if (!user || !pass) return null;

  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass },
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Send a 6-digit OTP email via Gmail SMTP (nodemailer)
 * @param {{ to: string, otp: string, purpose: 'register' | 'reset', userName?: string }} opts
 */
async function sendOtpEmail({ to, otp, purpose, userName }) {
  const transporter = getSmtpTransporter();
  if (!transporter) {
    throw new Error('SMTP_USER and SMTP_PASS must be configured in Server/.env');
  }

  const isReset = purpose === 'reset';
  const subject = isReset
    ? `${APP_NAME} — Password reset code: ${otp}`
    : `${APP_NAME} — Verify your email (${otp})`;

  const safeName = escapeHtml(userName || 'there');
  const heading = isReset ? `Reset your ${escapeHtml(APP_NAME)} password` : `Verify your ${escapeHtml(APP_NAME)} email`;
  const intro = isReset
    ? 'Use the verification code below to reset your password. This code expires in 10 minutes.'
    : `Hi ${safeName}, enter the verification code below to confirm your email and activate your account. This code expires in 10 minutes.`;

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:480px;margin:0 auto;padding:24px;background:#141416;color:#ffffff;border-radius:16px;border:1px solid #28282E;">
      <h2 style="margin:0 0 12px 0;font-size:20px;color:#ffffff;">${heading}</h2>
      <p style="margin:0 0 20px 0;font-size:14px;line-height:1.5;color:#A1A1AA;">${intro}</p>
      <div style="background:#202024;border:1px solid #32323A;border-radius:12px;padding:16px;text-align:center;margin-bottom:20px;">
        <span style="font-family:monospace;font-size:32px;font-weight:700;letter-spacing:8px;color:#FA2D48;">${escapeHtml(otp)}</span>
      </div>
      <p style="margin:0;font-size:12px;color:#71717A;">If you did not request this code, you can safely ignore this email.</p>
    </div>
  `;

  const info = await transporter.sendMail({
    from: `"${APP_NAME}" <${process.env.SMTP_USER.trim()}>`,
    to,
    subject,
    html,
  });

  return { provider: 'gmail-smtp', messageId: info.messageId };
}

module.exports = { sendOtpEmail };
