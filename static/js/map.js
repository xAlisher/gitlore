(() => {
  const SUPPORTED_SCHEMA_MAJOR = 1;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const SPEEDS = [
    { label: '0.5×', ms: 1200 },
    { label: '1×', ms: 650 },
    { label: '2×', ms: 320 },
  ];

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
  const ym = d => (+d.slice(0, 4)) * 12 + (+d.slice(5, 7)) - 1;
  const ymLabel = m => MONTHS[((m % 12) + 12) % 12] + ' ' + Math.floor(m / 12);
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  const shortName = s => { const p = s.split(' '); return p.length > 1 ? p[0] + ' ' + p[p.length - 1][0] + '.' : s; };

  // Global state
  let D = null;
  let cm = [];
  let monthCount = [];
  let cur = 0;
  let sel = null;
  let playing = null;
  let speedIdx = 1;
  let dataMode = 'win';
  let sizeMode = 'links';
  let showLabels = true;
  let showReviews = true;
  let showCoauthors = false;
  let pinned = null;
  let activeView = 'map';
  let decisionsOpen = false;
  let decisionQuery = '';
  let highlightDecisionId = null;
  let searchFilterKind = 'all';

  let nodes = [], links = [], ghosts = [], view = null;
  const nodeById = new Map();
  const canvas = $('graph');
  const ctx = canvas.getContext('2d');
  let W = 0, H = 0, T = { x: 0, y: 0, k: 1 }, userZoomed = false, C = {}, gridState = '';

  function initTheme() {
    const saved = localStorage.getItem('gitlore-theme');
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    }
    $('themeToggle').onclick = () => {
      const curT = document.documentElement.getAttribute('data-theme');
      const isDark = curT === 'dark' || (!curT && matchMedia('(prefers-color-scheme: dark)').matches);
      const next = isDark ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('gitlore-theme', next);
    };
  }

  function tokens() {
    const s = getComputedStyle(document.documentElement);
    for (const k of ['bg', 'surface', 'surface-alt', 'ink', 'muted', 'line', 'person', 'new', 'review', 'coauthor', 'ai-border']) {
      C[k] = s.getPropertyValue('--' + k).trim();
    }
  }

  // Forge-aware validated links
  function commitUrl(sha) {
    const base = safeUrl(D?.meta?.web_url);
    if (!base) return null;
    const forge = D?.meta?.forge || 'github';
    if (forge === 'gitlab') return `${base}/-/commit/${encodeURIComponent(sha)}`;
    return `${base}/commit/${encodeURIComponent(sha)}`;
  }

  function fileUrl(path) {
    const base = safeUrl(D?.meta?.web_url);
    if (!base) return null;
    const forge = D?.meta?.forge || 'github';
    const branch = encodeURIComponent(D?.meta?.default_branch || 'HEAD');
    const encPath = path.split('/').map(encodeURIComponent).join('/');
    if (forge === 'gitlab') return `${base}/-/commits/${branch}/${encPath}`;
    if (forge === 'codeberg') return `${base}/commits/branch/${branch}/${encPath}`;
    return `${base}/commits/${branch}/${encPath}`;
  }

  // Force simulation (matches prototype physics)
  const sim = d3.forceSimulation()
    .force('charge', d3.forceManyBody().strength(d => d.hub ? -520 : d.gone ? -70 : -260).distanceMax(420))
    .force('link', d3.forceLink().id(d => d.id).distance(l => l.pp ? 78 : l.faint ? 120 : 92).strength(l => l.pp ? Math.min(.16, .03 + .012 * (l.w || 1)) : .1 + .22 * (l.share || 0)))
    .force('collide', d3.forceCollide().radius(d => d.r + (d.hub ? 18 : d.gone ? 3 : 12)))
    .force('x', d3.forceX().strength(.055))
    .force('y', d3.forceY().strength(.07))
    .alphaDecay(.03)
    .on('tick', draw);

  function compute(i) {
    const m = D.first + i, w0 = m - D.window + 1;
    const per = new Map(), area = new Map(), hist = new Map(), areaAll = new Map();
    let n = 0, total = 0;
    const bump = (people, areas, c) => {
      let p = people.get(c[1]);
      if (!p) people.set(c[1], p = { id: c[1], c: 0, areas: new Map(), commits: [] });
      p.c++; p.commits.push(c);
      for (const a of c[2]) {
        p.areas.set(a, (p.areas.get(a) || 0) + 1);
        let A = areas.get(a);
        if (!A) areas.set(a, A = { id: a, c: 0, people: new Map(), commits: [] });
        A.c++; A.commits.push(c); A.people.set(c[1], (A.people.get(c[1]) || 0) + 1);
      }
    };
    for (let j = 0; j < D.commits.length; j++) {
      if (cm[j] > m) break;
      total++; bump(hist, areaAll, D.commits[j]);
      if (cm[j] >= w0) { n++; bump(per, area, D.commits[j]); }
    }
    const other = D.areas.indexOf('Other');
    const deg = new Map(D.frames[i].d), cdeg = new Map(D.frames[i].cd);
    const tops = p => [...p.areas].filter(a => a[0] !== other).sort((a, b) => b[1] - a[1]);
    for (const g of hist.values()) { g.cum = g.c; g.cdeg = cdeg.get(g.id) || 0; g.order = tops(g); }
    for (const p of per.values()) {
      const g = hist.get(p.id);
      p.cum = g.cum; p.cdeg = g.cdeg; p.deg = deg.get(p.id) || 0;
      p.isNew = ym(D.people[p.id].f) >= w0;
      p.top = tops(p).slice(0, 2);
    }

    const reviewEdges = (D.reviews && D.reviews.frames && D.reviews.frames[i]) ? D.reviews.frames[i] : [];

    // Co-authored pairs in current 6-month window
    const coMap = new Map();
    if (D.coauthors) {
      for (const [mi, a, b, cnt] of D.coauthors) {
        if (mi >= w0 && mi <= m) {
          const k = a + ':' + b;
          coMap.set(k, (coMap.get(k) || 0) + cnt);
        }
      }
    }
    const coEdges = [...coMap.entries()].map(([k, cnt]) => {
      const [a, b] = k.split(':').map(Number);
      return [a, b, cnt];
    });

    return { m, w0, n, total, per, area, hist, areaAll, edges: D.frames[i].e, reviewEdges, coEdges };
  }

  function filteredDecisions() {
    if (!D || D.meta.type !== 'ai' || !Array.isArray(D.threads)) return [];
    const all = dataMode === 'all';
    const lo = all ? D.first : view.w0;
    const hi = view.m;
    const dq = decisionQuery.trim().toLowerCase();
    return D.threads.filter(th => {
      if (!th.decision || !th.decision.has_decision) return false;
      if (th.month < lo || th.month > hi) return false;
      if (sel) {
        const ref = +sel.slice(1);
        if (sel[0] === 'p') {
          const inPart = Array.isArray(th.participant_pids) && th.participant_pids.includes(ref);
          const inDec = (th.decision.decided_by || []).some(x => x.pid === ref);
          const inDis = (th.decision.disagreed_by || []).some(x => x.pid === ref);
          if (!inPart && !inDec && !inDis) return false;
        } else if (sel[0] === 'a') {
          if (!Array.isArray(th.areas) || !th.areas.includes(ref)) return false;
        }
      }
      if (dq) {
        const hay = [
          th.decision.summary,
          th.title,
          '#' + th.number,
          th.kind + ' #' + th.number,
          ...(th.decision.decided_by || []).map(x => `${x.name || ''} ${x.login || ''}`),
          ...(th.decision.disagreed_by || []).map(x => `${x.name || ''} ${x.login || ''}`),
          ...(th.participant_logins || []),
        ].join(' ').toLowerCase();
        if (!hay.includes(dq)) return false;
      }
      return true;
    });
  }

  function renderDecisions() {
    if (!D || D.meta.type !== 'ai') return;
    const allWindowDecs = (D.threads || []).filter(th => {
      if (!th.decision || !th.decision.has_decision) return false;
      const lo = dataMode === 'all' ? D.first : view.w0;
      return th.month >= lo && th.month <= view.m;
    });
    $('sDecisions').textContent = allWindowDecs.length;
    $('decisionsToggle').textContent = `Decisions (${allWindowDecs.length})`;

    const items = filteredDecisions();
    const filterEl = $('decisionsFilter');
    if (sel) {
      const ref = +sel.slice(1);
      const label = sel[0] === 'p' ? D.people[ref].n : D.areas[ref];
      filterEl.innerHTML = `<span>Filtered to <strong>${esc(label)}</strong> (${items.length})</span><button type="button" class="linkbtn" id="clearDecFilter">Show all</button>`;
      const clr = $('clearDecFilter');
      if (clr) clr.onclick = () => closeSheet();
    } else {
      const skipped = D.meta.ai?.threads_skipped || 0;
      const skipNote = skipped ? ` · ${skipped} skipped` : '';
      filterEl.innerHTML = `<span>${plural(items.length, 'decision', 'decisions')} in scope${skipNote}</span>`;
    }

    const listEl = $('decisionsList');
    if (!items.length) {
      listEl.innerHTML = '<div class="sub" style="padding:12px 0;">No AI-extracted decisions in this window' + (sel ? ' for this selection.' : '.') + '</div>';
      return;
    }

    listEl.innerHTML = items.map(th => {
      const dec = th.decision;
      const thUrl = safeUrl(th.url);
      const thLink = thUrl
        ? `<a href="${esc(thUrl)}" target="_blank" rel="noopener noreferrer">${esc(th.kind.toUpperCase())} #${esc(th.number)}</a>`
        : `${esc(th.kind.toUpperCase())} #${esc(th.number)}`;

      const fmtPeople = arr => arr.map(x => {
        if (x.pid != null && nodeById.has('p' + x.pid)) {
          return `<button type="button" class="linkbtn" data-go="p${x.pid}">${esc(x.name)}</button>`;
        }
        return esc(x.name || x.login);
      }).join(', ');

      let pplHtml = '';
      if (dec.decided_by && dec.decided_by.length) {
        pplHtml += `<div>Decided / approved: ${fmtPeople(dec.decided_by)}</div>`;
      }
      if (dec.disagreed_by && dec.disagreed_by.length) {
        pplHtml += `<div>Disagreed: ${fmtPeople(dec.disagreed_by)}</div>`;
      }

      const sourcesHtml = (dec.sources || []).map((s, idx) => {
        const u = safeUrl(s.url);
        if (!u) return '';
        return `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">Source ${idx + 1} (@${esc(s.author)}) ↗</a>`;
      }).filter(Boolean).join('');

      const closedDay = (th.closed_at || '').slice(0, 10);
      const isFlash = highlightDecisionId && highlightDecisionId === th.id;
      return `<article class="decision-card${isFlash ? ' flash' : ''}" data-thread-id="${esc(th.id)}">
        <div class="decision-card-meta">
          <span><span class="ai-badge">AI</span> ${thLink}</span>
          <span>${esc(closedDay)}</span>
        </div>
        <p class="decision-summary">${esc(dec.summary)}</p>
        ${pplHtml ? `<div class="decision-people">${pplHtml}</div>` : ''}
        <div class="decision-sources">${sourcesHtml}</div>
      </article>`;
    }).join('');

    if (highlightDecisionId) {
      const target = listEl.querySelector(`[data-thread-id="${CSS.escape(highlightDecisionId)}"]`);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function setMonth(i, fromUser) {
    cur = Math.max(0, Math.min(D.frames.length - 1, i));
    $('month').value = cur;
    view = compute(cur);
    const v = view, all = dataMode === 'all';
    $('period').textContent = ymLabel(all ? D.first : v.w0) + ' – ' + ymLabel(v.m);
    $('sActive').textContent = all ? v.hist.size : v.per.size;
    $('lActive').textContent = all ? 'contributors' : 'active';
    $('sNew').textContent = [...v.per.values()].filter(p => p.isNew).length;
    $('sCommits').textContent = all ? v.total : v.n;
    $('lCommits').textContent = all ? 'commits to date' : 'commits';
    if (D.meta.type === 'ai') {
      $('sReviews').textContent = v.reviewEdges.length;
    }
    const rel = D.releases.filter(r => ym(r[0]) === v.m).map(r => r[1]);
    $('release').textContent = rel.length ? 'release ' + rel.join(', ') : '';
    $('lgGone').hidden = !all;

    const radius = p => sizeMode === 'links'
      ? 4 + Math.sqrt(all ? p.cdeg : p.deg) * (all ? 2.3 : 3.4)
      : 4 + Math.sqrt(all ? p.cum : p.c) * (all ? .9 : 1.5);
    const gone = all ? [...v.hist.values()].filter(g => !v.per.has(g.id)) : [];

    // Sync simulation nodes with the view, preserving positions of nodes that stay
    const want = new Map(), hubs = new Set();
    for (const p of v.per.values()) for (const [a] of p.top) hubs.add(a);
    for (const g of gone) if (g.order[0]) hubs.add(g.order[0][0]);
    for (const a of hubs) {
      const areaObj = all ? v.areaAll.get(a) : v.area.get(a);
      const cnt = areaObj ? areaObj.c : 1;
      want.set('a' + a, { hub: true, ref: a, label: D.areas[a], r: all ? 7 + Math.sqrt(cnt) * .55 : 7 + Math.sqrt(cnt) * 1.1 });
    }
    const labelCut = [...v.per.values()].map(radius).sort((a, b) => b - a)[7] || 0;
    for (const p of v.per.values()) {
      const r = radius(p);
      want.set('p' + p.id, { hub: false, gone: false, ref: p.id, label: D.people[p.id].n, r, isNew: p.isNew, big: r >= labelCut && r > 5.6, top: p.top });
    }
    for (const g of gone) {
      want.set('p' + g.id, { hub: false, gone: true, ref: g.id, label: D.people[g.id].n, r: radius(g), isNew: false, big: false, top: g.order.slice(0, 1) });
    }
    for (const [id, n] of nodeById) if (!want.has(id)) { nodeById.delete(id); n.o = Math.min(n.o, 1); ghosts.push(n); }
    for (const [id, w] of want) {
      let n = nodeById.get(id);
      if (!n) { n = { id, o: 0, x: NaN, y: NaN }; nodeById.set(id, n); }
      Object.assign(n, w);
    }
    for (const n of nodeById.values()) if (isNaN(n.x)) {
      const anchor = !n.hub && n.top[0] && nodeById.get('a' + n.top[0][0]);
      const ok = anchor && !isNaN(anchor.x);
      n.x = (ok ? anchor.x : 0) + (Math.random() - .5) * 90;
      n.y = (ok ? anchor.y : 0) + (Math.random() - .5) * 90;
    }

    nodes = [...nodeById.values()];
    links = [];
    for (const p of v.per.values()) for (const [a, c] of p.top) links.push({ source: 'p' + p.id, target: 'a' + a, pp: false, kind: 'area', share: c / p.c });
    for (const g of gone) if (g.order[0]) links.push({ source: 'p' + g.id, target: 'a' + g.order[0][0], pp: false, kind: 'area', share: .1, faint: true });
    for (const e of v.edges) if (nodeById.has('p' + e[0]) && nodeById.has('p' + e[1])) links.push({ source: 'p' + e[0], target: 'p' + e[1], pp: true, kind: 'file', w: e[2] });

    if (D.meta.type === 'ai' && showReviews) {
      for (const re of v.reviewEdges) {
        if (nodeById.has('p' + re[0]) && nodeById.has('p' + re[1])) {
          links.push({ source: 'p' + re[0], target: 'p' + re[1], pp: true, kind: 'review', w: re[2] });
        }
      }
    }
    if (showCoauthors && v.coEdges.length) {
      for (const ce of v.coEdges) {
        if (nodeById.has('p' + ce[0]) && nodeById.has('p' + ce[1])) {
          links.push({ source: 'p' + ce[0], target: 'p' + ce[1], pp: true, kind: 'coauthor', w: ce[2] });
        }
      }
    }

    sim.nodes(nodes);
    sim.force('link').links(links);
    sim.force('x').strength(H > W ? .1 : .05);
    sim.force('y').strength(H > W ? .035 : .07);
    sim.alpha(fromUser ? .45 : .8).restart();

    if (sel && !nodeById.has(sel) && activeView === 'map') closeSheet();
    else if (sel) openSheet(sel);

    drawBars();
    updatePinned();
    renderDecisions();
    renderActiveDashboard();
  }

  function fit() {
    if (!nodes.length) return { x: W / 2, y: H / 2, k: 1 };
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (const n of nodes) {
      x0 = Math.min(x0, n.x - n.r); x1 = Math.max(x1, n.x + n.r);
      y0 = Math.min(y0, n.y - n.r); y1 = Math.max(y1, n.y + n.r);
    }
    const padX = 56, padT = 44, padB = 26;
    const k = Math.min(2.2, (W - padX * 2) / Math.max(60, x1 - x0), (H - padT - padB) / Math.max(60, y1 - y0));
    return { k, x: W / 2 - k * (x0 + x1) / 2, y: (padT + H - padB) / 2 - k * (y0 + y1) / 2 };
  }

  function centre() {
    const sh = $('sheet'), covered = !sh.hidden && W < 760 ? sh.offsetHeight + 8 : 0;
    return { x: W / 2, y: (44 + H - 26 - covered) / 2, hw: W / 2 - 56, hh: (H - 26 - covered - 44) / 2 };
  }

  function fitAround(pn, c) {
    let k = 2.2;
    for (const n of nodes) if (n !== pn) {
      k = Math.min(k, c.hw / Math.max(1, Math.abs(n.x - pn.x) + n.r), Math.max(40, c.hh) / Math.max(1, Math.abs(n.y - pn.y) + n.r));
    }
    return Math.max(.3, k);
  }

  function draw() {
    if (!W || activeView !== 'map') return;
    const pn = pinned && nodeById.get(pinned);
    let camMoving = false;
    if (pn) {
      const c = centre();
      let k = T.k;
      if (!userZoomed) k += (Math.max(fitAround(pn, c), fit().k * .8) - k) * .18;
      const tx = c.x - k * pn.x, ty = c.y - k * pn.y;
      camMoving = Math.abs(tx - T.x) + Math.abs(ty - T.y) > .5;
      T = { k, x: T.x + (tx - T.x) * .3, y: T.y + (ty - T.y) * .3 };
      canvas.__zoom = new d3.ZoomTransform(T.k, T.x, T.y);
    } else if (!userZoomed) {
      const f = fit(), s = .18;
      T = { x: T.x + (f.x - T.x) * s, y: T.y + (f.y - T.y) * s, k: T.k + (f.k - T.k) * s };
      canvas.__zoom = new d3.ZoomTransform(T.k, T.x, T.y);
    }

    const g = 22 * T.k;
    const gs = `${g.toFixed(2)}px ${g.toFixed(2)}px|${(T.x % g).toFixed(1)}px ${(T.y % g).toFixed(1)}px`;
    if (gs !== gridState) {
      gridState = gs;
      const st = $('stage').style;
      [st.backgroundSize, st.backgroundPosition] = gs.split('|');
    }

    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.translate(T.x, T.y);
    ctx.scale(T.k, T.k);

    const near = new Set();
    if (sel) {
      near.add(sel);
      for (const l of links) {
        if (l.source.id === sel) near.add(l.target.id);
        if (l.target.id === sel) near.add(l.source.id);
      }
    }
    const dim = n => sel && !near.has(n.id);

    for (const l of links) {
      const on = !sel || l.source.id === sel || l.target.id === sel;
      ctx.save();
      if (l.kind === 'review') {
        ctx.globalAlpha = Math.min(l.source.o, l.target.o) * (on ? .72 : .08);
        ctx.strokeStyle = C.review || '#1d5fd6';
        ctx.setLineDash([5 / T.k, 3 / T.k]);
        ctx.lineWidth = Math.min(2.8, .9 + Math.log2(1 + l.w) * .45) / Math.sqrt(T.k);
      } else if (l.kind === 'coauthor') {
        ctx.globalAlpha = Math.min(l.source.o, l.target.o) * (on ? .78 : .08);
        ctx.strokeStyle = C.coauthor || '#9a3412';
        ctx.setLineDash([2 / T.k, 2.5 / T.k]);
        ctx.lineWidth = Math.min(2.6, 1 + Math.log2(1 + l.w) * .4) / Math.sqrt(T.k);
      } else {
        ctx.globalAlpha = Math.min(l.source.o, l.target.o) * (on ? (l.faint ? .3 : l.pp ? .42 : .7) : .08);
        ctx.strokeStyle = l.pp ? C.person : C.line;
        ctx.lineWidth = (l.pp ? Math.min(3, .6 + Math.log2(1 + l.w) * .4) : 1) / Math.sqrt(T.k);
      }
      ctx.beginPath();
      ctx.moveTo(l.source.x, l.source.y);
      ctx.lineTo(l.target.x, l.target.y);
      ctx.stroke();
      ctx.restore();
    }

    const fs = 10.5 / T.k;
    ctx.font = `400 ${fs}px ${getComputedStyle(document.body).fontFamily}`;
    ctx.textBaseline = 'middle';

    for (const n of ghosts.concat(nodes)) {
      n.o += ((nodeById.get(n.id) === n ? 1 : 0) - n.o) * .14;
      ctx.globalAlpha = Math.max(0, n.o) * (dim(n) ? .22 : n.gone && n.id !== sel ? .38 : 1);
      if (n.hub) {
        const s = n.r;
        ctx.beginPath(); ctx.rect(n.x - s, n.y - s, s * 2, s * 2);
        ctx.fillStyle = C.surface; ctx.fill();
        ctx.lineWidth = (n.id === sel ? 2 : 1) / Math.sqrt(T.k);
        ctx.strokeStyle = n.id === sel ? C.ink : C.muted;
        ctx.stroke();
        if (n.id === pinned) {
          const q = s + 6 / T.k; ctx.lineWidth = 1 / T.k; ctx.strokeStyle = C.ink;
          ctx.strokeRect(n.x - q, n.y - q, q * 2, q * 2);
        }
      } else {
        ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        ctx.fillStyle = n.gone ? C.muted : n.isNew ? C.new : C.person; ctx.fill();
        ctx.lineWidth = 2 / T.k; ctx.strokeStyle = C.bg; ctx.stroke();
        if (n.isNew) {
          ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 3 / T.k, 0, Math.PI * 2);
          ctx.lineWidth = 1.5 / T.k; ctx.strokeStyle = C.new; ctx.stroke();
        }
        if (n.id === pinned) {
          const s = n.r + 11 / T.k; ctx.lineWidth = 1 / T.k; ctx.strokeStyle = C.ink;
          ctx.strokeRect(n.x - s, n.y - s, s * 2, s * 2);
        }
        if (n.id === sel) {
          const s = n.r + 7 / T.k, c = 6 / T.k;
          ctx.beginPath();
          for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
            ctx.moveTo(n.x + sx * s, n.y + sy * (s - c));
            ctx.lineTo(n.x + sx * s, n.y + sy * s);
            ctx.lineTo(n.x + sx * (s - c), n.y + sy * s);
          }
          ctx.lineWidth = 1.5 / T.k; ctx.strokeStyle = C.ink; ctx.stroke();
        }
      }
    }
    ghosts = ghosts.filter(g => g.o > .03);

    for (const n of nodes) {
      const show = n.id === pinned || (showLabels ? n.hub || n.big || near.has(n.id) || T.k > 1.7 : near.has(n.id));
      if (!show || (dim(n) && n.id !== pinned)) continue;
      ctx.globalAlpha = n.o;
      const text = n.hub ? n.label.toUpperCase() : shortName(n.label);
      const tw = ctx.measureText(text).width;
      let tx, ty;
      if (n.hub) { tx = n.x - tw / 2; ty = n.y + n.r + fs * .9; }
      else { tx = n.x + n.r + 4 / T.k; ty = n.y; }
      ctx.lineWidth = 3 / T.k; ctx.strokeStyle = C.bg; ctx.lineJoin = 'round'; ctx.strokeText(text, tx, ty);
      ctx.fillStyle = n.hub ? C.muted : C.ink; ctx.fillText(text, tx, ty);
    }
    ctx.globalAlpha = 1;
    if (ghosts.length || camMoving || nodes.some(n => n.o < .97)) {
      if (sim.alpha() < sim.alphaMin()) requestAnimationFrame(draw);
    }
  }

  function drawBars() {
    const cv = $('bars'), dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !monthCount.length) return;
    cv.width = w * dpr; cv.height = h * dpr;
    const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = monthCount.length, step = w / n, max = Math.max(1, ...monthCount), top = 7;
    for (let i = 0; i < n; i++) {
      const inScope = i <= cur && (dataMode === 'all' || i > cur - D.window);
      const bh = Math.max(1, monthCount[i] / max * (h - top));
      c.globalAlpha = inScope ? 1 : .3;
      c.fillStyle = inScope ? C.person : C.muted;
      c.fillRect(i * step + .5, h - bh, Math.max(1, step - 1.5), bh);
    }
    c.globalAlpha = .85; c.fillStyle = C.muted;
    for (const r of D.releases) {
      const i = ym(r[0]) - D.first;
      if (i >= 0 && i < n) c.fillRect(i * step + step / 2 - .75, 0, 1.5, 4);
    }
  }

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    if (D) { drawBars(); draw(); renderActiveDashboard(); }
  }

  // ---- Detail Sheet ----
  const commitList = cs => {
    if (!cs || !cs.length) return '<div class="sub">No commits in this scope.</div>';
    return '<ul>' + cs.slice(-5).reverse().map(c => {
      const u = commitUrl(c[3]);
      const shaHtml = u
        ? `<a class="sha" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(c[3])}</a>`
        : `<code class="sha">${esc(c[3])}</code>`;
      return `<li>${shaHtml} ${esc(c[4])} <small>${esc(c[0])}</small></li>`;
    }).join('') + '</ul>';
  };

  const chip = (go, label, n) => nodeById.has(go)
    ? `<button class="chip" data-go="${go}">${esc(label)}<b>${n}</b></button>`
    : `<span class="chip">${esc(label)}<b>${n}</b></span>`;
  const byCount = m => [...m].sort((a, b) => b[1] - a[1]);
  const pinButton = id => `<button class="chip pinbtn" data-pin="${id}" aria-pressed="${pinned === id}">${pinned === id ? 'Unpin' : 'Pin to centre'}</button>`;

  function openSheet(id, extraHtml = '') {
    sel = id;
    const v = view, all = dataMode === 'all';
    let h = '';
    if (id[0] === 'p') {
      const pid = +id.slice(1), P = D.people[pid], p = v.per.get(pid), g = v.hist.get(pid);
      const last = g ? g.commits[g.commits.length - 1][0] : P.l;
      // Product rule: profile links ONLY in Full AI snapshots where account is known
      let profileHtml = '';
      if (D.meta.type === 'ai' && Array.isArray(D.accounts) && D.accounts[pid]) {
        const acc = D.accounts[pid];
        const purl = safeUrl(acc.profile_url);
        if (purl) {
          profileHtml = ` · <a href="${esc(purl)}" target="_blank" rel="noopener noreferrer">@${esc(acc.login)} ↗</a>`;
        }
      }
      h += pinButton(id);
      h += `<h2>${esc(P.n)}</h2>`;
      h += `<div class="sub">First commit ${esc(P.f)}${p ? '' : ' · last ' + esc(last)}${g ? ` · ${plural(g.cum, 'commit', 'commits')} to date · shared files with ${plural(g.cdeg, 'person', 'people')} to date` : ''}${p ? '' : ' · no commits in this window'}${p && p.isNew ? ' · new in this window' : ''}${profileHtml}</div>`;

      if (extraHtml) h += extraHtml;

      const areaSource = all ? (g?.areas || new Map()) : (p?.areas || new Map());
      const areaHeading = all
        ? 'Areas, all time'
        : `Areas in these ${D.window} months · ${plural(p ? p.c : 0, 'commit', 'commits')}`;
      h += `<h3>${areaHeading}</h3>`;
      const topAreas = byCount(areaSource).slice(0, 6);
      h += topAreas.length
        ? '<div class="chips">' + topAreas.map(([a, c]) => chip('a' + a, D.areas[a], c)).join('') + '</div>'
        : '<div class="sub">No area commits in this window.</div>';

      if (p) {
        const es = v.edges.filter(e => e[0] === pid || e[1] === pid).sort((a, b) => b[2] - a[2]);
        h += `<h3>Shared files in these ${D.window} months</h3>`;
        if (es.length) {
          h += '<ul>' + es.map(e => {
            const o = e[0] === pid ? e[1] : e[0], f = D.files[e[4][0]];
            const fu = fileUrl(f);
            const fHtml = fu
              ? `<a href="${esc(fu)}" target="_blank" rel="noopener noreferrer"><code>${esc(f.split('/').slice(-2).join('/'))}</code></a>`
              : `<code>${esc(f.split('/').slice(-2).join('/'))}</code>`;
            return `<li><button class="linkbtn" data-go="p${o}">${esc(D.people[o].n)}</button> <small>${plural(e[3], 'shared file', 'shared files')}, e.g. ${fHtml}</small></li>`;
          }).join('') + '</ul>';
        } else {
          h += '<div class="sub">No file overlap with others in this window.</div>';
        }
      }

      // Reviews (Full AI only — platform fact)
      if (D.meta.type === 'ai' && v.reviewEdges.length) {
        const relRev = v.reviewEdges.filter(r => r[0] === pid || r[1] === pid);
        if (relRev.length) {
          h += `<h3>PR reviews in these ${D.window} months</h3><ul>`;
          for (const r of relRev.slice(0, 8)) {
            const isReviewer = r[0] === pid;
            const other = isReviewer ? r[1] : r[0];
            const verb = isReviewer ? 'reviewed PRs by' : 'PRs reviewed by';
            const linksHtml = (r[3] || []).map((u, idx) => {
              const su = safeUrl(u);
              return su ? `<a href="${esc(su)}" target="_blank" rel="noopener noreferrer">PR ${idx + 1}</a>` : '';
            }).filter(Boolean).join(', ');
            h += `<li>${verb} <button class="linkbtn" data-go="p${other}">${esc(D.people[other].n)}</button> <small>(${plural(r[2], 'PR', 'PRs')}${linksHtml ? ': ' + linksHtml : ''})</small></li>`;
          }
          h += '</ul>';
        }
      }

      // Co-authored commits
      if (v.coEdges.length) {
        const relCo = v.coEdges.filter(e => e[0] === pid || e[1] === pid);
        if (relCo.length) {
          h += `<h3>Co-authored commits in these ${D.window} months</h3><div class="chips">` +
            relCo.map(e => {
              const other = e[0] === pid ? e[1] : e[0];
              return chip('p' + other, D.people[other].n, e[2]);
            }).join('') + '</div>';
        }
      }

      const commitsSrc = all ? g?.commits : p?.commits;
      h += `<h3>${all ? 'Latest commits' : 'Latest commits in the window'}</h3>` + commitList(commitsSrc);
    } else {
      const aid = +id.slice(1), A = (all ? v.areaAll : v.area).get(aid);
      h += pinButton(id);
      h += `<h2>${esc(D.areas[aid])}</h2>`;
      h += `<div class="sub">Code area · ${plural(A ? A.c : 0, 'commit', 'commits')} ${all ? 'to date' : `in these ${D.window} months`}</div>`;
      if (extraHtml) h += extraHtml;
      if (A) {
        h += `<h3>${all ? 'Who has worked here' : 'Who worked here'}</h3><div class="chips">` +
          byCount(A.people).slice(0, 14).map(([p, c]) => chip('p' + p, D.people[p].n, c)).join('') + '</div>';
        h += `<h3>${all ? 'Latest commits' : 'Latest commits in the window'}</h3>` + commitList(A.commits);
      } else {
        h += '<div class="sub">No commits in this area during this window.</div>';
      }
    }

    $('sheetBody').innerHTML = h;
    $('sheet').hidden = false;
    renderDecisions();
    draw();
    renderActiveDashboard();
  }

  function setPin(id) {
    pinned = id || null;
    updatePinned();
    if (sel) openSheet(sel);
    else draw();
  }

  function updatePinned() {
    const b = $('pinned');
    b.hidden = !pinned;
    if (!pinned || !D) return;
    const ref = +pinned.slice(1), name = pinned[0] === 'p' ? D.people[ref].n : D.areas[ref];
    b.textContent = '× Pinned · ' + name + (nodeById.has(pinned) ? '' : ' · not in this window');
    b.setAttribute('aria-label', 'Unpin ' + name);
  }

  function closeSheet() {
    sel = null;
    $('sheet').hidden = true;
    renderDecisions();
    draw();
    renderActiveDashboard();
  }

  // ---- View Switching (Map / Storyline / Evolution / Matrix) ----
  function setView(name) {
    activeView = name;
    for (const b of document.querySelectorAll('[data-view]')) {
      b.setAttribute('aria-selected', String(b.dataset.view === name));
    }
    for (const p of document.querySelectorAll('.view-pane')) {
      p.hidden = p.id !== 'pane-' + name;
    }
    for (const el of document.querySelectorAll('.map-only')) {
      el.style.display = name === 'map' ? '' : 'none';
    }
    $('stage').classList.toggle('plain-bg', name !== 'map');
    if (name === 'map') {
      resize();
    } else {
      renderActiveDashboard();
    }
  }

  function renderActiveDashboard() {
    if (!D || !view) return;
    const api = getSharedAPI();
    if (activeView === 'storyline' && window.GitloreStoryline) {
      window.GitloreStoryline.render($('pane-storyline'), api);
    } else if (activeView === 'evolution' && window.GitloreEvolution) {
      window.GitloreEvolution.render($('pane-evolution'), api);
    } else if (activeView === 'matrix' && window.GitloreMatrix) {
      window.GitloreMatrix.render($('pane-matrix'), api);
    }
  }

  function getSharedAPI() {
    return {
      D,
      cm,
      monthCount,
      cur,
      view,
      sel,
      pinned,
      dataMode,
      colors: C,
      esc,
      ym,
      ymLabel,
      plural,
      shortName,
      openSheet,
      setMonth,
      setPin,
      tooltip: $('tooltip'),
    };
  }

  // ---- Thread Detail Card (Full AI search result) ----
  function openThreadSheet(th) {
    sel = null;
    const thUrl = safeUrl(th.url);
    const kindLabel = th.kind === 'pr' ? 'Pull Request' : 'Issue';
    let h = `<div class="sub">${kindLabel} #${esc(th.number)} · closed ${esc((th.closed_at || '').slice(0, 10))}</div>`;
    h += `<h2>${thUrl ? `<a href="${esc(thUrl)}" target="_blank" rel="noopener noreferrer">${esc(th.title || '#' + th.number)} ↗</a>` : esc(th.title || '#' + th.number)}</h2>`;

    if (th.decision && th.decision.has_decision) {
      const dec = th.decision;
      h += `<h3><span class="ai-badge">AI</span> Extracted Decision</h3>`;
      h += `<div class="sub">AI-inferred · may contain errors · verify via source links.</div>`;
      h += `<p style="margin:6px 0 8px;font-size:12.5px;">${esc(dec.summary)}</p>`;
      const fmtPpl = arr => arr.map(x =>
        x.pid != null
          ? `<button type="button" class="linkbtn" data-go="p${x.pid}">${esc(x.name)}</button>`
          : esc(x.name || x.login)
      ).join(', ');
      if (dec.decided_by?.length) h += `<div class="sub">Decided / approved: ${fmtPpl(dec.decided_by)}</div>`;
      if (dec.disagreed_by?.length) h += `<div class="sub">Disagreed: ${fmtPpl(dec.disagreed_by)}</div>`;
      const srcs = (dec.sources || []).map((s, idx) => {
        const u = safeUrl(s.url);
        return u ? `<a class="chip" href="${esc(u)}" target="_blank" rel="noopener noreferrer">Source ${idx + 1} (@${esc(s.author)}) ↗</a>` : '';
      }).filter(Boolean).join('');
      if (srcs) h += `<div class="chips" style="margin-bottom:8px;">${srcs}</div>`;
    } else {
      h += `<div class="sub" style="margin-top:8px;">No formal decision extracted from this thread.</div>`;
    }

    if (Array.isArray(th.participant_pids) && th.participant_pids.length) {
      h += `<h3>Participants on map</h3><div class="chips">` +
        th.participant_pids.map(pid => chip('p' + pid, D.people[pid].n, D.people[pid].c)).join('') + `</div>`;
    }
    if (Array.isArray(th.areas) && th.areas.length) {
      h += `<h3>Related code areas</h3><div class="chips">` +
        th.areas.map(aid => chip('a' + aid, D.areas[aid], '')).join('') + `</div>`;
    }

    $('sheetBody').innerHTML = h;
    $('sheet').hidden = false;
    draw();
  }

  // ---- Search / Quick Jump (Git + Full AI record types) ----
  function setupSearch() {
    const input = $('quickSearch');
    const res = $('searchResults');
    let curMatches = [];
    let activeIdx = -1;

    function collectReviewIndex() {
      // Aggregate unique (reviewer, author) review pairs across all frames, noting latest active frame
      const map = new Map();
      const frames = D?.reviews?.frames || [];
      for (let fi = 0; fi < frames.length; fi++) {
        for (const r of frames[fi]) {
          const k = `${r[0]}:${r[1]}`;
          const prev = map.get(k);
          if (!prev || fi >= prev.lastFrame) {
            const urls = new Set(prev ? prev.urls : []);
            for (const u of (r[3] || [])) urls.add(u);
            map.set(k, {
              reviewer: r[0],
              author: r[1],
              count: Math.max(prev ? prev.count : 0, r[2]),
              lastFrame: fi,
              inWindow: fi === cur,
              urls: [...urls],
            });
          }
        }
      }
      // Mark pairs present in current frame
      if (frames[cur]) {
        for (const r of frames[cur]) {
          const item = map.get(`${r[0]}:${r[1]}`);
          if (item) { item.inWindow = true; item.winCount = r[2]; }
        }
      }
      return [...map.values()];
    }

    function computeMatches(q) {
      const isAi = D.meta.type === 'ai';
      const out = [];

      // 1. People (matches name and, in Full AI, GitHub @login)
      D.people.forEach((p, idx) => {
        const acc = isAi && Array.isArray(D.accounts) ? D.accounts[idx] : null;
        const login = acc?.login || '';
        const hay = `${p.n} @${login} ${login}`.toLowerCase();
        if (hay.includes(q)) {
          out.push({
            kind: 'person',
            badge: 'Person',
            badgeClass: '',
            title: p.n + (login ? ` (@${login})` : ''),
            sub: `${plural(p.c, 'commit', 'commits')}${nodeById.has('p' + idx) ? '' : ' · outside window'}`,
            action: () => {
              if (!nodeById.has('p' + idx) && dataMode !== 'all') setModes('all', null);
              openSheet('p' + idx);
            },
          });
        }
      });

      // 2. Code Areas
      D.areas.forEach((a, idx) => {
        if (a.toLowerCase().includes(q)) {
          out.push({
            kind: 'area',
            badge: 'Area',
            badgeClass: '',
            title: a,
            sub: nodeById.has('a' + idx) ? 'Code area' : 'Code area · outside window',
            action: () => {
              if (!nodeById.has('a' + idx) && dataMode !== 'all') setModes('all', null);
              openSheet('a' + idx);
            },
          });
        }
      });

      if (isAi) {
        // 3. AI Decisions (summary, title, #number, decided_by, disagreed_by)
        const threads = D.threads || [];
        for (const th of threads) {
          const dec = th.decision;
          if (dec && dec.has_decision) {
            const pplStr = [...(dec.decided_by || []), ...(dec.disagreed_by || [])]
              .map(x => `${x.name || ''} @${x.login || ''}`).join(' ');
            const hay = `decision ${dec.summary} ${th.title} #${th.number} ${th.kind} ${pplStr}`.toLowerCase();
            if (hay.includes(q)) {
              const day = (th.closed_at || '').slice(0, 10);
              const by = (dec.decided_by || []).map(x => x.name || x.login).join(', ');
              out.push({
                kind: 'decision',
                badge: 'AI Decision',
                badgeClass: 'ai',
                title: `${th.kind.toUpperCase()} #${th.number} · ${th.title}`,
                sub: `${dec.summary}${by ? ' — ' + by : ''}${day ? ' (' + day + ')' : ''}`,
                action: () => {
                  const targetFi = Math.max(0, Math.min(D.frames.length - 1, th.month - D.first));
                  const lo = dataMode === 'all' ? D.first : view.w0;
                  if (th.month < lo || th.month > view.m) setMonth(targetFi, true);
                  if (sel) closeSheet();
                  decisionQuery = '';
                  if ($('decisionsSearch')) $('decisionsSearch').value = '';
                  highlightDecisionId = th.id;
                  decisionsOpen = true;
                  $('decisionsDrawer').hidden = false;
                  $('decisionsToggle').setAttribute('aria-pressed', 'true');
                  renderDecisions();
                },
              });
            }
          }

          // 4. Platform Threads (PRs & Issues — matches title, #number, author, participants)
          const thHay = `${th.kind} #${th.number} ${th.title} @${th.author_login || ''} ${(th.participant_logins || []).join(' ')}`.toLowerCase();
          if (thHay.includes(q)) {
            const day = (th.closed_at || '').slice(0, 10);
            const hasDec = Boolean(th.decision && th.decision.has_decision);
            out.push({
              kind: 'thread',
              badge: th.kind === 'pr' ? 'PR' : 'Issue',
              badgeClass: '',
              title: `#${th.number} ${th.title}`,
              sub: `by @${th.author_login || 'unknown'} · ${day}${hasDec ? ' · has AI decision' : ''}`,
              action: () => {
                const targetFi = Math.max(0, Math.min(D.frames.length - 1, th.month - D.first));
                const lo = dataMode === 'all' ? D.first : view.w0;
                if (th.month < lo || th.month > view.m) setMonth(targetFi, true);
                openThreadSheet(th);
              },
            });
          }
        }

        // 5. PR Reviews (platform fact: reviewer -> PR author)
        const reviews = collectReviewIndex();
        for (const rv of reviews) {
          const rName = D.people[rv.reviewer]?.n || '';
          const aName = D.people[rv.author]?.n || '';
          const rLogin = D.accounts?.[rv.reviewer]?.login || '';
          const aLogin = D.accounts?.[rv.author]?.login || '';
          const hay = `review reviewed ${rName} @${rLogin} ${aName} @${aLogin} ${rv.urls.join(' ')}`.toLowerCase();
          if (hay.includes(q)) {
            const cnt = rv.inWindow ? (rv.winCount || rv.count) : rv.count;
            out.push({
              kind: 'review',
              badge: 'Review',
              badgeClass: 'rev',
              title: `${rName} reviewed ${aName}`,
              sub: `${plural(cnt, 'PR', 'PRs')}${rv.inWindow ? ' in this window' : ' · ' + ymLabel(D.first + rv.lastFrame)}`,
              action: () => {
                if (!showReviews) {
                  showReviews = true;
                  $('revToggle').setAttribute('aria-pressed', 'true');
                  $('lgRev').hidden = false;
                }
                if (!rv.inWindow) setMonth(rv.lastFrame, true);
                const links = rv.urls.slice(0, 3).map((u, idx) => {
                  const su = safeUrl(u);
                  return su ? `<a href="${esc(su)}" target="_blank" rel="noopener noreferrer">PR ${idx + 1} ↗</a>` : '';
                }).filter(Boolean).join(' · ');
                const banner = `<div class="sub" style="border-left:2px solid var(--review);padding-left:8px;margin-bottom:8px;">Reviewed ${plural(cnt, 'PR', 'PRs')} by <button class="linkbtn" data-go="p${rv.author}">${esc(aName)}</button>${links ? ' · ' + links : ''}</div>`;
                openSheet('p' + rv.reviewer, banner);
              },
            });
          }
        }
      }

      return out;
    }

    function renderDropdown() {
      const q = input.value.trim().toLowerCase();
      if (!q || !D) { res.hidden = true; curMatches = []; activeIdx = -1; return; }
      const allMatches = computeMatches(q);
      const isAi = D.meta.type === 'ai';

      const counts = { all: allMatches.length, person: 0, area: 0, decision: 0, review: 0, thread: 0 };
      for (const m of allMatches) counts[m.kind] = (counts[m.kind] || 0) + 1;

      const filtered = searchFilterKind === 'all'
        ? allMatches
        : allMatches.filter(m => m.kind === searchFilterKind);
      curMatches = filtered.slice(0, 20);
      activeIdx = curMatches.length ? 0 : -1;

      let html = '';
      if (isAi) {
        const tabs = [
          ['all', `All (${counts.all})`],
          ['decision', `AI Decisions (${counts.decision})`],
          ['review', `Reviews (${counts.review})`],
          ['thread', `PRs/Issues (${counts.thread})`],
          ['person', `People (${counts.person})`],
          ['area', `Areas (${counts.area})`],
        ];
        html += '<div class="search-tabs">' + tabs.map(([k, lbl]) =>
          `<button type="button" class="search-tab" data-sk="${k}" aria-pressed="${searchFilterKind === k}">${lbl}</button>`
        ).join('') + '</div>';
      }

      if (!curMatches.length) {
        html += '<div class="search-item"><span class="search-item-sub">No matching records</span></div>';
      } else {
        html += curMatches.map((m, idx) =>
          `<button type="button" class="search-item${idx === activeIdx ? ' active' : ''}" data-sidx="${idx}">
            <div class="search-item-top">
              <span class="search-item-title">${esc(m.title)}</span>
              <span class="rec-badge ${m.badgeClass}">${esc(m.badge)}</span>
            </div>
            ${m.sub ? `<div class="search-item-sub">${esc(m.sub)}</div>` : ''}
          </button>`
        ).join('');
      }
      res.innerHTML = html;
      res.hidden = false;
    }

    function choose(idx) {
      const item = curMatches[idx];
      if (!item) return;
      res.hidden = true;
      input.value = '';
      item.action();
    }

    input.addEventListener('input', renderDropdown);
    input.addEventListener('focus', renderDropdown);
    input.addEventListener('keydown', e => {
      if (res.hidden || !curMatches.length) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % curMatches.length;
        for (const el of res.querySelectorAll('[data-sidx]')) el.classList.toggle('active', +el.dataset.sidx === activeIdx);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        activeIdx = (activeIdx - 1 + curMatches.length) % curMatches.length;
        for (const el of res.querySelectorAll('[data-sidx]')) el.classList.toggle('active', +el.dataset.sidx === activeIdx);
      } else if (e.key === 'Enter' && activeIdx >= 0) {
        e.preventDefault();
        choose(activeIdx);
      }
    });

    document.addEventListener('click', e => {
      if (!e.target.closest('.search-wrap')) res.hidden = true;
    });
    res.addEventListener('click', e => {
      const tab = e.target.closest('[data-sk]');
      if (tab) {
        e.stopPropagation();
        searchFilterKind = tab.dataset.sk;
        renderDropdown();
        return;
      }
      const btn = e.target.closest('[data-sidx]');
      if (btn) choose(+btn.dataset.sidx);
    });
  }

  // ---- Controls & Interactions ----
  $('pinned').onclick = () => setPin(null);
  $('close').onclick = closeSheet;
  $('sheetBody').addEventListener('click', e => {
    const p = e.target.closest('[data-pin]');
    if (p) return setPin(pinned === p.dataset.pin ? null : p.dataset.pin);
    const b = e.target.closest('[data-go]');
    if (b) { openSheet(b.dataset.go); $('sheet').scrollTop = 0; }
  });
  $('decisionsList').addEventListener('click', e => {
    const b = e.target.closest('[data-go]');
    if (b) { openSheet(b.dataset.go); $('sheet').scrollTop = 0; }
  });
  $('decisionsToggle').onclick = () => {
    decisionsOpen = !decisionsOpen;
    $('decisionsDrawer').hidden = !decisionsOpen;
    $('decisionsToggle').setAttribute('aria-pressed', String(decisionsOpen));
  };
  $('closeDecisions').onclick = () => {
    decisionsOpen = false;
    highlightDecisionId = null;
    $('decisionsDrawer').hidden = true;
    $('decisionsToggle').setAttribute('aria-pressed', 'false');
  };
  if ($('decisionsSearch')) {
    $('decisionsSearch').addEventListener('input', e => {
      decisionQuery = e.target.value;
      highlightDecisionId = null;
      renderDecisions();
    });
  }

  for (const b of document.querySelectorAll('[data-view]')) {
    b.onclick = () => setView(b.dataset.view);
  }

  const zoom = d3.zoom().scaleExtent([.3, 6]).on('zoom', e => {
    if (e.sourceEvent) { userZoomed = true; $('reset').hidden = false; }
    T = pinned && nodeById.has(pinned) ? { x: T.x, y: T.y, k: e.transform.k } : { x: e.transform.x, y: e.transform.y, k: e.transform.k };
    draw();
  });
  d3.select(canvas).call(zoom).on('dblclick.zoom', null);
  $('reset').onclick = () => { userZoomed = false; $('reset').hidden = true; sim.alpha(Math.max(sim.alpha(), .1)).restart(); };

  canvas.addEventListener('click', e => {
    const b = canvas.getBoundingClientRect(), x = (e.clientX - b.left - T.x) / T.k, y = (e.clientY - b.top - T.y) / T.k;
    let best = null, bd = 1e9;
    for (const n of nodes) {
      const d = Math.hypot(n.x - x, n.y - y) - n.r;
      if (d < bd) { bd = d; best = n; }
    }
    if (best && bd < 16 / T.k) openSheet(best.id);
    else if (sel) closeSheet();
  });

  function setModes(data, size) {
    if (data === 'win' || data === 'all') dataMode = data;
    if (size === 'links' || size === 'commits') sizeMode = size;
    for (const b of document.querySelectorAll('[data-data]')) b.setAttribute('aria-pressed', String(b.dataset.data === dataMode));
    for (const b of document.querySelectorAll('[data-size]')) b.setAttribute('aria-pressed', String(b.dataset.size === sizeMode));
    if (D) setMonth(cur, true);
  }
  for (const b of document.querySelectorAll('[data-data]')) b.onclick = () => setModes(b.dataset.data, null);
  for (const b of document.querySelectorAll('[data-size]')) b.onclick = () => setModes(null, b.dataset.size);

  $('lbl').onclick = () => {
    showLabels = !showLabels;
    $('lbl').setAttribute('aria-pressed', String(showLabels));
    draw();
  };
  $('revToggle').onclick = () => {
    showReviews = !showReviews;
    $('revToggle').setAttribute('aria-pressed', String(showReviews));
    $('lgRev').hidden = !showReviews;
    if (D) setMonth(cur, true);
  };
  $('coToggle').onclick = () => {
    showCoauthors = !showCoauthors;
    $('coToggle').setAttribute('aria-pressed', String(showCoauthors));
    $('lgCo').hidden = !showCoauthors;
    if (D) setMonth(cur, true);
  };

  $('month').addEventListener('input', e => { stop(); setMonth(+e.target.value, true); });
  $('stepPrev').onclick = () => { stop(); if (D) setMonth(cur - 1, true); };
  $('stepNext').onclick = () => { stop(); if (D) setMonth(cur + 1, true); };
  $('speed').onclick = () => {
    speedIdx = (speedIdx + 1) % SPEEDS.length;
    $('speed').textContent = SPEEDS[speedIdx].label;
    if (playing) { stop(); startPlay(); }
  };

  function stop() {
    if (playing) {
      clearInterval(playing);
      playing = null;
      $('play').textContent = '▶';
      $('play').setAttribute('aria-label', 'Play history');
    }
  }
  function startPlay() {
    if (!D) return;
    if (cur >= D.frames.length - 1) setMonth(0, true);
    $('play').textContent = '❚❚';
    $('play').setAttribute('aria-label', 'Pause');
    playing = setInterval(() => {
      if (cur >= D.frames.length - 1) return stop();
      setMonth(cur + 1, true);
    }, SPEEDS[speedIdx].ms);
  }
  $('play').onclick = () => playing ? stop() : startPlay();

  // Keyboard shortcuts
  document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') {
      if (e.key === 'Escape') { e.target.blur(); $('searchResults').hidden = true; }
      return;
    }
    if (e.key === ' ') { e.preventDefault(); playing ? stop() : startPlay(); }
    else if (e.key === 'ArrowLeft' && D) { e.preventDefault(); stop(); setMonth(cur - 1, true); }
    else if (e.key === 'ArrowRight' && D) { e.preventDefault(); stop(); setMonth(cur + 1, true); }
    else if (e.key === '/') { e.preventDefault(); $('quickSearch').focus(); }
    else if (e.key === 'Escape') { closeSheet(); }
  });

  new ResizeObserver(resize).observe(canvas);
  new MutationObserver(() => { tokens(); if (D) { drawBars(); draw(); renderActiveDashboard(); } })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    tokens(); if (D) { drawBars(); draw(); renderActiveDashboard(); }
  });

  function showFatal(message) {
    $('msg').innerHTML = `<div>${esc(message)}</div><a class="btn" href="/">← Back to Requests</a>`;
    $('msg').style.display = 'flex';
  }

  function loadSnapshot() {
    initTheme();
    setupSearch();
    tokens();
    resize();

    const parts = location.pathname.split('/').filter(Boolean);
    const reqId = parts[parts.length - 1];
    if (!reqId) return showFatal('Missing request ID in URL.');

    fetch(`/api/requests/${encodeURIComponent(reqId)}/snapshot`)
      .then(async r => {
        if (!r.ok) {
          const err = await r.json().catch(() => ({}));
          throw new Error(err.detail || `Could not load snapshot (HTTP ${r.status}).`);
        }
        return r.json();
      })
      .then(d => {
        // Strict schema major version check
        const sv = d?.meta?.schema_version;
        const major = typeof sv === 'string' ? parseInt(sv.split('.')[0], 10) : NaN;
        if (major !== SUPPORTED_SCHEMA_MAJOR) {
          return showFatal(`Unsupported snapshot schema version (${sv || 'unknown'}). This map page supports schema major version ${SUPPORTED_SCHEMA_MAJOR}.`);
        }

        D = d;
        document.title = `Gitlore · ${D.repo}`;
        cm = D.commits.map(c => ym(c[0]));
        monthCount = Array(D.frames.length).fill(0);
        for (const m of cm) {
          const idx = m - D.first;
          if (idx >= 0 && idx < monthCount.length) monthCount[idx]++;
        }

        $('month').max = Math.max(0, D.frames.length - 1);
        $('repoName').textContent = '://' + D.repo;

        // Header metadata: processed period, request type, head sha
        const pFrom = D.meta.period?.from || ymLabel(D.first);
        const pTo = D.meta.period?.to || ymLabel(D.last);
        const isAi = D.meta.type === 'ai';
        const shaShort = (D.meta.head_sha || '').slice(0, 7);
        $('metaStrip').innerHTML = `
          <span class="meta-tag ${isAi ? 'ai' : ''}">${isAi ? 'Full AI' : 'Git'}</span>
          <span class="meta-tag">${esc(pFrom)} – ${esc(pTo)}</span>
          ${shaShort ? `<span class="meta-tag">HEAD ${esc(shaShort)}</span>` : ''}
        `;

        $('downloadJson').href = `/api/requests/${encodeURIComponent(reqId)}/snapshot?download=1`;
        $('downloadJson').hidden = false;

        if (isAi) {
          $('revSwitchWrap').hidden = false;
          $('lgRev').hidden = false;
          $('statReviews').hidden = false;
          $('statDecisions').hidden = false;
          $('decisionsToggle').hidden = false;
          $('quickSearch').placeholder = 'Search people, decisions, reviews, PRs (/)';
          $('quickSearch').setAttribute('aria-label', 'Search people, code areas, AI decisions, PR reviews, and PRs or issues');
          $('quickSearch').classList.add('ai-search');
          $('howText').textContent += ' In Full AI snapshots, dashed blue lines show GitHub PR reviews (platform facts), and the Decisions panel lists AI-inferred decisions with mandatory links to source comments.';
        }
        if (Array.isArray(D.coauthors) && D.coauthors.length) {
          $('coSwitchWrap').hidden = false;
        }

        const y0 = Math.ceil(D.first / 12), y1 = Math.floor(D.last / 12);
        const yStep = y1 - y0 > 7 ? 2 : 1;
        $('years').innerHTML = y1 >= y0
          ? d3.range(y0, y1 + 1).map(y => `<span>${(y - y0) % yStep ? '' : y}</span>`).join('')
          : '';
        if (y1 >= y0 && D.frames.length > 0) {
          $('years').style.paddingLeft = `calc(10px + ${(y0 * 12 - D.first) / D.frames.length * 100}%)`;
          $('years').style.paddingRight = `calc(10px + ${(D.last - y1 * 12) / D.frames.length * 100}% - 2ch)`;
        }

        $('msg').style.display = 'none';
        T = { x: W / 2, y: H / 2, k: 1 };
        setMonth(Number.isInteger(D.start) ? D.start : D.frames.length - 1, false);
      })
      .catch(err => showFatal(err.message || 'Could not load the snapshot data.'));
  }

  loadSnapshot();
})();
