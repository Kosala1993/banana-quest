import bcrypt from 'bcryptjs';
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import session from 'express-session';
import helmet from 'helmet';
import QRCode from 'qrcode';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRecoveryCodes,
  createResetToken,
  createTotpUri,
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpSecret,
  hashSecret,
  normalizeRecoveryCode,
  parseTotpEncryptionKey,
  verifyTotp
} from './authSecurity.js';
import { createDatabase } from './database.js';
import { createBananaService, getOfflinePuzzle } from './bananaService.js';
import { createEmailService } from './emailService.js';
import { SQLiteSessionStore } from './sessionStore.js';

const OBSTACLES = ['Climb the Mountain', 'Cross the Broken Bridge', 'Dark Forest', 'Hidden Cave', 'Waterfall Crossing', 'Ancient Gate'];
const here = path.dirname(fileURLToPath(import.meta.url));

function sendError(response, status, message) { return response.status(status).json({ error: message }); }

export function createApp({
  db = createDatabase(),
  getPuzzle = createBananaService(),
  sessionSecret = process.env.SESSION_SECRET || 'local-development-secret-change-before-deployment',
  emailService = createEmailService(),
  totpEncryptionKey = process.env.TOTP_ENCRYPTION_KEY,
  appBaseUrl = process.env.APP_BASE_URL || (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:3000'),
  clock = Date.now
} = {}) {
  const encryptionKey = parseTotpEncryptionKey(totpEncryptionKey);
  if (process.env.NODE_ENV === 'production' && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32)) {
    throw new Error('Production requires a SESSION_SECRET with at least 32 characters.');
  }
  if (process.env.NODE_ENV === 'production' && (!encryptionKey || !appBaseUrl || !emailService.isReady())) {
    throw new Error('Production requires TOTP_ENCRYPTION_KEY, APP_BASE_URL, and configured email delivery.');
  }
  if (totpEncryptionKey && !encryptionKey) throw new Error('TOTP_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
  let baseUrl;
  if (appBaseUrl) {
    const parsedBaseUrl = new URL(appBaseUrl);
    if (parsedBaseUrl.username || parsedBaseUrl.password || parsedBaseUrl.search || parsedBaseUrl.hash
      || (process.env.NODE_ENV === 'production' && parsedBaseUrl.protocol !== 'https:')) {
      throw new Error('APP_BASE_URL must be a trusted base URL without credentials, query, or fragment.');
    }
    baseUrl = parsedBaseUrl.origin;
  }
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: { directives: { imgSrc: ["'self'", 'data:', 'https://marcconrad.com', 'https://sanfoh.com', 'https://www.sanfoh.com'], styleSrc: ["'self'", 'https://fonts.googleapis.com'], styleSrcAttr: ["'unsafe-inline'"], fontSrc: ["'self'", 'https://fonts.gstatic.com'], scriptSrc: ["'self'"] } } }));
  app.use(express.json({ limit: '10kb' }));
  app.use(session({
    name: 'banana.quest', secret: sessionSecret, store: new SQLiteSessionStore(db), resave: false,
    saveUninitialized: false, cookie: { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', maxAge: 1000 * 60 * 60 * 12 }
  }));
  app.use(express.static(path.join(here, '..', 'public')));

  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: process.env.NODE_ENV === 'test' ? 1000 : 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Please wait a few minutes and try again.' } });
  const resetLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: process.env.NODE_ENV === 'test' ? 1000 : 5, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many reset requests. Please wait and try again.' } });
  const challengeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: process.env.NODE_ENV === 'test' ? 1000 : 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many verification attempts. Please try again later.' } });
  const requirePlayer = (request, response, next) => request.session.user ? next() : sendError(response, 401, 'Please log in to continue.');
  const requireCsrf = (request, response, next) => {
    if (request.session.csrfToken && request.get('x-csrf-token') === request.session.csrfToken) return next();
    return sendError(response, 403, 'Your session expired. Refresh the page and try again.');
  };
  const requireRecentReauth = (request, response, next) => {
    if (Number.isFinite(request.session.reauthenticatedAt) && clock() - request.session.reauthenticatedAt <= 5 * 60 * 1000) return next();
    return sendError(response, 403, 'Please confirm your password again before changing account security.');
  };
  const regenerateSession = request => new Promise((resolve, reject) => {
    request.session.regenerate(error => error ? reject(error) : resolve());
  });
  const saveSession = request => new Promise((resolve, reject) => {
    request.session.save(error => error ? reject(error) : resolve());
  });
  const completeLogin = async (request, response, user, extra = {}) => {
    await regenerateSession(request);
    request.session.user = { id: user.id, username: user.username };
    request.session.authenticatedAt = clock();
    request.session.csrfToken = randomBytes(24).toString('hex');
    await saveSession(request);
    return response.json({ ...extra, user: request.session.user, csrfToken: request.session.csrfToken });
  };
  const getPendingAuthentication = request => {
    const pending = request.session.pendingAuth;
    if (!pending) return { error: 'Please log in to continue.' };
    if (pending.expiresAt <= clock()) return { error: 'Your verification session has expired. Please log in again.', expired: true };
    if (pending.attempts >= 5) return { error: 'Too many unsuccessful attempts. Please try again later.', locked: true };
    return { pending };
  };
  const recordFailedAuthentication = async request => {
    request.session.pendingAuth.attempts += 1;
    await saveSession(request);
  };
  const requireTotpKey = (_request, response, next) => encryptionKey
    ? next()
    : sendError(response, 503, 'Two-factor setup is unavailable until TOTP_ENCRYPTION_KEY is configured.');

  app.get('/api/health', (_request, response) => response.json({ status: 'ok' }));
  app.get('/api/session', (request, response) => {
    request.session.csrfToken ||= randomBytes(24).toString('hex');
    response.json({
      csrfToken: request.session.csrfToken,
      user: request.session.user || null,
      pendingAuthentication: Boolean(request.session.pendingAuth)
    });
  });

  app.post('/api/auth/register', loginLimiter, requireCsrf, async (request, response) => {
    const { username, email, password } = request.body || {};
    if (typeof username !== 'string' || !/^[a-zA-Z0-9_]{3,20}$/.test(username)) return sendError(response, 400, 'Username must be 3 to 20 letters, numbers, or underscores.');
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return sendError(response, 400, 'Enter a valid email address.');
    if (typeof password !== 'string' || password.length < 8 || password.length > 72) return sendError(response, 400, 'Password must be between 8 and 72 characters.');
    try {
      const passwordHash = await bcrypt.hash(password, 12);
      db.prepare('INSERT INTO users(username, email, password_hash) VALUES(?, ?, ?)').run(username.trim(), email.trim(), passwordHash);
      return response.status(201).json({ message: 'Account created. Log in to begin your adventure.' });
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return sendError(response, 409, 'That username or email is already registered.');
      return sendError(response, 500, 'We could not create your account. Please try again.');
    }
  });

  app.post('/api/auth/login', loginLimiter, requireCsrf, async (request, response, next) => {
    const { username, password } = request.body || {};
    if (typeof username !== 'string' || typeof password !== 'string') return sendError(response, 400, 'Enter your username and password.');
    try {
      const player = db.prepare('SELECT id, username, password_hash FROM users WHERE username = ? COLLATE NOCASE').get(username.trim());
      if (!player || !(await bcrypt.compare(password, player.password_hash))) return sendError(response, 401, 'The username or password was not recognised.');
      const mfa = db.prepare('SELECT enabled FROM user_mfa WHERE user_id = ?').get(player.id);
      if (mfa?.enabled) {
        await regenerateSession(request);
        request.session.pendingAuth = { userId: player.id, username: player.username, expiresAt: clock() + 5 * 60 * 1000, attempts: 0 };
        request.session.csrfToken = randomBytes(24).toString('hex');
        await saveSession(request);
        return response.json({ requiresTwoFactor: true, csrfToken: request.session.csrfToken });
      }
      return completeLogin(request, response, player);
    } catch (error) { return next(error); }
  });

  app.post('/api/auth/logout', requirePlayer, requireCsrf, (request, response, next) => {
    request.session.destroy(error => {
      if (error) return next(error);
      response.clearCookie('banana.quest', { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production' });
      response.json({ message: 'You have logged out.' });
    });
  });

  app.post('/api/auth/forgot-password', resetLimiter, requireCsrf, async (request, response) => {
      const email = request.body?.email;
      if (typeof email !== 'string' || !email.trim()) return sendError(response, 400, 'Please enter your email address.');
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
        return sendError(response, 400, 'Please enter a valid email address.');
      }
      if (!emailService.isReady()) {
        return sendError(response, 503, 'Password reset email is unavailable. Please try again later.');
      }

      const normalizedEmail = email.trim().toLowerCase();
      const user = db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(normalizedEmail);
      const { token, tokenHash } = createResetToken();
      const now = clock();
      db.prepare('DELETE FROM password_reset_tokens WHERE expires_at < ?').run(now - 30 * 24 * 60 * 60 * 1000);
      if (user) {
        db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, user.id);
        db.prepare('INSERT INTO password_reset_tokens(token_hash, user_id, created_at, expires_at) VALUES(?, ?, ?, ?)')
          .run(tokenHash, user.id, now, now + 15 * 60 * 1000);
      }

      try {
        const resetUrl = new URL('/', `${baseUrl}/`);
        resetUrl.searchParams.set('reset', token);
        await emailService.sendPasswordReset(normalizedEmail, resetUrl.href);
      } catch {
        if (user) db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').run(now, tokenHash);
        return sendError(response, 503, 'We could not send the reset email. Please try again later.');
      }
      return response.status(202).json({
        message: 'If an account exists with this email address, a password reset link will be sent.'
      });
  });

  app.post('/api/auth/reset-password', requireCsrf, async (request, response) => {
      const { token, password } = request.body || {};
      if (typeof token !== 'string' || !token || typeof password !== 'string' || !password) {
        return sendError(response, 400, 'Please enter your new password and reset link.');
      }
      if (password.length < 8 || password.length > 72) {
        return sendError(response, 400, 'Your password does not meet the required security rules.');
      }
      const tokenHash = hashSecret(token);
      const now = clock();
      const existing = db.prepare('SELECT user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ?').get(tokenHash);
      if (!existing) return sendError(response, 400, 'This reset link is invalid. Please request a new link.');
      if (existing.used_at !== null) return sendError(response, 400, 'This reset link has already been used.');
      if (existing.expires_at <= now) return sendError(response, 400, 'This reset link has expired. Please request a new one.');

      const passwordHash = await bcrypt.hash(password, 12);
      const updateReset = db.transaction(() => {
        const current = db.prepare('SELECT user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ?').get(tokenHash);
        if (!current) return { error: 'invalid' };
        if (current.used_at !== null) return { error: 'used' };
        if (current.expires_at <= clock()) return { error: 'expired' };
        db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, current.user_id);
        const consumed = db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL')
          .run(clock(), tokenHash);
        if (consumed.changes !== 1) throw new Error('Reset token could not be consumed atomically.');
        db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL')
          .run(clock(), current.user_id);
        return { userId: current.user_id };
      });
      const result = updateReset();
      if (result.error === 'invalid') return sendError(response, 400, 'This reset link is invalid. Please request a new link.');
      if (result.error === 'used') return sendError(response, 400, 'This reset link has already been used.');
      if (result.error === 'expired') return sendError(response, 400, 'This reset link has expired. Please request a new one.');
      await new Promise((resolve, reject) => {
        request.sessionStore.destroyUserSessions(result.userId, '', error => error ? reject(error) : resolve());
      });
      if (request.session.user?.id === result.userId) {
        await new Promise((resolve, reject) => {
          request.session.destroy(error => error ? reject(error) : resolve());
        });
        response.clearCookie('banana.quest', { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production' });
      }
      return response.json({ message: 'Your password has been updated successfully. You can now log in with your new password.' });
  });

  if (process.env.NODE_ENV !== 'production' && typeof emailService.getDevelopmentMessages === 'function') {
    app.get('/api/dev/mailbox', (_request, response) => {
      const messages = emailService.getDevelopmentMessages();
      if (!messages) return sendError(response, 404, 'The development email inbox is not enabled.');
      return response.json({ messages });
    });
  }

  const getLatestAttempt = userId => db.prepare('SELECT * FROM game_attempts WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId);
  const publicState = attempt => ({
    id: attempt.id,
    obstacleIndex: Math.min(5, Math.floor(attempt.correct_answers / 5)),
    obstacle: OBSTACLES[Math.min(5, Math.floor(attempt.correct_answers / 5))],
    checkpoint: attempt.current_checkpoint,
    correctAnswers: attempt.correct_answers,
    answersInObstacle: attempt.correct_answers === 30 ? 5 : attempt.correct_answers % 5,
    lives: attempt.lives_remaining,
    score: attempt.score,
    status: attempt.status
  });

  app.get('/api/game/state', requirePlayer, (request, response) => {
    const attempt = getLatestAttempt(request.session.user.id);
    const results = db.prepare('SELECT final_score AS score, result, completed_at AS completedAt FROM game_results WHERE user_id = ? ORDER BY id DESC LIMIT 10').all(request.session.user.id);
    response.json({ attempt: attempt ? publicState(attempt) : null, results });
  });

  app.get('/api/profile', requirePlayer, (request, response) => {
    const results = db.prepare('SELECT final_score AS score, result, completed_at AS completedAt FROM game_results WHERE user_id = ? ORDER BY id DESC').all(request.session.user.id);
    response.json({ user: request.session.user, results });
  });

  app.get('/api/leaderboard', requirePlayer, (request, response) => {
    const limit = Number(request.query.limit ?? 10);
    if (!Number.isInteger(limit) || (limit !== 10 && limit !== 50)) {
      return sendError(response, 400, 'Leaderboard limit must be 10 or 50.');
    }

    try {
      const ranked = db.prepare(`
        WITH best_attempts AS (
          SELECT gr.user_id, u.username, gr.final_score AS score,
                 gr.completed_at AS completedAt, gr.id AS resultId
          FROM game_results gr
          JOIN users u ON u.id = gr.user_id
          WHERE gr.result = 'completed'
        ),
        per_player AS (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY user_id ORDER BY score DESC, completedAt ASC, resultId ASC
          ) AS playerRow
          FROM best_attempts
        ),
        ranked AS (
          SELECT *, ROW_NUMBER() OVER (
            ORDER BY score DESC, completedAt ASC, user_id ASC
          ) AS rank
          FROM per_player
          WHERE playerRow = 1
        )
        SELECT rank, username, score, completedAt,
               CASE WHEN user_id = ? THEN 1 ELSE 0 END AS isCurrentPlayer
        FROM ranked ORDER BY rank LIMIT ?
      `).all(request.session.user.id, limit);
      const currentPlayer = db.prepare(`
        WITH best_attempts AS (
          SELECT gr.user_id, u.username, gr.final_score AS score,
                 gr.completed_at AS completedAt, gr.id AS resultId
          FROM game_results gr
          JOIN users u ON u.id = gr.user_id
          WHERE gr.result = 'completed'
        ),
        per_player AS (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY user_id ORDER BY score DESC, completedAt ASC, resultId ASC
          ) AS playerRow
          FROM best_attempts
        ),
        ranked AS (
          SELECT *, ROW_NUMBER() OVER (
            ORDER BY score DESC, completedAt ASC, user_id ASC
          ) AS rank
          FROM per_player
          WHERE playerRow = 1
        )
        SELECT rank, username, score FROM ranked WHERE user_id = ?
      `).get(request.session.user.id);
      return response.json({
        leaderboard: ranked.map(row => ({
          rank: row.rank,
          username: row.username,
          score: row.score,
          completedAt: row.completedAt,
          isCurrentPlayer: Boolean(row.isCurrentPlayer)
        })),
        currentPlayer: currentPlayer ? {
          rank: currentPlayer.rank,
          username: currentPlayer.username,
          score: currentPlayer.score
        } : null
      });
    } catch (error) {
      console.error(error);
      return sendError(response, 500, 'The leaderboard could not be loaded. Please try again.');
    }
  });

  app.post('/api/auth/verify-2fa', challengeLimiter, requireCsrf, async (request, response) => {
    const state = getPendingAuthentication(request);
    if (state.error) {
      if (state.expired) {
        delete request.session.pendingAuth;
        await saveSession(request);
      }
      return sendError(response, state.locked ? 429 : 401, state.error);
    }
    const { pending } = state;
    const mfa = db.prepare('SELECT * FROM user_mfa WHERE user_id = ? AND enabled = 1').get(pending.userId);
    const user = db.prepare('SELECT id, username FROM users WHERE id = ?').get(pending.userId);
    const secret = mfa && decryptTotpSecret(mfa, encryptionKey);
    const timeStep = secret
      ? await verifyTotp(secret, request.body?.code, { now: clock(), afterTimeStep: mfa.last_totp_step })
      : null;
    if (!mfa || !user || timeStep === null) {
      await recordFailedAuthentication(request);
      const locked = request.session.pendingAuth.attempts >= 5;
      return sendError(response, locked ? 429 : 401, locked
        ? 'Too many unsuccessful attempts. Please try again later.'
        : 'The code is incorrect or has expired. Please try again.');
    }
    const consumed = db.prepare(`UPDATE user_mfa SET last_totp_step = ?, updated_at = ?
      WHERE user_id = ? AND enabled = 1 AND (last_totp_step IS NULL OR last_totp_step < ?)`)
      .run(timeStep, clock(), pending.userId, timeStep);
    if (consumed.changes !== 1) {
      await recordFailedAuthentication(request);
      return sendError(response, 401, 'The code is incorrect or has expired. Please try again.');
    }
    return completeLogin(request, response, user);
  });

  app.post('/api/auth/verify-recovery', challengeLimiter, requireCsrf, async (request, response) => {
    const state = getPendingAuthentication(request);
    if (state.error) {
      if (state.expired) {
        delete request.session.pendingAuth;
        await saveSession(request);
      }
      return sendError(response, state.locked ? 429 : 401, state.error);
    }
    const { pending } = state;
    const normalized = normalizeRecoveryCode(request.body?.code);
    if (!/^[A-F0-9]{32}$/.test(normalized)) {
      await recordFailedAuthentication(request);
      return sendError(response, 401, 'This recovery code is invalid or has already been used.');
    }
    const codeHash = hashSecret(normalized);
    const useCode = db.transaction(() => {
      const code = db.prepare(`SELECT id FROM recovery_codes
        WHERE user_id = ? AND code_hash = ? AND used_at IS NULL`).get(pending.userId, codeHash);
      if (!code) return false;
      return db.prepare('UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL')
        .run(clock(), code.id).changes === 1;
    });
    if (!useCode()) {
      await recordFailedAuthentication(request);
      return sendError(response, 401, 'This recovery code is invalid or has already been used.');
    }
    const user = db.prepare('SELECT id, username FROM users WHERE id = ?').get(pending.userId);
    if (!user) return sendError(response, 401, 'Please log in to continue.');
    return completeLogin(request, response, user, {
      message: 'You have successfully logged in using a recovery code. This code cannot be used again.'
    });
  });

  app.post('/api/auth/cancel-mfa', requireCsrf, async (request, response) => {
    if (!request.session.pendingAuth) return sendError(response, 401, 'Your verification session has expired. Please log in again.');
    await regenerateSession(request);
    request.session.csrfToken = randomBytes(24).toString('hex');
    await saveSession(request);
    return response.json({ message: 'Login cancelled.', csrfToken: request.session.csrfToken });
  });

  app.get('/api/auth/security', requirePlayer, (request, response) => {
    const mfa = db.prepare('SELECT enabled FROM user_mfa WHERE user_id = ?').get(request.session.user.id);
    const availableRecoveryCodes = db.prepare(`SELECT COUNT(*) AS count FROM recovery_codes
      WHERE user_id = ? AND used_at IS NULL`).get(request.session.user.id).count;
    return response.json({
      twoFactorEnabled: Boolean(mfa?.enabled),
      availableRecoveryCodes
    });
  });

  app.post('/api/auth/reauth', requirePlayer, requireCsrf, async (request, response) => {
    const { password } = request.body || {};
    if (typeof password !== 'string' || !password) return sendError(response, 400, 'Please enter your current password.');
    const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(request.session.user.id);
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return sendError(response, 401, 'Your password was not recognised.');
    }
    request.session.reauthenticatedAt = clock();
    await saveSession(request);
    return response.json({ message: 'Password confirmed.' });
  });

  app.post('/api/auth/2fa/setup', requirePlayer, requireCsrf, requireRecentReauth, requireTotpKey, async (request, response) => {
    const user = db.prepare('SELECT username FROM users WHERE id = ?').get(request.session.user.id);
    const existing = db.prepare('SELECT enabled FROM user_mfa WHERE user_id = ?').get(request.session.user.id);
    if (existing?.enabled) return sendError(response, 409, 'Two-factor authentication is already enabled.');
    const secret = generateTotpSecret();
    const encrypted = encryptTotpSecret(secret, encryptionKey);
    const expiresAt = clock() + 10 * 60 * 1000;
    const saved = db.prepare(`INSERT INTO user_mfa(
      user_id, enabled, pending_secret_ciphertext, pending_secret_iv, pending_secret_tag, pending_expires_at, updated_at
    ) VALUES(?, 0, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      pending_secret_ciphertext = excluded.pending_secret_ciphertext,
      pending_secret_iv = excluded.pending_secret_iv,
      pending_secret_tag = excluded.pending_secret_tag,
      pending_expires_at = excluded.pending_expires_at,
      updated_at = excluded.updated_at
    WHERE user_mfa.enabled = 0`).run(
      request.session.user.id,
      encrypted.secret_ciphertext,
      encrypted.secret_iv,
      encrypted.secret_tag,
      expiresAt,
      clock()
    );
    if (!saved.changes) return sendError(response, 409, 'Two-factor authentication is already enabled.');
    const uri = createTotpUri(secret, user.username);
    const qrCode = await QRCode.toDataURL(uri, { errorCorrectionLevel: 'M', margin: 1, width: 220 });
    return response.json({ qrCode, manualKey: secret, expiresAt });
  });

  app.post('/api/auth/2fa/enable', requirePlayer, requireCsrf, requireRecentReauth, requireTotpKey, async (request, response) => {
    const userId = request.session.user.id;
    const pending = db.prepare(`SELECT pending_secret_ciphertext AS secret_ciphertext,
      pending_secret_iv AS secret_iv, pending_secret_tag AS secret_tag, pending_expires_at
      FROM user_mfa WHERE user_id = ? AND enabled = 0`).get(userId);
    if (!pending) return sendError(response, 400, 'Start two-factor setup again to get a new verification code.');
    if (pending.pending_expires_at <= clock()) return sendError(response, 410, 'Your setup has expired. Please start again.');
    const secret = decryptTotpSecret(pending, encryptionKey);
    const timeStep = await verifyTotp(secret, request.body?.code, { now: clock() });
    if (timeStep === null) {
      return sendError(response, 400, 'Your verification code is incorrect or expired. Please enter the latest code from your authenticator app.');
    }
    const { codes, hashes } = createRecoveryCodes();
    const enable = db.transaction(() => {
      const changed = db.prepare(`UPDATE user_mfa SET
        secret_ciphertext = pending_secret_ciphertext,
        secret_iv = pending_secret_iv,
        secret_tag = pending_secret_tag,
        enabled = 1,
        last_totp_step = ?,
        pending_secret_ciphertext = NULL,
        pending_secret_iv = NULL,
        pending_secret_tag = NULL,
        pending_expires_at = NULL,
        updated_at = ?
        WHERE user_id = ? AND enabled = 0 AND pending_expires_at > ?
          AND pending_secret_ciphertext = ?`)
        .run(timeStep, clock(), userId, clock(), pending.secret_ciphertext);
      if (changed.changes !== 1) return false;
      const insert = db.prepare('INSERT INTO recovery_codes(user_id, code_hash, created_at) VALUES(?, ?, ?)');
      hashes.forEach(codeHash => insert.run(userId, codeHash, clock()));
      return true;
    });
    if (!enable()) return sendError(response, 409, 'Your setup expired or was already completed. Please start again.');
    return response.json({ message: 'Authenticator verified successfully.', recoveryCodes: codes });
  });

  app.post('/api/auth/2fa/cancel-setup', requirePlayer, requireCsrf, (request, response) => {
    db.prepare('DELETE FROM user_mfa WHERE user_id = ? AND enabled = 0').run(request.session.user.id);
    return response.json({ message: 'Two-factor setup cancelled.' });
  });

  app.post('/api/auth/2fa/recovery-codes', requirePlayer, requireCsrf, requireRecentReauth, requireTotpKey, async (request, response) => {
    const userId = request.session.user.id;
    const { password, code } = request.body || {};
    const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId);
    if (typeof password !== 'string' || !user || !(await bcrypt.compare(password, user.password_hash))) {
      return sendError(response, 401, 'Your password was not recognised.');
    }
    const mfa = db.prepare('SELECT * FROM user_mfa WHERE user_id = ? AND enabled = 1').get(userId);
    if (!mfa) return sendError(response, 409, 'Two-factor authentication is not enabled.');
    const secret = decryptTotpSecret(mfa, encryptionKey);
    const timeStep = await verifyTotp(secret, code, { now: clock(), afterTimeStep: mfa.last_totp_step });
    if (timeStep === null) return sendError(response, 401, 'Your verification code is incorrect or expired.');
    const { codes, hashes } = createRecoveryCodes();
    const replaceCodes = db.transaction(() => {
      const changed = db.prepare(`UPDATE user_mfa SET last_totp_step = ?, updated_at = ?
        WHERE user_id = ? AND enabled = 1 AND (last_totp_step IS NULL OR last_totp_step < ?)`)
        .run(timeStep, clock(), userId, timeStep);
      if (changed.changes !== 1) return false;
      db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
      const insert = db.prepare('INSERT INTO recovery_codes(user_id, code_hash, created_at) VALUES(?, ?, ?)');
      hashes.forEach(codeHash => insert.run(userId, codeHash, clock()));
      return true;
    });
    if (!replaceCodes()) return sendError(response, 401, 'Your verification code is incorrect or expired.');
    return response.json({ message: 'Recovery codes regenerated.', recoveryCodes: codes });
  });

  app.post('/api/auth/2fa/disable', requirePlayer, requireCsrf, requireTotpKey, async (request, response) => {
    const userId = request.session.user.id;
    const { password, code, recoveryCode } = request.body || {};
    const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId);
    if (typeof password !== 'string' || !user || !(await bcrypt.compare(password, user.password_hash))) {
      return sendError(response, 401, 'Your password was not recognised.');
    }
    const mfa = db.prepare('SELECT * FROM user_mfa WHERE user_id = ? AND enabled = 1').get(userId);
    if (!mfa) return sendError(response, 409, 'Two-factor authentication is not enabled.');

    let timeStep = null;
    let recoveryHash = null;
    if (typeof code === 'string' && /^\d{6}$/.test(code)) {
      timeStep = await verifyTotp(decryptTotpSecret(mfa, encryptionKey), code, {
        now: clock(),
        afterTimeStep: mfa.last_totp_step
      });
    } else {
      const normalized = normalizeRecoveryCode(recoveryCode);
      if (/^[A-F0-9]{32}$/.test(normalized)) recoveryHash = hashSecret(normalized);
    }
    if (timeStep === null && recoveryHash === null) {
      return sendError(response, 401, 'Enter a current authenticator code or an unused recovery code.');
    }
    const disable = db.transaction(() => {
      if (timeStep !== null) {
        const changed = db.prepare(`UPDATE user_mfa SET last_totp_step = ?, updated_at = ?
          WHERE user_id = ? AND enabled = 1 AND (last_totp_step IS NULL OR last_totp_step < ?)`)
          .run(timeStep, clock(), userId, timeStep);
        if (changed.changes !== 1) return false;
      } else {
        const codeRow = db.prepare(`SELECT id FROM recovery_codes
          WHERE user_id = ? AND code_hash = ? AND used_at IS NULL`).get(userId, recoveryHash);
        if (!codeRow) return false;
        const used = db.prepare('UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL')
          .run(clock(), codeRow.id);
        if (used.changes !== 1) return false;
      }
      db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM user_mfa WHERE user_id = ?').run(userId);
      return true;
    });
    if (!disable()) return sendError(response, 401, 'Your verification code is incorrect or has already been used.');
    await new Promise((resolve, reject) => {
      request.sessionStore.destroyUserSessions(userId, request.sessionID, error => error ? reject(error) : resolve());
    });
    request.session.reauthenticatedAt = clock();
    await saveSession(request);
    return response.json({ message: 'Two-factor authentication has been disabled successfully.' });
  });

  app.post('/api/game/start', requirePlayer, requireCsrf, (request, response) => {
    const result = db.prepare(`INSERT INTO game_attempts(user_id) VALUES(?)`).run(request.session.user.id);
    const attempt = db.prepare('SELECT * FROM game_attempts WHERE id = ?').get(result.lastInsertRowid);
    response.status(201).json({ attempt: publicState(attempt) });
  });

  app.post('/api/game/puzzle/discard', requirePlayer, requireCsrf, (request, response) => {
    const attempt = getLatestAttempt(request.session.user.id);
    if (!attempt || attempt.status !== 'active') return sendError(response, 409, 'There is no active adventure.');
    db.prepare('DELETE FROM puzzles WHERE attempt_id = ? AND answer_submitted = 0').run(attempt.id);
    response.json({ message: 'Unanswered puzzle cleared.' });
  });

  app.get('/api/game/puzzle', requirePlayer, async (request, response) => {
    const attempt = getLatestAttempt(request.session.user.id);
    if (!attempt || attempt.status !== 'active') return sendError(response, 409, 'Start or resume an active adventure first.');
    const pending = db.prepare('SELECT id, image_url FROM puzzles WHERE attempt_id = ? AND answer_submitted = 0 ORDER BY created_at DESC LIMIT 1').get(attempt.id);
    if (pending) return response.json({ puzzleId: pending.id, imageUrl: pending.image_url, source: pending.image_url.startsWith('data:') ? 'offline' : 'banana-api' });
    try {
      const offline = request.query.mode === 'offline';
      const puzzle = offline ? getOfflinePuzzle() : await getPuzzle();
      const puzzleId = randomUUID();
      db.prepare('INSERT INTO puzzles(id, attempt_id, image_url, solution) VALUES(?, ?, ?, ?)').run(puzzleId, attempt.id, puzzle.imageUrl, puzzle.solution);
      response.json({ puzzleId, imageUrl: puzzle.imageUrl, source: offline ? 'offline' : 'banana-api' });
    } catch {
      sendError(response, 503, 'The Banana puzzle service is unavailable. Retry in a moment, or choose Offline sample mode. No life was lost.');
    }
  });

  app.post('/api/game/answer', requirePlayer, requireCsrf, (request, response) => {
    const { puzzleId, answer } = request.body || {};
    if (typeof puzzleId !== 'string' || !Number.isInteger(answer) || answer < 0 || answer > 99) return sendError(response, 400, 'Enter a whole-number answer.');
    const attempt = getLatestAttempt(request.session.user.id);
    if (!attempt || attempt.status !== 'active') return sendError(response, 409, 'There is no active adventure.');
    const puzzle = db.prepare('SELECT * FROM puzzles WHERE id = ? AND attempt_id = ?').get(puzzleId, attempt.id);
    if (!puzzle) return sendError(response, 404, 'That puzzle does not belong to your current adventure.');
    if (puzzle.answer_submitted) return sendError(response, 409, 'This puzzle has already been answered.');

    const correct = answer === puzzle.solution;
    const nextCorrect = attempt.correct_answers + Number(correct);
    const nextLives = attempt.lives_remaining - Number(!correct);
    const status = nextLives === 0 ? 'game_over' : nextCorrect === 30 ? 'completed' : 'active';
    const transaction = db.transaction(() => {
      db.prepare('UPDATE puzzles SET answer_submitted = 1 WHERE id = ? AND answer_submitted = 0').run(puzzleId);
      db.prepare(`UPDATE game_attempts SET current_checkpoint = ?, correct_answers = ?, current_obstacle = ?, lives_remaining = ?, score = ?, status = ?, completed_at = CASE WHEN ? != 'active' THEN CURRENT_TIMESTAMP ELSE completed_at END WHERE id = ?`)
        .run(nextCorrect, nextCorrect, Math.min(5, Math.floor(nextCorrect / 5)), nextLives, attempt.score + Number(correct) * 100, status, status, attempt.id);
      if (status !== 'active') {
        db.prepare('INSERT INTO game_results(user_id, attempt_id, final_score, result) VALUES(?, ?, ?, ?)')
          .run(attempt.user_id, attempt.id, attempt.score + Number(correct) * 100, status);
      }
      if (status === 'completed') db.prepare('INSERT OR IGNORE INTO achievements(user_id, achievement_name) VALUES(?, ?)').run(attempt.user_id, 'Jungle Champion');
    });
    transaction();
    const updated = db.prepare('SELECT * FROM game_attempts WHERE id = ?').get(attempt.id);
    response.json({ correct, obstacleCompleted: correct && nextCorrect > 0 && nextCorrect % 5 === 0, attempt: publicState(updated), answerMessage: correct ? 'Correct! The explorer moves ahead.' : 'Not quite. One life has been used.' });
  });

  app.use('/api', (_request, response) => sendError(response, 404, 'That game service was not found.'));
  app.use((error, _request, response, _next) => {
    console.error(error);
    if (!response.headersSent) sendError(response, 500, 'Something went wrong. Please try again.');
  });
  return app;
}

const port = Number(process.env.PORT || 3000);
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createApp();
  app.listen(port, () => console.log(`Banana Quest listening on http://localhost:${port}`));
}

export default createApp;