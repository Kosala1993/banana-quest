import { audioManager } from './audioManager.js';
import { positionExplorer, showCheckpointMarkers } from './world.js';
import { initializeAccountSecurity } from './accountSecurity.js';

const screens = ['welcome-screen', 'auth-screen', 'forgot-screen', 'reset-screen', 'reset-success-screen', 'login-challenge-screen', 'recovery-login-screen', 'intro-screen', 'game-screen', 'end-screen'];
const obstacles = ['Climb the Mountain', 'Cross the Broken Bridge', 'Dark Forest', 'Hidden Cave', 'Waterfall Crossing', 'Ancient Gate'];
const obstacleAmbience = ['mountain', 'bridge', 'forest', 'cave', 'waterfall', 'gate'];
const obstacleMovement = ['mountain', 'bridge', 'forest', 'cave', 'waterfall', 'gate'];
let csrfToken = '';
let player = null;
let currentAttempt = null;
let puzzleId = null;
let offlineMode = false;
let authMode = 'register';
let resetToken = new URL(window.location.href).searchParams.get('reset') || '';
let toastGeneration = 0;
if (resetToken) window.history.replaceState(null, '', window.location.pathname);

function syncAudioToggle() {
  const toggles = document.querySelectorAll('.audio-toggle');
  toggles.forEach(toggle => {
    toggle.textContent = audioManager.getSoundEnabled() ? 'Sound: on' : 'Sound: off';
    toggle.setAttribute('aria-pressed', String(audioManager.getSoundEnabled()));
  });
}

function ensureAudioReady() {
  audioManager.initializeAudio();
}

function setSceneAmbience(attempt) {
  if (!attempt || attempt.status !== 'active') return;
  const ambienceName = obstacleAmbience[Math.min(obstacleAmbience.length - 1, Math.max(0, attempt.obstacleIndex ?? 0))] || 'mountain';
  audioManager.playAmbience(ambienceName);
}

async function api(url, options = {}) {
  const headers = { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.method && options.method !== 'GET' ? { 'X-CSRF-Token': csrfToken } : {}), ...options.headers };
  const response = await fetch(url, { credentials: 'same-origin', ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'The request could not be completed.');
  return data;
}

