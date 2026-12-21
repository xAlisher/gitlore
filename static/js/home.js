(() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let reqType = 'git';
  let statusInfo = null;
  let pendingEstimate = null;
  let disclosed = false;

  function initTheme() {
    const saved = localStorage.getItem('gitlore-theme');
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    }
    $('themeToggle').onclick = () => {
      const cur = document.documentElement.getAttribute('data-theme');
      const isDark = cur === 'dark' || (!cur && matchMedia('(prefers-color-scheme: dark)').matches);
      const next = isDark ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('gitlore-theme', next);
    };
  }

  function ymOffset(monthsBack) {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - monthsBack);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  function isGitHubUrl(raw) {
    const u = raw.trim().toLowerCase();
    return u.startsWith('https://github.com/') || u.startsWith('ssh://git@github.com/') || u.startsWith('git@github.com:');
  }

  function setPreset(kind) {
    if (kind === 'all') {
      $('periodFrom').value = '';
      $('periodTo').value = '';
    } else if (kind === '6m') {
      $('periodFrom').value = ymOffset(5);
      $('periodTo').value = ymOffset(0);
    } else if (kind === '12m') {
      $('periodFrom').value = ymOffset(11);
      $('periodTo').value = ymOffset(0);
    }
    clearEstimate();
  }

  function updateAiSwitchAvailability() {
    const url = $('repoUrl').value.trim();
    const aiReady = Boolean(statusInfo && statusInfo.ai && statusInfo.ai.available);
    const ghHost = !url || isGitHubUrl(url);

    if (!aiReady) {
      $('typeAi').disabled = true;
      $('aiHint').textContent = statusInfo?.ai?.reason || '';
      $('aiHint').className = 'field-hint warn';
      if (reqType === 'ai') setType('git', false);
    } else if (!ghHost) {
      $('typeAi').disabled = true;
      $('aiHint').textContent = 'Full AI is available for GitHub repositories only.';
      $('aiHint').className = 'field-hint';
      if (reqType === 'ai') setType('git', false);
    } else {
      $('typeAi').disabled = false;
      $('aiHint').textContent = reqType === 'ai'
        ? `${statusInfo.ai.backend} · ${statusInfo.ai.billing_note}`
        : '';
      $('aiHint').className = 'field-hint';
    }
  }

  function setType(t, applyDefaultPeriod = true) {
    if (t === 'ai' && $('typeAi').disabled) return;
    reqType = t;
    $('typeGit').setAttribute('aria-pressed', String(t === 'git'));
    $('typeAi').setAttribute('aria-pressed', String(t === 'ai'));
    $('submitBtn').textContent = t === 'ai' ? 'Estimate Full AI →' : 'Build Git Map →';
    $('submitHint').textContent = t === 'ai'
      ? 'Estimates threads & tokens first before calling any model.'
      : 'Local git history only · no AI or API keys required.';
    if (applyDefaultPeriod) {
      if (t === 'ai') setPreset('6m');
      else setPreset('all');
    }
    updateAiSwitchAvailability();
    clearEstimate();
    hideError();
  }

  function updateDisclosure() {
    const raw = $('repoUrl').value.trim();
    const show = raw.length > 0;
    $('clearUrl').hidden = !show;
    $('detailsPanel').hidden = !show;
    $('urlSub').hidden = show;
    if (show && !disclosed) {
      disclosed = true;
      setType('git', true);
    } else if (!show) {
      disclosed = false;
      clearEstimate();
      hideError();
    } else {
      updateAiSwitchAvailability();
    }
  }

  function showError(msg) {
    const box = $('formError');
    box.textContent = msg;
    box.hidden = false;
  }

  function hideError() {
    $('formError').hidden = true;
  }

  function clearEstimate() {
    pendingEstimate = null;
    $('estimateBox').hidden = true;
  }

  async function loadStatus() {
    try {
      const r = await fetch('/api/status');
      statusInfo = await r.json();
      $('versionInfo').textContent = `v${statusInfo.app_version}`;

      if (statusInfo.github_token_configured) {
        $('ghDot').className = 'dot ok';
        $('ghLabel').textContent = 'GitHub token';
        $('clearTokenBtn').hidden = false;
      } else {
        $('ghDot').className = 'dot warn';
        $('ghLabel').textContent = 'Set GitHub token';
        $('clearTokenBtn').hidden = true;
      }
      updateAiSwitchAvailability();
    } catch {
      $('ghLabel').textContent = 'GitHub token';
    }
  }

  async function checkPreviousRequests() {
    try {
      const r = await fetch('/api/requests');
      const data = await r.json();
      const items = data.requests || [];
      const link = $('prevReqLink');
      if (items.length > 0) {
        const running = items.some(x => x.status === 'queued' || x.status === 'running');
        link.textContent = running
          ? `Previous requests (${items.length} · running)`
          : `Previous requests (${items.length})`;
        link.hidden = false;
      } else {
        link.hidden = true;
      }
    } catch {
      $('prevReqLink').hidden = true;
    }
  }

  async function submitRequest(payload) {
    const r = await fetch('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.detail || `Request failed (${r.status})`);
    location.href = '/requests';
  }

  async function handleFormSubmit(e) {
    e.preventDefault();
    hideError();
    const url = $('repoUrl').value.trim();
    const period_from = $('periodFrom').value.trim() || null;
    const period_to = $('periodTo').value.trim() || null;
    if (!url) return showError('Paste a repository URL first.');

    const btn = $('submitBtn');
    btn.disabled = true;
    try {
      if (reqType === 'git') {
        await submitRequest({ url, type: 'git', period_from, period_to });
      } else {
        btn.textContent = 'Estimating…';
        const r = await fetch('/api/estimate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, period_from, period_to }),
        });
        const est = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(est.detail || `Estimate failed (${r.status})`);
        pendingEstimate = { url, type: 'ai', period_from, period_to };
        $('estimateSummary').textContent = `${est.repo} · ${est.period.from || 'start'} – ${est.period.to || 'latest'}`;
        $('estimateStats').innerHTML = `
          <div><b>${Number(est.threads_estimated).toLocaleString()}</b><span>threads</span></div>
          <div><b>~${Number(est.tokens_total_estimated).toLocaleString()}</b><span>approx. tokens</span></div>
          <div><b>${esc(est.backend)}</b><span>${esc(est.model || 'default')}</span></div>
        `;
        $('estimateNote').textContent = est.billing_note + (est.github_token_configured ? '' : ' GitHub token is unset (60 req/hr limit).');
        $('estimateBox').hidden = false;
      }
    } catch (err) {
      showError(err.message || 'Something went wrong.');
    } finally {
      btn.disabled = false;
      btn.textContent = reqType === 'ai' ? 'Estimate Full AI →' : 'Build Git Map →';
    }
  }

  function openTokenPanel(open) {
    const panel = $('tokenPanel');
    const willOpen = typeof open === 'boolean' ? open : panel.hidden;
    panel.hidden = !willOpen;
    $('ghPill').setAttribute('aria-expanded', String(willOpen));
    if (willOpen) $('ghTokenInput').focus();
  }

  function showTokenFeedback(msg, isErr = false) {
    const el = $('tokenFeedback');
    el.textContent = msg;
    el.className = isErr ? 'feedback err' : 'feedback ok';
    el.hidden = false;
  }

  initTheme();
  $('repoUrl').addEventListener('input', () => { clearEstimate(); hideError(); updateDisclosure(); });
  $('clearUrl').onclick = () => { $('repoUrl').value = ''; updateDisclosure(); $('repoUrl').focus(); };
  $('typeGit').onclick = () => setType('git', true);
  $('typeAi').onclick = () => setType('ai', true);
  for (const b of document.querySelectorAll('[data-preset]')) {
    b.onclick = () => setPreset(b.dataset.preset);
  }
  $('periodFrom').addEventListener('change', clearEstimate);
  $('periodTo').addEventListener('change', clearEstimate);
  $('reqForm').addEventListener('submit', handleFormSubmit);

  $('cancelAiBtn').onclick = clearEstimate;
  $('confirmAiBtn').onclick = async () => {
    if (!pendingEstimate) return;
    hideError();
    $('confirmAiBtn').disabled = true;
    try {
      await submitRequest(pendingEstimate);
    } catch (err) {
      showError(err.message || 'Could not start Full AI request.');
    } finally {
      $('confirmAiBtn').disabled = false;
    }
  };

  $('ghPill').onclick = () => openTokenPanel();
  $('closeTokenPanel').onclick = () => openTokenPanel(false);

  $('tokenForm').addEventListener('submit', async e => {
    e.preventDefault();
    const token = $('ghTokenInput').value.trim();
    if (!token) return showTokenFeedback('Paste a GitHub personal access token first.', true);
    const persist = $('persistTokenChk').checked;
    const btn = $('saveTokenBtn');
    btn.disabled = true;
    btn.textContent = 'Verifying…';
    try {
      const r = await fetch('/api/settings/github-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, persist }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.detail || `Failed (${r.status})`);
      $('ghTokenInput').value = '';
      const rl = data.rate_limit;
      const quota = rl && rl.limit ? ` · ${rl.remaining.toLocaleString()} / ${rl.limit.toLocaleString()} req/hr` : '';
      showTokenFeedback(`Verified${quota}. ${data.persisted ? 'Saved to .env (chmod 600).' : 'Active for this session.'}`);
      await loadStatus();
    } catch (err) {
      showTokenFeedback(err.message || 'Could not verify token.', true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Verify & Apply';
    }
  });

  $('clearTokenBtn').onclick = async () => {
    const persist = $('persistTokenChk').checked;
    const r = await fetch('/api/settings/github-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: '', persist }),
    });
    if (r.ok) {
      $('ghTokenInput').value = '';
      showTokenFeedback('GitHub token cleared.');
      await loadStatus();
    }
  };

  loadStatus();
  checkPreviousRequests();
})();
