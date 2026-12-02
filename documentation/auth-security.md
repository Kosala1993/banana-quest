# Account security

Banana Quest supports password reset by email and optional authenticator-app two-factor authentication (2FA). These controls are separate from game attempts and results; password reset does not delete or alter player progress or leaderboard scores.

## Local configuration

Copy `.env.example` to `.env`. The example explicitly selects `EMAIL_DELIVERY_MODE=dev-inbox`, which stores reset messages in a development-only inbox instead of sending email. Run the server and open `http://localhost:3000/api/dev/mailbox` to inspect the message and use its reset link. This route is not available in production.

Authenticator secrets are encrypted at rest with AES-256-GCM. Create a base64-encoded 32-byte key and put it in `TOTP_ENCRYPTION_KEY`:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

Keep the key private and persistent. Replacing or losing it makes existing authenticator secrets unreadable. Never commit `.env` or share this key.

## Email delivery for deployment

Configure these environment variables on the server:

```text
NODE_ENV=production
APP_BASE_URL=https://your-public-host.example
SESSION_SECRET=<at least 32 random characters>
TOTP_ENCRYPTION_KEY=<base64-encoded 32-byte key>
EMAIL_DELIVERY_MODE=smtp
SMTP_HOST=<provider host>
SMTP_PORT=587
SMTP_USER=<provider username>
SMTP_PASSWORD=<provider password>
SMTP_FROM=<verified sender address>
```

Production requires HTTPS `APP_BASE_URL`, configured SMTP delivery, a valid encryption key, and a session secret of at least 32 characters. Keep credentials in the deployment secret manager. The server will refuse to start if required production settings are absent or invalid; it does not claim that a reset email was sent when delivery is unavailable.

## Password reset flow

1. Select **Forgot password?** on the login screen and submit the account email address.
2. The response is the same whether that email belongs to an account. When delivery is configured, an email contains a link that expires after 15 minutes.
3. Submit a new password from the link. A reset token is single-use, stored only as a SHA-256 hash, and invalidates the account's existing sessions.
4. Sign in again with the new password. Existing game progress, completed results, and 2FA settings are preserved.

Reset requests are rate limited. Invalid, expired, and previously used links are rejected. If email delivery is unconfigured or fails, the server returns an explicit unavailable error.

## Enabling and using 2FA

1. Sign in, open **Account security**, and confirm the account password.
2. Scan the displayed QR code in an authenticator app, or enter the manual key.
3. Enter the current six-digit authenticator code to verify setup. Pending setup expires after 10 minutes and is not enabled until verification succeeds.
4. Save the ten recovery codes somewhere private. They are shown only once and stored as hashes.
5. On future logins, enter the current six-digit code after the password. A TOTP time step cannot be replayed. A pending login challenge expires after five minutes and is limited to five unsuccessful code attempts.
6. If the authenticator is unavailable, use one unused recovery code. Each code can be used once.

Changing account-security settings requires recent password confirmation. Disabling 2FA requires both the account password and either a current authenticator code or an unused recovery code; it invalidates other sessions. Recovery codes can be regenerated after reauthentication, which invalidates all existing recovery codes.

## Manual browser checks

With the development server running and the local inbox and encryption key configured:

1. Register a test account and verify that **Forgot password?** returns a generic response.
2. Open `/api/dev/mailbox`, use the reset link, and confirm the new password works. Try the same link again; it should be rejected.
3. Log in, open **Account security**, confirm the password, set up an authenticator, and save the displayed recovery codes.
4. Log out and log in again. Confirm the password alone does not grant access; verify with the authenticator code.
5. Log out and sign in with a recovery code. Try that same code again; it should fail.
6. Reauthenticate in account security, regenerate recovery codes, and confirm old codes fail. Disable 2FA with password plus a valid factor, then log in with the password only.
7. Verify saved progress and leaderboard results remain intact throughout.

Automated coverage is in `test/auth-security.test.js`; run `npm.cmd test` and `npm.cmd run check`.