function showScreen(screenId) {
  if (screenId !== 'game-screen') audioManager.stopAmbience();
  screens.forEach(id => document.getElementById(id).classList.toggle('hidden', id !== screenId));
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function showToast(message, type = 'info') {
  const toast = document.querySelector('#toast');
  const labels = { success: 'Success', error: 'Error', warning: 'Warning', info: 'Notice' };
  toast.dataset.type = type;
  toast.textContent = `${labels[type] || labels.info}: ${message}`;
  toast.classList.add('visible');
  const generation = ++toastGeneration;
  window.setTimeout(() => {
    if (generation === toastGeneration) toast.classList.remove('visible');
  }, 3200);
}

function setAuthMode(mode) {
  authMode = mode;
  ensureAudioReady();
  const registering = mode === 'register';
  document.querySelector('#auth-title').textContent = registering ? 'Create your account' : 'Welcome back, explorer';
  document.querySelector('#auth-submit').textContent = registering ? 'Create account' : 'Log in';
  document.querySelector('#email-label').classList.toggle('hidden', !registering);
  document.querySelector('#confirm-label').classList.toggle('hidden', !registering);
  document.querySelector('#auth-form [name="email"]').required = registering;
  document.querySelector('#auth-form [name="confirmPassword"]').required = registering;
  document.querySelector('#auth-form [name="password"]').autocomplete = registering ? 'new-password' : 'current-password';
  document.querySelector('#forgot-password-link').classList.toggle('hidden', registering);
  document.querySelectorAll('[data-auth-mode]').forEach(button => button.classList.toggle('active', button.dataset.authMode === mode));
  document.querySelector('#auth-message').textContent = '';
}

function renderState(attempt) {
  currentAttempt = attempt;
  document.querySelector('#player-name').textContent = player.username;
  document.querySelector('#obstacle-name').textContent = attempt.obstacle;
  document.querySelector('#obstacle-progress').textContent = `${attempt.answersInObstacle} / 5`;
  document.querySelector('#score-value').textContent = attempt.score.toLocaleString();
  document.querySelector('#life-count').textContent = `${'♥ '.repeat(attempt.lives).trim()}${attempt.lives < 3 ? ` ${'♡ '.repeat(3 - attempt.lives).trim()}` : ''}`;
  document.querySelector('#life-count').setAttribute('aria-label', `${attempt.lives} lives remaining`);
  document.querySelector('#progress-label').textContent = `${attempt.checkpoint} / 30`;
  document.querySelector('#progress-fill').style.width = `${attempt.checkpoint / 30 * 100}%`;
  document.querySelector('#puzzle-source').textContent = offlineMode ? 'Offline sample' : 'Banana API';
  positionExplorer(attempt.checkpoint);
  if (attempt.status === 'active' && !document.querySelector('#game-screen').classList.contains('hidden')) setSceneAmbience(attempt);
}

async function loadPuzzle() {
  const placeholder = document.querySelector('#puzzle-placeholder');
  const image = document.querySelector('#puzzle-image');
  placeholder.classList.remove('hidden');
  placeholder.textContent = 'Finding a puzzle...';
  image.classList.add('hidden');
  document.querySelector('#answer-submit').disabled = true;
  try {
    const data = await api(`/api/game/puzzle${offlineMode ? '?mode=offline' : ''}`);
    puzzleId = data.puzzleId;
    offlineMode = data.source === 'offline';
    document.querySelector('#puzzle-source').textContent = offlineMode ? 'Offline sample' : 'Banana API';
    document.querySelector('#puzzle-mode-label').textContent = offlineMode ? 'OFFLINE SAMPLE PUZZLE' : 'BANANA API PUZZLE';
    image.src = data.imageUrl;
    image.onload = () => { placeholder.classList.add('hidden'); image.classList.remove('hidden'); };
    image.onerror = () => { placeholder.textContent = 'This puzzle image could not be displayed. Try loading another puzzle.'; };
    if (image.complete && image.naturalWidth) { placeholder.classList.add('hidden'); image.classList.remove('hidden'); }
    document.querySelector('#answer-submit').disabled = false;
    document.querySelector('#answer-input').focus({ preventScroll: true });
  } catch (error) {
    puzzleId = null;
    placeholder.textContent = error.message;
    document.querySelector('#answer-message').textContent = '';
  }
}

async function openGame(attempt) {
  renderState(attempt);
  showScreen('game-screen');
  setSceneAmbience(attempt);
  document.querySelector('#answer-message').textContent = '';
  if (attempt.status === 'completed' || attempt.status === 'game_over') return showEndScreen(attempt);
  await loadPuzzle();
}

function showEndScreen(attempt) {
  const won = attempt.status === 'completed';
  audioManager.stopAllSounds();
  if (won) {
    audioManager.playSound('victory');
  } else {
    audioManager.playSound('game-over');
  }
  document.querySelector('#end-eyebrow').textContent = won ? 'Jungle Champion achievement earned' : `${attempt.obstacle} · Game Over`;
  document.querySelector('#end-title').textContent = won ? 'Level 1 completed!' : 'The jungle wins this round.';
  document.querySelector('#end-copy').textContent = won
    ? 'You solved all 30 puzzles, opened the ancient gate, and found your way out of the Lost Jungle.'
    : `Your adventure ended at checkpoint ${attempt.checkpoint} on ${attempt.obstacle}. Your progress and final score have been saved.`;
  document.querySelector('#end-score-value').textContent = attempt.score.toLocaleString();
  showScreen('end-screen');
}

async function refreshWelcome() {
  const data = await api('/api/game/state');
  document.querySelector('#guest-actions').classList.add('hidden');
  document.querySelector('#player-actions').classList.remove('hidden');
  document.querySelector('#logout-button').classList.remove('hidden');
  document.querySelector('#welcome-back').textContent = `Welcome back, ${player.username}.`;
  currentAttempt = data.attempt;
  document.querySelector('#continue-button').textContent = data.attempt?.status === 'active' ? 'Continue adventure' : data.attempt ? 'View last result' : 'Read the story';
  document.querySelector('#restart-button').classList.toggle('hidden', !data.attempt);
  showScreen('welcome-screen');
}

async function showProfile() {
  ensureAudioReady();
  try {
    const data = await api('/api/profile');
    document.querySelector('#profile-username').textContent = `Explorer ${data.user.username}`;
    const results = document.querySelector('#results-list');
    results.innerHTML = data.results.length ? data.results.map(result => `<div class="result-row"><span>${result.result === 'completed' ? 'Level 1 complete' : 'Game over'} · ${new Date(result.completedAt).toLocaleDateString()}</span><strong>${result.score.toLocaleString()} pts</strong></div>`).join('') : '<p>No completed attempts yet.</p>';
    document.querySelector('#profile-dialog').showModal();
  } catch (error) { showToast(error.message); }
}

async function submitAnswer(event) {
  event.preventDefault();
  if (!puzzleId) return;
  const button = document.querySelector('#answer-submit');
  const answerInput = document.querySelector('#answer-input');
  const previousLives = currentAttempt?.lives ?? 3;
  const previousObstacle = currentAttempt?.obstacleIndex ?? 0;
  button.disabled = true;
  document.querySelector('#answer-message').textContent = 'Checking your answer...';
  try {
    const result = await api('/api/game/answer', { method: 'POST', body: JSON.stringify({ puzzleId, answer: Number(answerInput.value) }) });
    puzzleId = null;
    renderState(result.attempt);
    audioManager.stopAllSounds();
    if (result.correct) {
      audioManager.playSound('success');
      const movementName = obstacleMovement[previousObstacle] || 'mountain';
      audioManager.playSound(movementName);
    } else {
      audioManager.playSound('error');
      if (result.attempt.lives < previousLives) {
        audioManager.playSound('damage');
      }
    }
    document.querySelector('#answer-message').textContent = result.answerMessage;
    answerInput.value = '';
    await new Promise(resolve => window.setTimeout(resolve, result.attempt.status === 'completed' ? 1320 : 680));
    if (result.attempt.status !== 'active') return showEndScreen(result.attempt);
    if (result.obstacleCompleted) {
      audioManager.playSound('complete');
      showToast(`${obstacles[result.attempt.obstacleIndex - 1]} completed! Keep moving.`);
    }
    setSceneAmbience(result.attempt);
    await loadPuzzle();
  } catch (error) {
    document.querySelector('#answer-message').textContent = error.message;
    button.disabled = false;
  }
}

async function startNewAttempt(restarting = false) {
  ensureAudioReady();
  const data = await api('/api/game/start', { method: 'POST', body: '{}' });
  audioManager.stopAllSounds();
  audioManager.playSound(restarting ? 'restart' : 'start');
  await openGame(data.attempt);
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  ensureAudioReady();
  const form = event.currentTarget;
  const values = new FormData(form);
  const message = document.querySelector('#auth-message');
  message.classList.remove('success');
  message.textContent = '';
  if (authMode === 'register' && values.get('password') !== values.get('confirmPassword')) {
    message.textContent = 'Those passwords do not match.';
    audioManager.playSound('error');
    return;
  }
  const submit = document.querySelector('#auth-submit');
  submit.disabled = true;
  try {
    const route = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const body = { username: values.get('username'), password: values.get('password') };
    if (authMode === 'register') body.email = values.get('email');
    const result = await api(route, { method: 'POST', body: JSON.stringify(body) });
    if (authMode === 'register') {
      setAuthMode('login');
      message.classList.add('success');
      message.textContent = result.message;
      document.querySelector('#auth-form [name="username"]').value = body.username;
    } else {
      csrfToken = result.csrfToken;
      if (result.requiresTwoFactor) {
        showScreen('login-challenge-screen');
        document.querySelector('#login-totp-code').focus();
      } else {
        await finishLogin(result);
      }
    }
  } catch (error) {
    audioManager.playSound('error');
    message.textContent = error.message;
  } finally { submit.disabled = false; }
}

async function finishLogin(result) {
  csrfToken = result.csrfToken;
  player = result.user;
  await refreshWelcome();
  if (!currentAttempt) showScreen('intro-screen');
  if (result.message) showToast(result.message, 'success');
}

function showLogin() {
  setAuthMode('login');
  showScreen('auth-screen');
  document.querySelector('#auth-form [name="username"]').focus();
}

function setFormMessage(selector, message, type = 'error') {
  const element = document.querySelector(selector);
  element.textContent = message;
  element.classList.toggle('success', type === 'success');
}

async function requestPasswordReset(event) {
  event.preventDefault();
  const email = document.querySelector('#forgot-email').value.trim();
  if (!email) return setFormMessage('#forgot-message', 'Please enter your email address.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return setFormMessage('#forgot-message', 'Please enter a valid email address.');
  }
  const button = document.querySelector('#forgot-submit');
  button.disabled = true;
  setFormMessage('#forgot-message', 'Processing your password reset request...', 'info');
  try {
    const result = await api('/api/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
    setFormMessage('#forgot-message', result.message, 'success');
  } catch (error) {
    setFormMessage('#forgot-message', error.message);
  } finally {
    button.disabled = false;
  }
}

async function submitPasswordReset(event) {
  event.preventDefault();
  const password = document.querySelector('#new-password').value;
  const confirmation = document.querySelector('#confirm-new-password').value;
  if (!password) return setFormMessage('#reset-message', 'Please enter your new password.');
  if (password.length < 8 || password.length > 72) {
    return setFormMessage('#reset-message', 'Your password does not meet the required security rules.');
  }
  if (password !== confirmation) return setFormMessage('#reset-message', 'Your passwords do not match. Please try again.');
  if (!resetToken) return setFormMessage('#reset-message', 'This reset link is invalid. Please request a new link.');
  const button = document.querySelector('#reset-submit');
  button.disabled = true;
  setFormMessage('#reset-message', 'Updating your password...', 'info');
  try {
    await api('/api/auth/reset-password', { method: 'POST', body: JSON.stringify({ token: resetToken, password }) });
    resetToken = '';
    document.querySelector('#reset-form').reset();
    showScreen('reset-success-screen');
  } catch (error) {
    setFormMessage('#reset-message', error.message);
  } finally {
    button.disabled = false;
  }
}

async function submitTotpLogin(event) {
  event.preventDefault();
  const code = document.querySelector('#login-totp-code').value.trim();
  if (!/^\d{6}$/.test(code)) return setFormMessage('#login-totp-message', 'Enter the six-digit code from your authenticator app.');
  const button = document.querySelector('#totp-login-submit');
  button.disabled = true;
  setFormMessage('#login-totp-message', 'Checking your code...', 'info');
  try {
    const result = await api('/api/auth/verify-2fa', { method: 'POST', body: JSON.stringify({ code }) });
    await finishLogin(result);
  } catch (error) {
    setFormMessage('#login-totp-message', error.message);
  } finally {
    button.disabled = false;
  }
}

async function submitRecoveryLogin(event) {
  event.preventDefault();
  const code = document.querySelector('#login-recovery-code').value.trim();
  if (!code) return setFormMessage('#recovery-login-message', 'Please enter one of your recovery codes.');
  const button = document.querySelector('#recovery-login-submit');
  button.disabled = true;
  setFormMessage('#recovery-login-message', 'Checking your recovery code...', 'info');
  try {
    const result = await api('/api/auth/verify-recovery', { method: 'POST', body: JSON.stringify({ code }) });
    await finishLogin(result);
  } catch (error) {
    setFormMessage('#recovery-login-message', error.message);
  } finally {
    button.disabled = false;
  }
}

async function cancelMfaLogin() {
  try {
    const result = await api('/api/auth/cancel-mfa', { method: 'POST', body: '{}' });
    csrfToken = result.csrfToken;
    document.querySelector('#totp-login-form').reset();
    document.querySelector('#recovery-login-form').reset();
    showLogin();
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function logout() {
  ensureAudioReady();
  try {
    await api('/api/auth/logout', { method: 'POST', body: '{}' });
    audioManager.stopAllSounds();
    audioManager.playSound('logout');
    player = null;
    currentAttempt = null;
    window.dispatchEvent(new CustomEvent('banana:logout'));
    document.querySelector('#guest-actions').classList.remove('hidden');
    document.querySelector('#player-actions').classList.add('hidden');
    document.querySelector('#logout-button').classList.add('hidden');
    showScreen('welcome-screen');
  } catch (error) { showToast(error.message); }
}

document.querySelectorAll('[data-screen]').forEach(button => button.addEventListener('click', () => {
  ensureAudioReady();
  setAuthMode(button.dataset.screen);
  showScreen('auth-screen');
}));
document.querySelectorAll('[data-auth-mode]').forEach(button => button.addEventListener('click', () => {
  ensureAudioReady();
  setAuthMode(button.dataset.authMode);
}));
document.querySelectorAll('[data-home]').forEach(button => button.addEventListener('click', event => { event.preventDefault(); showScreen('welcome-screen'); }));
document.querySelectorAll('[data-logout]').forEach(button => button.addEventListener('click', logout));
document.querySelector('#auth-form').addEventListener('submit', handleAuthSubmit);
document.querySelector('#forgot-password-link').addEventListener('click', () => {
  document.querySelector('#forgot-form').reset();
  setFormMessage('#forgot-message', '');
  showScreen('forgot-screen');
});
document.querySelectorAll('[data-login]').forEach(button => button.addEventListener('click', showLogin));
document.querySelector('#forgot-form').addEventListener('submit', requestPasswordReset);
document.querySelector('#reset-form').addEventListener('submit', submitPasswordReset);
document.querySelectorAll('[data-toggle-password]').forEach(button => button.addEventListener('click', () => {
  const input = document.getElementById(button.dataset.togglePassword);
  input.type = input.type === 'password' ? 'text' : 'password';
  button.textContent = input.type === 'password' ? 'Show' : 'Hide';
}));
document.querySelector('#totp-login-form').addEventListener('submit', submitTotpLogin);
document.querySelector('#recovery-login-form').addEventListener('submit', submitRecoveryLogin);
document.querySelector('#use-recovery-button').addEventListener('click', () => showScreen('recovery-login-screen'));
document.querySelector('#back-to-totp-button').addEventListener('click', () => showScreen('login-challenge-screen'));
document.querySelector('#cancel-mfa-button').addEventListener('click', cancelMfaLogin);
document.querySelector('#cancel-recovery-button').addEventListener('click', cancelMfaLogin);
document.querySelector('#answer-form').addEventListener('submit', submitAnswer);
document.querySelector('#begin-button').addEventListener('click', async () => {
  ensureAudioReady();
  try { await startNewAttempt(); } catch (error) { showToast(error.message); }
});
document.querySelector('#continue-button').addEventListener('click', async () => {
  ensureAudioReady();
  if (!currentAttempt) return showScreen('intro-screen');
  if (currentAttempt.status === 'active') return openGame(currentAttempt);
  showEndScreen(currentAttempt);
});
document.querySelector('#restart-button').addEventListener('click', async () => {
  ensureAudioReady();
  try { await startNewAttempt(true); } catch (error) { showToast(error.message); }
});
document.querySelector('#end-restart').addEventListener('click', async () => {
  ensureAudioReady();
  try { await startNewAttempt(true); } catch (error) { showToast(error.message); }
});
document.querySelector('#offline-toggle').addEventListener('click', async event => {
  ensureAudioReady();
  const toggleButton = event.currentTarget;
  toggleButton.disabled = true;
  try {
    if (puzzleId) await api('/api/game/puzzle/discard', { method: 'POST', body: '{}' });
    puzzleId = null;
  } catch (error) {
    showToast(error.message);
    toggleButton.disabled = false;
    return;
  }
  offlineMode = !offlineMode;
  toggleButton.textContent = offlineMode ? 'Use Banana API puzzles' : 'Use offline sample puzzles';
  await loadPuzzle();
  toggleButton.disabled = false;
});
document.querySelector('#profile-button').addEventListener('click', showProfile);
document.querySelector('#profile-game-button').addEventListener('click', showProfile);
document.querySelector('#close-profile').addEventListener('click', () => document.querySelector('#profile-dialog').close());
document.querySelectorAll('.audio-toggle').forEach(button => button.addEventListener('click', () => {
  const enabled = !audioManager.getSoundEnabled();
  audioManager.setSoundEnabled(enabled);
  audioManager.setMusicEnabled(enabled);
  syncAudioToggle();
  audioManager.playSound('ui');
  if (enabled && !document.querySelector('#game-screen').classList.contains('hidden')) setSceneAmbience(currentAttempt);
  else audioManager.stopAmbience();
}));

document.addEventListener('click', event => {
  if (!event.target.closest('button') || event.target.closest('.audio-toggle')) return;
  ensureAudioReady();
  audioManager.playSound('ui');
}, { capture: true });
document.querySelector('#sound-volume').addEventListener('input', event => audioManager.setSoundVolume(Number(event.target.value)));
document.querySelector('#ambience-volume').addEventListener('input', event => audioManager.setAmbienceVolume(Number(event.target.value)));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) audioManager.stopAllSounds();
  else if (!document.querySelector('#game-screen').classList.contains('hidden')) setSceneAmbience(currentAttempt);
});

async function initialize() {
  showCheckpointMarkers();
  try {
    const sessionData = await api('/api/session');
    csrfToken = sessionData.csrfToken;
    if (resetToken) {
      showScreen('reset-screen');
      return;
    }
    if (sessionData.pendingAuthentication) {
      showScreen('login-challenge-screen');
      return;
    }
    if (!sessionData.user) return;
    player = sessionData.user;
    await refreshWelcome();
    if (!currentAttempt) showScreen('intro-screen');
  } catch (error) { showToast(error.message); }
}

initialize();
initializeAccountSecurity();
syncAudioToggle();
document.addEventListener('banana-toast', event => showToast(event.detail.message, event.detail.type));
