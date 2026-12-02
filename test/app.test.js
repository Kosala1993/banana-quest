import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { createDatabase } from '../server/database.js';
import { createBananaService, getOfflinePuzzle } from '../server/bananaService.js';

const puzzle = { imageUrl: 'https://www.sanfoh.com/uob/banana/data/sample.png', solution: 5 };

describe('Banana Quest application', () => {
  let db;
  let app;
  let playerAgent;
  let csrf;

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    db = createDatabase(':memory:');
    app = createApp({ db, getPuzzle: async () => puzzle, sessionSecret: 'test-secret-with-more-than-thirty-two-characters' });
    playerAgent = request.agent(app);
    csrf = (await playerAgent.get('/api/session').expect(200)).body.csrfToken;
  });

  afterEach(() => { db.close(); });

  async function registerAndLogin(agent = playerAgent, username = 'jungle_fox') {
    let token = csrf;
    if (agent !== playerAgent) token = (await agent.get('/api/session').expect(200)).body.csrfToken;
    await agent.post('/api/auth/register').set('X-CSRF-Token', token).send({ username, email: `${username}@example.com`, password: 'StrongPass123' }).expect(201);
    const response = await agent.post('/api/auth/login').set('X-CSRF-Token', token).send({ username, password: 'StrongPass123' }).expect(200);
    if (agent === playerAgent) csrf = response.body.csrfToken;
    return response.body.csrfToken;
  }

  async function startAttempt(agent = playerAgent, token = csrf) {
    return agent.post('/api/game/start').set('X-CSRF-Token', token).send({ score: 999999, lives: 99 }).expect(201);
  }

  async function answerNext(value = 5, agent = playerAgent, token = csrf) {
    const found = await agent.get('/api/game/puzzle').expect(200);
    const submitted = await agent.post('/api/game/answer').set('X-CSRF-Token', token).send({ puzzleId: found.body.puzzleId, answer: value }).expect(200);
    return { found, submitted };
  }

  it('registers unique users, logs in, protects routes, and destroys the session on logout', async () => {
    await playerAgent.get('/api/game/state').expect(401);
    await playerAgent.post('/api/auth/register').send({ username: 'jungle_fox', email: 'fox@example.com', password: 'StrongPass123' }).expect(403);
    await playerAgent.post('/api/auth/register').set('X-CSRF-Token', csrf).send({ username: 'jungle_fox', email: 'fox@example.com', password: 'StrongPass123' }).expect(201);
    await playerAgent.post('/api/auth/register').set('X-CSRF-Token', csrf).send({ username: 'JUNGLE_FOX', email: 'other@example.com', password: 'StrongPass123' }).expect(409);
    await playerAgent.post('/api/auth/login').set('X-CSRF-Token', csrf).send({ username: 'jungle_fox', password: 'wrong-password' }).expect(401);
    const login = await playerAgent.post('/api/auth/login').set('X-CSRF-Token', csrf).send({ username: 'JUNGLE_FOX', password: 'StrongPass123' }).expect(200);
    csrf = login.body.csrfToken;
    assert.equal(login.body.user.username, 'jungle_fox');
    const stored = db.prepare('SELECT password_hash FROM users').get();
    assert.notEqual(stored.password_hash, 'StrongPass123');
    assert.match(stored.password_hash, /^\$2/);
    await playerAgent.get('/api/profile').expect(200);
    await playerAgent.post('/api/auth/logout').set('X-CSRF-Token', csrf).send({}).expect(200);
    await playerAgent.get('/api/profile').expect(401);
  });

  it('keeps Banana solutions private and advances through all six connected obstacles', async () => {
    await registerAndLogin();
    const start = await startAttempt();
    assert.equal(start.body.attempt.checkpoint, 0);
    assert.equal(start.body.attempt.lives, 3);
    assert.equal(start.body.attempt.score, 0);

    const first = await playerAgent.get('/api/game/puzzle').expect(200);
    assert.equal(first.body.source, 'banana-api');
    assert.equal(first.body.solution, undefined);
    const correct = await playerAgent.post('/api/game/answer').set('X-CSRF-Token', csrf).send({ puzzleId: first.body.puzzleId, answer: 5, score: 90000 }).expect(200);
    assert.equal(correct.body.attempt.checkpoint, 1);
    assert.equal(correct.body.attempt.score, 100);
    await playerAgent.post('/api/game/answer').set('X-CSRF-Token', csrf).send({ puzzleId: first.body.puzzleId, answer: 5 }).expect(409);

    for (let checkpoint = 2; checkpoint <= 30; checkpoint += 1) {
      const { submitted } = await answerNext();
      assert.equal(submitted.body.attempt.checkpoint, checkpoint);
      assert.equal(submitted.body.attempt.score, checkpoint * 100);
      if (checkpoint === 5) assert.equal(submitted.body.attempt.obstacle, 'Cross the Broken Bridge');
      if (checkpoint === 10) assert.equal(submitted.body.attempt.obstacle, 'Dark Forest');
      if (checkpoint === 15) assert.equal(submitted.body.attempt.obstacle, 'Hidden Cave');
      if (checkpoint === 20) assert.equal(submitted.body.attempt.obstacle, 'Waterfall Crossing');
      if (checkpoint === 25) assert.equal(submitted.body.attempt.obstacle, 'Ancient Gate');
    }
    const state = await playerAgent.get('/api/game/state').expect(200);
    assert.equal(state.body.attempt.status, 'completed');
    assert.equal(state.body.attempt.checkpoint, 30);
    assert.equal(state.body.attempt.score, 3000);
    assert.equal(state.body.attempt.lives, 3);
    assert.equal(state.body.results[0].result, 'completed');
    assert.equal(db.prepare('SELECT achievement_name FROM achievements').get().achievement_name, 'Jungle Champion');
  });

  it('takes one life for each wrong answer, ends after three, and starts a fresh attempt on restart', async () => {
    await registerAndLogin();
    await startAttempt();
    for (const remaining of [2, 1, 0]) {
      const { submitted } = await answerNext(4);
      assert.equal(submitted.body.attempt.lives, remaining);
      assert.equal(submitted.body.attempt.score, 0);
    }
    const state = (await playerAgent.get('/api/game/state').expect(200)).body.attempt;
    assert.equal(state.status, 'game_over');
    await playerAgent.get('/api/game/puzzle').expect(409);
    const restarted = await startAttempt();
    assert.equal(restarted.body.attempt.checkpoint, 0);
    assert.equal(restarted.body.attempt.lives, 3);
    assert.equal(restarted.body.attempt.score, 0);
  });

  it('supports an explicit offline sample and returns a retryable service error without losing a life', async () => {
    await registerAndLogin();
    await startAttempt();
    const offline = await playerAgent.get('/api/game/puzzle?mode=offline').expect(200);
    assert.equal(offline.body.source, 'offline');
    assert.match(offline.body.imageUrl, /^data:image\/svg\+xml,/);
    await playerAgent.post('/api/game/puzzle/discard').set('X-CSRF-Token', csrf).send({}).expect(200);
    const livesBefore = (await playerAgent.get('/api/game/state')).body.attempt.lives;
    const brokenApp = createApp({ db, getPuzzle: async () => { throw new Error('network is down'); }, sessionSecret: 'test-secret-with-more-than-thirty-two-characters' });
    const brokenAgent = request.agent(brokenApp);
    const newCsrf = (await brokenAgent.get('/api/session')).body.csrfToken;
    const login = await brokenAgent.post('/api/auth/login').set('X-CSRF-Token', newCsrf).send({ username: 'jungle_fox', password: 'StrongPass123' }).expect(200);
    await brokenAgent.get('/api/game/puzzle').expect(503);
    assert.equal((await playerAgent.get('/api/game/state')).body.attempt.lives, livesBefore);
    assert.ok(login.body.csrfToken);
    assert.ok(getOfflinePuzzle().solution >= 2);
  });

  it('isolates another player’s puzzle and ignores client-supplied score changes', async () => {
    await registerAndLogin();
    await startAttempt();
    const issued = await playerAgent.get('/api/game/puzzle').expect(200);
    const otherAgent = request.agent(app);
    const otherCsrf = await registerAndLogin(otherAgent, 'other_explorer');
    await startAttempt(otherAgent, otherCsrf);
    await otherAgent.post('/api/game/answer').set('X-CSRF-Token', otherCsrf).send({ puzzleId: issued.body.puzzleId, answer: 5, score: 999999 }).expect(404);
    const otherState = await otherAgent.get('/api/game/state').expect(200);
    assert.equal(otherState.body.attempt.score, 0);
    assert.equal(otherState.body.attempt.checkpoint, 0);
  });

  it('returns an empty leaderboard, rejects invalid limits, and rejects unauthorized access', async () => {
    await playerAgent.get('/api/leaderboard').expect(401);
    await registerAndLogin();
    const empty = await playerAgent.get('/api/leaderboard?limit=10').expect(200);
    assert.deepEqual(empty.body, { leaderboard: [], currentPlayer: null });
    await playerAgent.get('/api/leaderboard?limit=11').expect(400);
    await playerAgent.post('/api/leaderboard').set('X-CSRF-Token', csrf).send({ score: 3000 }).expect(404);
  });

  it('ranks completed players, excludes unfinished and game-over results, and keeps one best attempt per player', async () => {
    await registerAndLogin();
    const playerId = db.prepare('SELECT id FROM users WHERE username = ?').get('jungle_fox').id;
    const addResult = (userId, username, score, completedAt, result = 'completed') => {
      const attempt = db.prepare('INSERT INTO game_attempts(user_id, score, status, completed_at) VALUES(?, ?, ?, ?)').run(
        userId,
        score,
        result === 'completed' ? 'completed' : result === 'game_over' ? 'game_over' : 'active',
        completedAt
      ).lastInsertRowid;
      db.prepare('INSERT INTO game_results(user_id, attempt_id, final_score, result, completed_at) VALUES(?, ?, ?, ?, ?)')
        .run(userId, attempt, score, result, completedAt);
    };
    addResult(playerId, 'jungle_fox', 2000, '2026-11-10T10:00:00Z');
    addResult(playerId, 'jungle_fox', 3000, '2026-11-12T10:00:00Z');
    addResult(playerId, 'jungle_fox', 2500, '2026-11-11T10:00:00Z');

    const secondId = db.prepare('INSERT INTO users(username, email, password_hash) VALUES(?, ?, ?)')
      .run('second_fox', 'second@example.com', 'unused').lastInsertRowid;
    addResult(secondId, 'second_fox', 3000, '2026-11-11T10:00:00Z');
    addResult(secondId, 'second_fox', 2800, '2026-11-09T10:00:00Z');
    const thirdId = db.prepare('INSERT INTO users(username, email, password_hash) VALUES(?, ?, ?)')
      .run('third_fox', 'third@example.com', 'unused').lastInsertRowid;
    addResult(thirdId, 'third_fox', 1000, '2026-11-13T10:00:00Z', 'game_over');
    addResult(thirdId, 'third_fox', 900, '2026-11-14T10:00:00Z', 'active');

    const response = await playerAgent.get('/api/leaderboard?limit=10').expect(200);
    assert.equal(response.body.leaderboard.length, 2);
    assert.equal(response.body.leaderboard[0].username, 'second_fox');
    assert.equal(response.body.leaderboard[0].score, 3000);
    assert.equal(response.body.leaderboard[1].username, 'jungle_fox');
    assert.equal(response.body.leaderboard[1].score, 3000);
    assert.equal(response.body.leaderboard[1].isCurrentPlayer, true);
    assert.equal(response.body.currentPlayer.rank, 2);
  });

  it('uses earlier completion time, then user ID for deterministic tied rankings', async () => {
    await registerAndLogin();
    const firstId = db.prepare('SELECT id FROM users WHERE username = ?').get('jungle_fox').id;
    const insertResult = (userId, score, completedAt) => {
      const attemptId = db.prepare('INSERT INTO game_attempts(user_id, score, status, completed_at) VALUES(?, ?, ?, ?)')
        .run(userId, score, 'completed', completedAt).lastInsertRowid;
      db.prepare('INSERT INTO game_results(user_id, attempt_id, final_score, result, completed_at) VALUES(?, ?, ?, ?, ?)')
        .run(userId, attemptId, score, 'completed', completedAt);
    };
    insertResult(firstId, 3000, '2026-11-12T10:00:00Z');
    const tiedSecondId = db.prepare('INSERT INTO users(username, email, password_hash) VALUES(?, ?, ?)')
      .run('second_tie', 'tie2@example.com', 'unused').lastInsertRowid;
    insertResult(tiedSecondId, 3000, '2026-11-11T10:00:00Z');
    const tiedThirdId = db.prepare('INSERT INTO users(username, email, password_hash) VALUES(?, ?, ?)')
      .run('third_tie', 'tie3@example.com', 'unused').lastInsertRowid;
    insertResult(tiedThirdId, 3000, '2026-11-11T10:00:00Z');

    const response = await playerAgent.get('/api/leaderboard?limit=50').expect(200);
    assert.deepEqual(response.body.leaderboard.map(row => row.rank), [1, 2, 3]);
    assert.equal(response.body.leaderboard[0].username, 'second_tie');
    assert.equal(response.body.leaderboard[1].username, 'third_tie');
    assert.equal(response.body.leaderboard[2].username, 'jungle_fox');
  });

  it('shows a qualifying current player outside the Top 10 and supports both limits', async () => {
    await registerAndLogin();
    const currentId = db.prepare('SELECT id FROM users WHERE username = ?').get('jungle_fox').id;
    for (let index = 1; index <= 12; index += 1) {
      const userId = db.prepare('INSERT INTO users(username, email, password_hash) VALUES(?, ?, ?)')
        .run(`rank_${index}`, `rank${index}@example.com`, 'unused').lastInsertRowid;
      const attemptId = db.prepare('INSERT INTO game_attempts(user_id, score, status, completed_at) VALUES(?, ?, ?, ?)')
        .run(userId, 3000 - index * 100, 'completed', `2026-11-${String(index).padStart(2, '0')}T10:00:00Z`).lastInsertRowid;
      db.prepare('INSERT INTO game_results(user_id, attempt_id, final_score, result, completed_at) VALUES(?, ?, ?, ?, ?)')
        .run(userId, attemptId, 3000 - index * 100, 'completed', `2026-11-${String(index).padStart(2, '0')}T10:00:00Z`);
    }
    const attemptId = db.prepare('INSERT INTO game_attempts(user_id, score, status, completed_at) VALUES(?, ?, ?, ?)')
      .run(currentId, 100, 'completed', '2026-12-01T10:00:00Z').lastInsertRowid;
    db.prepare('INSERT INTO game_results(user_id, attempt_id, final_score, result, completed_at) VALUES(?, ?, ?, ?, ?)')
      .run(currentId, attemptId, 100, 'completed', '2026-12-01T10:00:00Z');

    const top10 = await playerAgent.get('/api/leaderboard?limit=10').expect(200);
    assert.equal(top10.body.leaderboard.length, 10);
    assert.equal(top10.body.currentPlayer.rank, 13);
    assert.equal(top10.body.leaderboard.some(row => row.isCurrentPlayer), false);
    const top50 = await playerAgent.get('/api/leaderboard?limit=50').expect(200);
    assert.equal(top50.body.leaderboard.length, 13);
  });
});

describe('Banana API adapter', () => {
  it('validates the documented puzzle response and rejects unsafe image hosts', async () => {
    const valid = createBananaService({ fetchImpl: async () => ({ ok: true, json: async () => ({ question: puzzle.imageUrl, solution: '5' }) }) });
    assert.deepEqual(await valid(), puzzle);
    const unsafe = createBananaService({ fetchImpl: async () => ({ ok: true, json: async () => ({ question: 'https://example.com/puzzle.png', solution: 5 }) }) });
    await assert.rejects(unsafe, /unsafe puzzle image URL/);
    const invalid = createBananaService({ fetchImpl: async () => ({ ok: true, json: async () => ({ question: puzzle.imageUrl, solution: 'many' }) }) });
    await assert.rejects(invalid, /unexpected puzzle format/);
  });
});