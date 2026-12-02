import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { generate } from 'otplib';
import { createApp } from '../server/app.js';
import { createDatabase } from '../server/database.js';

const sessionSecret = 'test-secret-with-more-than-thirty-two-characters';
const testEncryptionKey = randomBytes(32);

describe('account security', () => {
  let db;
  let app;
  let playerAgent;
  let csrf;
  let now;
  let messages;
  const servers = [];

  async function createAgent(targetApp = app) {
    const server = createServer(targetApp);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return request.agent(server);
  }

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    now = Date.parse('2026-12-02T10:00:00.000Z');
    messages = [];
    db = createDatabase(':memory:');
    app = createApp({
      db,
      sessionSecret,
      totpEncryptionKey: testEncryptionKey,
      appBaseUrl: 'http://localhost:3000',
      clock: () => now,
      emailService: {
        isReady: () => true,
        async sendPasswordReset(email, url) { messages.push({ email, url }); },
        getDevelopmentMessages: () => null
      }
    });
    playerAgent = await createAgent();
    csrf = (await playerAgent.get('/api/session').expect(200)).body.csrfToken;
  });

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    })));
    db.close();
  });

  async function registerAndLogin(agent = playerAgent, username = 'jungle_fox') {
    const initial = await agent.get('/api/session').expect(200);
    const registerToken = initial.body.csrfToken;
    await agent.post('/api/auth/register')
      .set('X-CSRF-Token', registerToken)
      .send({ username, email: `${username}@example.com`, password: 'StrongPass123' })
      .expect(201);
    const login = await agent.post('/api/auth/login')
      .set('X-CSRF-Token', registerToken)
      .send({ username, password: 'StrongPass123' })
      .expect(200);
    if (agent === playerAgent) csrf = login.body.csrfToken;
    return login.body;
  }

  async function loginExisting(agent, username = 'jungle_fox') {
    const token = (await agent.get('/api/session').expect(200)).body.csrfToken;
    return agent.post('/api/auth/login').set('X-CSRF-Token', token)
      .send({ username, password: 'StrongPass123' }).expect(200);
  }

  async function makeTotp(secret) {
    return generate({ secret, digits: 6, period: 30, epoch: Math.floor(now / 1000) });
  }

  async function setupTwoFactor() {
    await registerAndLogin();
    await playerAgent.post('/api/auth/reauth')
      .set('X-CSRF-Token', csrf).send({ password: 'StrongPass123' }).expect(200);
    const setup = await playerAgent.post('/api/auth/2fa/setup')
      .set('X-CSRF-Token', csrf).send({}).expect(200);
    const enabled = await playerAgent.post('/api/auth/2fa/enable')
      .set('X-CSRF-Token', csrf).send({ code: await makeTotp(setup.body.manualKey) }).expect(200);
    return { secret: setup.body.manualKey, codes: enabled.body.recoveryCodes };
  }

  it('uses generic reset responses and one-time hashed tokens while preserving progress and invalidating sessions', async () => {
    await registerAndLogin();
    const playerId = db.prepare('SELECT id FROM users WHERE username = ?').get('jungle_fox').id;
    db.prepare(`INSERT INTO game_attempts(user_id, current_checkpoint, correct_answers, current_obstacle, score)
      VALUES(?, 6, 6, 1, 600)`).run(playerId);
    const secondSession = await createAgent();
    await loginExisting(secondSession);

    const unknown = await playerAgent.post('/api/auth/forgot-password')
      .set('X-CSRF-Token', csrf).send({ email: 'unknown@example.com' }).expect(202);
    const known = await playerAgent.post('/api/auth/forgot-password')
      .set('X-CSRF-Token', csrf).send({ email: 'jungle_fox@example.com' }).expect(202);
    assert.deepEqual(known.body, unknown.body);
    assert.equal(messages.length, 2);

    const token = new URL(messages[1].url).searchParams.get('reset');
    const tokenHash = db.prepare('SELECT token_hash FROM password_reset_tokens WHERE user_id = ?')
      .get(playerId).token_hash;
    assert.notEqual(tokenHash, token);
    assert.equal(db.prepare('SELECT expires_at - created_at AS lifetime FROM password_reset_tokens WHERE user_id = ?')
      .get(playerId).lifetime, 15 * 60 * 1000);

    await playerAgent.post('/api/auth/reset-password')
      .set('X-CSRF-Token', csrf).send({ token, password: 'NewStrongPass456' }).expect(200);
    await playerAgent.get('/api/profile').expect(401);
    await secondSession.get('/api/profile').expect(401);
    assert.equal(db.prepare('SELECT id FROM users WHERE username = ?').get('jungle_fox').id, playerId);

    const newSession = await createAgent();
    await newSession.get('/api/session');
    const login = await newSession.post('/api/auth/login')
      .set('X-CSRF-Token', (await newSession.get('/api/session')).body.csrfToken)
      .send({ username: 'jungle_fox', password: 'NewStrongPass456' }).expect(200);
    assert.equal(login.body.user.id, playerId);
    const state = await newSession.get('/api/game/state').expect(200);
    assert.equal(state.body.attempt.checkpoint, 6);
    assert.equal(state.body.attempt.score, 600);
    assert.equal((await newSession.post('/api/auth/login')
      .set('X-CSRF-Token', (await newSession.get('/api/session')).body.csrfToken)
      .send({ username: 'jungle_fox', password: 'StrongPass123' })).status, 401);
    await newSession.post('/api/auth/reset-password')
      .set('X-CSRF-Token', (await newSession.get('/api/session')).body.csrfToken)
      .send({ token, password: 'AnotherStrong789' }).expect(400);
  });

  it('rejects invalid, expired, missing-email and unavailable-email reset requests without exposing accounts', async () => {
    await registerAndLogin();
    await playerAgent.post('/api/auth/forgot-password').set('X-CSRF-Token', csrf).send({ email: '' })
      .expect(400).expect(response => assert.equal(response.body.error, 'Please enter your email address.'));
    await playerAgent.post('/api/auth/forgot-password').set('X-CSRF-Token', csrf).send({ email: 'bad-address' })
      .expect(400).expect(response => assert.equal(response.body.error, 'Please enter a valid email address.'));

    const unavailableApp = createApp({
      db,
      sessionSecret,
      emailService: { isReady: () => false, async sendPasswordReset() { throw new Error('not configured'); } }
    });
    const unavailableAgent = await createAgent(unavailableApp);
    const unavailableCsrf = (await unavailableAgent.get('/api/session')).body.csrfToken;
    const registered = await unavailableAgent.post('/api/auth/forgot-password')
      .set('X-CSRF-Token', unavailableCsrf).send({ email: 'jungle_fox@example.com' }).expect(503);
    const unregistered = await unavailableAgent.post('/api/auth/forgot-password')
      .set('X-CSRF-Token', unavailableCsrf).send({ email: 'nobody@example.com' }).expect(503);
    assert.deepEqual(registered.body, unregistered.body);
    assert.match(registered.body.error, /unavailable/);

    const response = await playerAgent.post('/api/auth/forgot-password')
      .set('X-CSRF-Token', csrf).send({ email: 'jungle_fox@example.com' }).expect(202);
    const token = new URL(messages[0].url).searchParams.get('reset');
    assert.equal(response.body.message, 'If an account exists with this email address, a password reset link will be sent.');
    db.prepare('UPDATE password_reset_tokens SET expires_at = ?').run(now - 1);
    await playerAgent.post('/api/auth/reset-password').set('X-CSRF-Token', csrf)
      .send({ token, password: 'NewStrongPass456' }).expect(400)
      .expect(result => assert.match(result.body.error, /has expired/));
  });

  it('enables encrypted TOTP only after verification, issues hashed recovery codes, and protects pending login', async () => {
    await registerAndLogin();
    await playerAgent.post('/api/auth/reauth').set('X-CSRF-Token', csrf)
      .send({ password: 'StrongPass123' }).expect(200);
    const setup = await playerAgent.post('/api/auth/2fa/setup')
      .set('X-CSRF-Token', csrf).send({}).expect(200);
    assert.match(setup.body.qrCode, /^data:image\/png;base64,/);
    assert.match(setup.body.manualKey, /^[A-Z2-7]+$/);
    const pending = db.prepare('SELECT * FROM user_mfa').get();
    assert.equal(pending.enabled, 0);
    assert.notEqual(pending.pending_secret_ciphertext, setup.body.manualKey);

    await playerAgent.post('/api/auth/2fa/enable').set('X-CSRF-Token', csrf)
      .send({ code: '000000' }).expect(400);
    const enabled = await playerAgent.post('/api/auth/2fa/enable').set('X-CSRF-Token', csrf)
      .send({ code: await makeTotp(setup.body.manualKey) }).expect(200);
    assert.equal(enabled.body.recoveryCodes.length, 10);
    const storedCodes = db.prepare('SELECT code_hash FROM recovery_codes').all();
    assert.equal(storedCodes.length, 10);
    assert.equal(storedCodes.some(row => enabled.body.recoveryCodes.some(code => row.code_hash === code)), false);
    assert.equal(db.prepare('SELECT enabled FROM user_mfa').get().enabled, 1);
    assert.deepEqual((await playerAgent.get('/api/auth/security').expect(200)).body, {
      twoFactorEnabled: true,
      availableRecoveryCodes: 10
    });

    const pendingAgent = await createAgent();
    const pendingCsrf = (await pendingAgent.get('/api/session')).body.csrfToken;
    const login = await pendingAgent.post('/api/auth/login').set('X-CSRF-Token', pendingCsrf)
      .send({ username: 'jungle_fox', password: 'StrongPass123' }).expect(200);
    assert.equal(login.body.requiresTwoFactor, true);
    assert.equal(login.body.user, undefined);
    await pendingAgent.get('/api/profile').expect(401);
    await pendingAgent.get('/api/game/state').expect(401);
    await pendingAgent.get('/api/leaderboard').expect(401);

    now += 31_000;
    const code = await makeTotp(setup.body.manualKey);
    await pendingAgent.post('/api/auth/verify-2fa').set('X-CSRF-Token', login.body.csrfToken)
      .send({ code }).expect(200);
    await pendingAgent.get('/api/profile').expect(200);

    const replayAgent = await createAgent();
    const replayCsrf = (await replayAgent.get('/api/session')).body.csrfToken;
    const challenge = await replayAgent.post('/api/auth/login').set('X-CSRF-Token', replayCsrf)
      .send({ username: 'jungle_fox', password: 'StrongPass123' }).expect(200);
    await replayAgent.post('/api/auth/verify-2fa').set('X-CSRF-Token', challenge.body.csrfToken)
      .send({ code }).expect(401);
  });

  it('consumes recovery codes once and requires fresh factors to disable two-factor authentication', async () => {
    const { secret, codes } = await setupTwoFactor();
    const recoveryAgent = await createAgent();
    const recoveryCsrf = (await recoveryAgent.get('/api/session')).body.csrfToken;
    const challenge = await recoveryAgent.post('/api/auth/login').set('X-CSRF-Token', recoveryCsrf)
      .send({ username: 'jungle_fox', password: 'StrongPass123' }).expect(200);
    const recovered = await recoveryAgent.post('/api/auth/verify-recovery')
      .set('X-CSRF-Token', challenge.body.csrfToken).send({ code: codes[0] }).expect(200);
    assert.match(recovered.body.message, /cannot be used again/);

    const reuseAgent = await createAgent();
    const reuseCsrf = (await reuseAgent.get('/api/session')).body.csrfToken;
    const secondChallenge = await reuseAgent.post('/api/auth/login').set('X-CSRF-Token', reuseCsrf)
      .send({ username: 'jungle_fox', password: 'StrongPass123' }).expect(200);
    await reuseAgent.post('/api/auth/verify-recovery').set('X-CSRF-Token', secondChallenge.body.csrfToken)
      .send({ code: codes[0] }).expect(401);

    const otherSession = await createAgent();
    const otherCsrf = (await otherSession.get('/api/session')).body.csrfToken;
    await otherSession.post('/api/auth/login').set('X-CSRF-Token', otherCsrf)
      .send({ username: 'jungle_fox', password: 'StrongPass123' }).expect(200);

    await playerAgent.post('/api/auth/reauth').set('X-CSRF-Token', csrf)
      .send({ password: 'StrongPass123' }).expect(200);
    await playerAgent.post('/api/auth/2fa/disable').set('X-CSRF-Token', csrf)
      .send({ password: 'StrongPass123' }).expect(401);
    now += 31_000;
    await playerAgent.post('/api/auth/2fa/disable').set('X-CSRF-Token', csrf)
      .send({ password: 'StrongPass123', code: await makeTotp(secret) }).expect(200);
    assert.equal((await playerAgent.get('/api/auth/security').expect(200)).body.twoFactorEnabled, false);
    await otherSession.get('/api/profile').expect(401);
  });

  it('expires pending login challenges and locks them after five unsuccessful factor attempts', async () => {
    await setupTwoFactor();
    const expiredAgent = await createAgent();
    const expiredCsrf = (await expiredAgent.get('/api/session')).body.csrfToken;
    const expiredLogin = await expiredAgent.post('/api/auth/login').set('X-CSRF-Token', expiredCsrf)
      .send({ username: 'jungle_fox', password: 'StrongPass123' }).expect(200);
    now += 5 * 60 * 1000 + 1;
    await expiredAgent.post('/api/auth/verify-2fa').set('X-CSRF-Token', expiredLogin.body.csrfToken)
      .send({ code: '000000' }).expect(401)
      .expect(response => assert.match(response.body.error, /session has expired/));
    assert.equal((await expiredAgent.get('/api/session')).body.pendingAuthentication, false);

    const lockedAgent = await createAgent();
    const lockedCsrf = (await lockedAgent.get('/api/session')).body.csrfToken;
    const lockedLogin = await lockedAgent.post('/api/auth/login').set('X-CSRF-Token', lockedCsrf)
      .send({ username: 'jungle_fox', password: 'StrongPass123' }).expect(200);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await lockedAgent.post('/api/auth/verify-2fa').set('X-CSRF-Token', lockedLogin.body.csrfToken)
        .send({ code: '000000' }).expect(attempt === 5 ? 429 : 401);
    }
    await lockedAgent.post('/api/auth/verify-2fa').set('X-CSRF-Token', lockedLogin.body.csrfToken)
      .send({ code: '000000' }).expect(429);
  });
});
