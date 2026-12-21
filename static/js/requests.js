(() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeUrl = u => {
    if (typeof u !== 'string') return null;
    const s = u.trim();
    if (!s || /[\x00-\x1f\x7f\s]/.test(s)) return null;
    try {
      const p = new URL(s);
      return p.protocol === 'https:' ? p.href : null;
    } catch {
      return null;
    }
  };

  let statusInfo = null;
  let pollTimer = null;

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

  function showError(msg) {
    const box = $('listError');
    box.textContent = msg;
    box.hidden = false;
  }

  function formatDateShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toISOString().slice(0, 10);
  }

  function formatPeriod(r) {
    if (r.period_from && r.period_to) return `${r.period_from} – ${r.period_to}`;
    if (r.period_from) return `${r.period_from} – latest`;
    if (r.period_to) return `start – ${r.period_to}`;
    return 'Whole history';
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
    } catch {
      $('ghLabel').textContent = 'GitHub token';
    }
  }

  function renderRequests(items) {
    const wrap = $('reqListWrap');
    if (!items.length) {
      $('refreshHint').textContent = '';
      wrap.innerHTML = '<p class="url-sub">No previous requests yet. <a href="/">Analyse a repository →</a></p>';
      return;
    }

    const active = items.some(r => r.status === 'queued' || r.status === 'running');
    $('refreshHint').textContent = active ? 'updating…' : `${items.length}`;

    wrap.innerHTML = items.map(r => {
      const url = safeUrl(r.repo_url);
      const slugHtml = r.status === 'done'
        ? `<a class="repo-slug" href="/r/${encodeURIComponent(r.id)}">${esc(r.repo_slug)}</a>`
        : (url
          ? `<a class="repo-slug" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(r.repo_slug)}</a>`
          : `<span class="repo-slug">${esc(r.repo_slug)}</span>`);

      const typeTag = r.type === 'ai'
        ? '<span class="tag ai">Full AI</span>'
        : '<span class="tag">Git</span>';

      const subBits = [formatPeriod(r)];
      if (r.stats) {
        subBits.push(`${r.stats.people} people`);
        subBits.push(`${r.stats.commits} commits`);
        if (typeof r.stats.decisions === 'number') subBits.push(`${r.stats.decisions} AI decisions`);
      }
      if (r.created_at) subBits.push(formatDateShort(r.created_at));

      let statusExtra = '';
      if (r.status === 'running' || r.status === 'queued') {
        const pct = Math.round((r.progress || 0) * 100);
        statusExtra = `<div class="req-status-line running">${esc(r.step || r.status)} · ${pct}%</div>
          <div class="prog-bar"><div class="prog-fill" data-pct="${pct}"></div></div>`;
      } else if (r.status === 'waiting') {
        statusExtra = `<div class="req-status-line waiting">Waiting · ${esc(r.error || 'paused')}</div>`;
      } else if (r.status === 'failed') {
        statusExtra = `<div class="req-status-line failed">Failed · ${esc(r.error || 'error')}</div>`;
      }

      let right = '';
      if (r.status === 'done') {
        right += `<a class="btn primary" href="/r/${encodeURIComponent(r.id)}">Open →</a>`;
      }
      if (r.status === 'waiting' || r.status === 'failed') {
        right += `<button type="button" class="btn" data-resume="${esc(r.id)}">Resume</button>`;
      }
      if (r.status === 'waiting' && (r.error || '').includes('GITHUB_TOKEN') && (!statusInfo || !statusInfo.github_token_configured)) {
        right += `<button type="button" class="btn" data-open-token="1">Set token</button>`;
      }
      if (r.status !== 'running') {
        right += `<button type="button" class="icon-del" data-delete="${esc(r.id)}" title="Delete request &amp; snapshot" aria-label="Delete">×</button>`;
      }

      return `<div class="req-row">
        <div class="req-main">
          <div class="req-title">${slugHtml}${typeTag}</div>
          <div class="req-sub">${esc(subBits.join(' · '))}</div>
          ${statusExtra}
        </div>
        <div class="req-right">${right}</div>
      </div>`;
    }).join('');
    for (const bar of wrap.querySelectorAll('.prog-fill[data-pct]')) {
      bar.style.width = bar.dataset.pct + '%';
    }

    if (active && !pollTimer) {
      pollTimer = setInterval(loadRequests, 1800);
    } else if (!active && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function loadRequests() {
    try {
      const r = await fetch('/api/requests');
      const data = await r.json();
      renderRequests(data.requests || []);
    } catch {
      $('reqListWrap').innerHTML = '<p class="url-sub">Could not load requests.</p>';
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
      await loadRequests();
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
      await loadRequests();
    }
  };

  $('reqListWrap').addEventListener('click', async e => {
    const delBtn = e.target.closest('[data-delete]');
    if (delBtn) {
      if (!confirm('Delete this request and its saved snapshot?')) return;
      delBtn.disabled = true;
      const r = await fetch(`/api/requests/${encodeURIComponent(delBtn.dataset.delete)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        showError(d.detail || 'Could not delete request.');
      }
      await loadRequests();
      return;
    }
    const resBtn = e.target.closest('[data-resume]');
    if (resBtn) {
      resBtn.disabled = true;
      const r = await fetch(`/api/requests/${encodeURIComponent(resBtn.dataset.resume)}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        showError(d.detail || 'Could not resume request.');
      }
      await loadRequests();
      return;
    }
    if (e.target.closest('[data-open-token]')) openTokenPanel(true);
  });

  loadStatus();
  loadRequests();
})();
