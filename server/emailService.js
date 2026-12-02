import nodemailer from 'nodemailer';

const RESET_SUBJECT = 'Banana Quest — Reset Your Password';

function resetMessage(resetUrl) {
  const button = resetUrl
    ? `<p><a href="${resetUrl}">Reset Password</a></p>`
    : '<p>Open Banana Quest and request a new password reset if you need one.</p>';
  return {
    subject: RESET_SUBJECT,
    text: `Hello Explorer,\n\nWe received a request to reset your Banana Quest password.\n\n${resetUrl ? `Reset Password: ${resetUrl}` : 'If an account exists for this address, a reset link will be sent.'}\n\nThis link will expire in 15 minutes.\n\nIf you did not request this change, you can ignore this email.\n\nYour Banana Quest Team`,
    html: `<p>Hello Explorer,</p><p>We received a request to reset your Banana Quest password.</p>${button}<p>This link will expire in 15 minutes.</p><p>If you did not request this change, you can ignore this email.</p><p>Your Banana Quest Team</p>`
  };
}

export function createEmailService({ env = process.env } = {}) {
  const devInboxEnabled = env.NODE_ENV !== 'production' && env.EMAIL_DELIVERY_MODE === 'dev-inbox';
  const smtpConfigured = env.EMAIL_DELIVERY_MODE === 'smtp'
    && Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASSWORD && env.SMTP_FROM)
    && Number.isInteger(Number(env.SMTP_PORT))
    && Number(env.SMTP_PORT) > 0;
  const messages = [];
  const transport = smtpConfigured
    ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT),
      secure: Number(env.SMTP_PORT) === 465,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD }
    })
    : null;

  return {
    isReady: () => devInboxEnabled || smtpConfigured,
    async sendPasswordReset(email, resetUrl) {
      if (devInboxEnabled) {
        messages.push({ to: email, ...resetMessage(resetUrl), createdAt: new Date().toISOString() });
        return;
      }
      if (!transport) throw new Error('Password reset email delivery is not configured.');
      await transport.sendMail({
        from: env.SMTP_FROM,
        to: email,
        ...resetMessage(resetUrl)
      });
    },
    getDevelopmentMessages() {
      return devInboxEnabled ? messages.map(({ subject, text, html, createdAt }) => ({ subject, text, html, createdAt })) : null;
    }
  };
}

export { RESET_SUBJECT };
