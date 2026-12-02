async function api(url, options = {}) {
  const headers = { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers };
  if (options.method && options.method !== 'GET') {
    const sessionResponse = await fetch('/api/session', { credentials: 'same-origin' });
    const session = await sessionResponse.json();
    if (!sessionResponse.ok) throw new Error(session.error || 'Your session expired. Please log in again.');
    headers['X-CSRF-Token'] = session.csrfToken;
  }
  const response = await fetch(url, { credentials: 'same-origin', ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'The request could not be completed.');
  return data;
}

function notify(message, type = 'info') {
  document.dispatchEvent(new CustomEvent('banana-toast', { detail: { message, type } }));
}

function setMessage(selector, message, success = false) {
  const element = document.querySelector(selector);
  element.textContent = message;
  element.classList.toggle('success', success);
}

export function initializeAccountSecurity() {
  const dialog = document.querySelector('#security-dialog');
  const overview = document.querySelector('#security-overview');
  const flow = document.querySelector('#security-flow');
  let codesToSave = [];
  let codePurpose = '';

  function showView(id) {
    overview.classList.add('hidden');
    flow.classList.remove('hidden');
    document.querySelectorAll('.security-step').forEach(section => section.classList.toggle('hidden', section.id !== id));
    setMessage('#security-message', '');
  }

  function showOverview() {
    flow.classList.add('hidden');
    overview.classList.remove('hidden');
    document.querySelectorAll('.security-step').forEach(section => section.classList.add('hidden'));
  }

  async function refreshSecurityStatus() {
    try {
      const state = await api('/api/auth/security');
      document.querySelector('#security-status').textContent = state.twoFactorEnabled
        ? 'Your account is protected with two-factor authentication.'
        : 'Two-factor authentication is currently disabled. Enable it to add extra protection to your account.';
      document.querySelector('#recovery-status').textContent = state.twoFactorEnabled
        ? `${state.availableRecoveryCodes} recovery code${state.availableRecoveryCodes === 1 ? '' : 's'} available.`
        : 'Recovery codes are available after you enable two-factor authentication.';
      document.querySelector('#security-enable').classList.toggle('hidden', state.twoFactorEnabled);
      document.querySelector('#security-disable').classList.toggle('hidden', !state.twoFactorEnabled);
      document.querySelector('#regenerate-recovery').classList.toggle('hidden', !state.twoFactorEnabled);
      return state;
    } catch (error) {
      setMessage('#security-message', error.message);
      return null;
    }
  }

  async function openSecurity() {
    document.querySelector('#profile-dialog').close();
    showOverview();
    setMessage('#security-message', '');
    dialog.showModal();
    await refreshSecurityStatus();
  }

  function displayRecoveryCodes(codes, purpose) {
    codesToSave = codes;
    codePurpose = purpose;
    document.querySelector('#recovery-codes-title').textContent = purpose === 'setup'
      ? 'Save Your Recovery Codes'
      : 'Save Your New Recovery Codes';
    document.querySelector('#recovery-codes-description').textContent = purpose === 'setup'
      ? 'These recovery codes can help you log in if you lose access to your authenticator app. Save them somewhere safe.'
      : 'Your previous recovery codes were invalidated. Save these new codes somewhere safe.';
    document.querySelector('#recovery-code-list').textContent = codes.join('\n');
    document.querySelector('#saved-recovery-codes').checked = false;
    document.querySelector('#finish-security-setup').disabled = true;
    showView('recovery-codes-view');
  }

  async function cancelSetup() {
    const accepted = window.confirm('Cancel this security setup? The unfinished authenticator setup will be removed. You can start again later. This does not disable two-factor authentication if it has already been enabled.');
    if (!accepted) return;
    try {
      await api('/api/auth/2fa/cancel-setup', { method: 'POST', body: '{}' });
      codesToSave = [];
      showOverview();
      await refreshSecurityStatus();
    } catch (error) {
      setMessage('#security-message', error.message);
    }
  }

  document.querySelector('#account-security-button').addEventListener('click', openSecurity);
  document.querySelector('#close-security').addEventListener('click', () => {
    if (codePurpose && !document.querySelector('#saved-recovery-codes').checked
      && !window.confirm('Recovery codes are displayed only once. Closing now will lose these codes; you will need your authenticator to regenerate them later. Close anyway?')) return;
    dialog.close();
  });
  dialog.addEventListener('close', () => {
    codesToSave = [];
    codePurpose = '';
    document.querySelector('#recovery-code-list').textContent = '';
  });

  document.querySelector('#security-enable').addEventListener('click', () => showView('security-intro-view'));
  document.querySelector('#security-get-started').addEventListener('click', () => showView('security-install-view'));
  document.querySelector('#install-back').addEventListener('click', () => showView('security-intro-view'));
  document.querySelector('#auth-app-ready').addEventListener('click', () => showView('security-reauth-view'));
  document.querySelector('#reauth-back').addEventListener('click', () => showView('security-install-view'));

  document.querySelector('#security-reauth-form').addEventListener('submit', async event => {
    event.preventDefault();
    const password = document.querySelector('#security-password').value;
    const button = document.querySelector('#security-reauth-submit');
    if (!password) return setMessage('#security-reauth-message', 'Please enter your current password.');
    button.disabled = true;
    setMessage('#security-reauth-message', 'Confirming your password...', true);
    try {
      await api('/api/auth/reauth', { method: 'POST', body: JSON.stringify({ password }) });
      const setup = await api('/api/auth/2fa/setup', { method: 'POST', body: '{}' });
      document.querySelector('#setup-qr-code').src = setup.qrCode;
      document.querySelector('#setup-manual-key').value = setup.manualKey;
      showView('security-qr-view');
    } catch (error) {
      setMessage('#security-reauth-message', error.message);
    } finally {
      button.disabled = false;
    }
  });

  document.querySelector('#copy-setup-key').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(document.querySelector('#setup-manual-key').value);
      notify('Manual setup key copied.', 'success');
    } catch {
      notify('Unable to copy the setup key. Select and copy it manually.', 'error');
    }
  });
  document.querySelector('#setup-next').addEventListener('click', () => showView('security-verify-view'));
  document.querySelector('#setup-qr-back').addEventListener('click', () => showView('security-reauth-view'));
  document.querySelector('#setup-verify-back').addEventListener('click', () => showView('security-qr-view'));

  document.querySelector('#setup-code-form').addEventListener('submit', async event => {
    event.preventDefault();
    const code = document.querySelector('#setup-totp-code').value.trim();
    if (!/^\d{6}$/.test(code)) return setMessage('#setup-code-message', 'Enter exactly six digits from your authenticator app.');
    const button = document.querySelector('#setup-code-submit');
    button.disabled = true;
    setMessage('#setup-code-message', 'Checking your verification code...', true);
    try {
      const result = await api('/api/auth/2fa/enable', { method: 'POST', body: JSON.stringify({ code }) });
      displayRecoveryCodes(result.recoveryCodes, 'setup');
    } catch (error) {
      setMessage('#setup-code-message', error.message);
    } finally {
      button.disabled = false;
    }
  });

  document.querySelector('#saved-recovery-codes').addEventListener('change', event => {
    document.querySelector('#finish-security-setup').disabled = !event.currentTarget.checked;
  });
  document.querySelector('#finish-security-setup').addEventListener('click', async () => {
    if (!document.querySelector('#saved-recovery-codes').checked) return;
    if (codePurpose === 'setup') {
      codesToSave = [];
      codePurpose = '';
      document.querySelector('#recovery-code-list').textContent = '';
      showView('security-success-view');
      return;
    }
    codesToSave = [];
    codePurpose = '';
    document.querySelector('#recovery-code-list').textContent = '';
    showOverview();
    await refreshSecurityStatus();
    notify('Recovery codes regenerated.', 'success');
  });
  document.querySelector('#security-success-finish').addEventListener('click', async () => {
    showOverview();
    await refreshSecurityStatus();
    notify('Two-factor authentication enabled.', 'success');
  });

  document.querySelectorAll('[data-cancel-security]').forEach(button => button.addEventListener('click', cancelSetup));
  document.querySelector('#security-disable').addEventListener('click', () => showView('security-disable-view'));
  document.querySelector('#keep-2fa').addEventListener('click', showOverview);
  document.querySelector('#disable-2fa-form').addEventListener('submit', async event => {
    event.preventDefault();
    const password = document.querySelector('#disable-password').value;
    const code = document.querySelector('#disable-totp-code').value.trim();
    const recoveryCode = document.querySelector('#disable-recovery-code').value.trim();
    if (!password) return setMessage('#disable-2fa-message', 'Please enter your current password.');
    if (Boolean(code) === Boolean(recoveryCode)) return setMessage('#disable-2fa-message', 'Enter either an authenticator code or a recovery code.');
    const button = document.querySelector('#disable-2fa-submit');
    button.disabled = true;
    setMessage('#disable-2fa-message', 'Checking your account details...', true);
    try {
      const result = await api('/api/auth/2fa/disable', {
        method: 'POST',
        body: JSON.stringify({ password, ...(code ? { code } : { recoveryCode }) })
      });
      document.querySelector('#disable-2fa-form').reset();
      showOverview();
      await refreshSecurityStatus();
      notify(result.message, 'success');
    } catch (error) {
      setMessage('#disable-2fa-message', error.message);
    } finally {
      button.disabled = false;
    }
  });

  document.querySelector('#regenerate-recovery').addEventListener('click', () => showView('security-regenerate-view'));
  document.querySelector('#cancel-regenerate').addEventListener('click', showOverview);
  document.querySelector('#regenerate-codes-form').addEventListener('submit', async event => {
    event.preventDefault();
    const password = document.querySelector('#regenerate-password').value;
    const code = document.querySelector('#regenerate-totp-code').value.trim();
    if (!password) return setMessage('#regenerate-codes-message', 'Please enter your current password.');
    if (!/^\d{6}$/.test(code)) return setMessage('#regenerate-codes-message', 'Enter exactly six digits from your authenticator app.');
    const button = document.querySelector('#regenerate-codes-submit');
    button.disabled = true;
    setMessage('#regenerate-codes-message', 'Verifying your account...', true);
    try {
      await api('/api/auth/reauth', { method: 'POST', body: JSON.stringify({ password }) });
      const result = await api('/api/auth/2fa/recovery-codes', {
        method: 'POST',
        body: JSON.stringify({ password, code })
      });
      document.querySelector('#regenerate-codes-form').reset();
      displayRecoveryCodes(result.recoveryCodes, 'regenerate');
    } catch (error) {
      setMessage('#regenerate-codes-message', error.message);
    } finally {
      button.disabled = false;
    }
  });

  document.querySelector('#view-recovery-status').addEventListener('click', async () => {
    const state = await refreshSecurityStatus();
    if (state) notify(document.querySelector('#recovery-status').textContent, 'info');
  });
  document.querySelector('#copy-recovery-codes').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(codesToSave.join('\n'));
      notify('Recovery codes copied. Store them somewhere safe.', 'success');
    } catch {
      notify('Unable to copy recovery codes. Select and copy them manually.', 'error');
    }
  });
  document.querySelector('#download-recovery-codes').addEventListener('click', () => {
    const file = new Blob([codesToSave.join('\n')], { type: 'text/plain;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = 'banana-quest-recovery-codes.txt';
    link.click();
    URL.revokeObjectURL(link.href);
  });
  document.addEventListener('banana:logout', () => {
    if (dialog.open) dialog.close();
  });
}
