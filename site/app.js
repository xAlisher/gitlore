/* Interactive live demos for the Gitlore landing page, powered by window.GITLORE_DEMO (northstar/compass). */
(() => {
  const D = window.GITLORE_DEMO;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ym = d => (+d.slice(0, 4)) * 12 + (+d.slice(5, 7)) - 1;
  const ymLabel = m => MONTHS[((m % 12) + 12) % 12] + ' ' + Math.floor(m / 12);
  const shortName = s => { const p = s.split(' '); return p.length > 1 ? p[0] + ' ' + p[p.length - 1][0] + '.' : s; };

  const cm = D.commits.map(c => ym(c[0]));
  const monthCount = Array(D.frames.length).fill(0);
  for (const m of cm) monthCount[m - D.first]++;

  let C = {};
  function readTokens() {
    const s = getComputedStyle(document.documentElement);
    for (const k of ['bg', 'surface', 'surface-alt', 'ink', 'muted', 'line', 'person', 'new', 'review', 'ai-border']) {
      C[k] = s.getPropertyValue('--' + k).trim();
    }
  }

  // Theme toggle
  function initTheme() {
    const saved = localStorage.getItem('gitlore-site-theme');
    if (saved === 'dark' || saved === 'light') document.documentElement.setAttribute('data-theme', saved);
    $('themeToggle').onclick = () => {
      const curT = document.documentElement.getAttribute('data-theme');
      const isDark = curT === 'dark' || (!curT && matchMedia('(prefers-color-scheme: dark)').matches);
      const next = isDark ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('gitlore-site-theme', next);
      readTokens();
      drawHeroBars();
      drawHero();
      renderActiveTab();
    };
  }

  // Copy buttons
  for (const btn of document.querySelectorAll('[data-copy]')) {
    btn.onclick = async () => {
      const el = document.querySelector(btn.dataset.copy);
      if (!el) return;
      try {
        await navigator.clipboard.writeText(el.textContent.trim());
        const prev = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = prev; }, 1400);
      } catch {
        btn.textContent = 'Select & copy';
      }
    };
  }

  // =========================================================================
  // 1. LIVE INTERACTIVE HERO MAP
  // =========================================================================
  let hCur = 26; // Start near v1.0 release so the animation plays smoothly forward
  let hDataMode = 'win';
  let hShowReviews = true;
  let hPinned = null;
  let hSel = null;
  let hPlaying = null;
  let hNodes = [], hLinks = [], hView = null;
  const hNodeById = new Map();
  const hCanvas = $('heroGraph');
  const hCtx = hCanvas.getContext('2d');
  let hW = 0, hH = 0, hT = { x: 0, y: 0, k: 1 };

  const hSim = d3.forceSimulation()
    .force('charge', d3.forceManyBody().strength(d => d.hub ? -380 : d.gone ? -55 : -200).distanceMax(340))
    .force('link', d3.forceLink().id(d => d.id).distance(l => l.pp ? 68 : 76).strength(l => l.pp ? 0.12 : 0.24))
    .force('collide', d3.forceCollide().radius(d => d.r + (d.hub ? 14 : 10)))
    .force('x', d3.forceX().strength(0.06))
    .force('y', d3.forceY().strength(0.08))
    .alphaDecay(0.035)
    .on('tick', drawHero);

  function computeFrame(i) {
    const m = D.first + i, w0 = m - D.window + 1;
    const per = new Map(), area = new Map(), hist = new Map(), areaAll = new Map();
    let n = 0, total = 0;
    const bump = (ppl, ars, c) => {
      let p = ppl.get(c[1]);
      if (!p) ppl.set(c[1], p = { id: c[1], c: 0, areas: new Map(), commits: [] });
      p.c++; p.commits.push(c);
      for (const a of c[2]) {
        p.areas.set(a, (p.areas.get(a) || 0) + 1);
        let A = ars.get(a);
        if (!A) ars.set(a, A = { id: a, c: 0, people: new Map() });
        A.c++; A.people.set(c[1], (A.people.get(c[1]) || 0) + 1);
      }
    };
    for (let j = 0; j < D.commits.length; j++) {
      if (cm[j] > m) break;
      total++; bump(hist, areaAll, D.commits[j]);
      if (cm[j] >= w0) { n++; bump(per, area, D.commits[j]); }
    }
    const deg = new Map(D.frames[i].d), cdeg = new Map(D.frames[i].cd);
    const tops = p => [...p.areas].sort((a, b) => b[1] - a[1]);
    for (const g of hist.values()) { g.cum = g.c; g.cdeg = cdeg.get(g.id) || 0; g.order = tops(g); }
    for (const p of per.values()) {
      const g = hist.get(p.id);
      p.cum = g.cum; p.cdeg = g.cdeg; p.deg = deg.get(p.id) || 0;
      p.isNew = ym(D.people[p.id].f) >= w0;
      p.top = tops(p).slice(0, 2);
    }
    return { m, w0, n, total, per, area, hist, areaAll, edges: D.frames[i].e, reviewEdges: D.reviews.frames[i] || [] };
  }

  function setHeroMonth(i) {
    hCur = Math.max(0, Math.min(D.frames.length - 1, i));
    $('hMonth').value = hCur;
    hView = computeFrame(hCur);
    const v = hView, all = hDataMode === 'all';
    const newCnt = [...v.per.values()].filter(p => p.isNew).length;
    $('heroStats').textContent = `${all ? v.hist.size : v.per.size} ${all ? 'contributors' : 'active'} · ${newCnt} new · ${all ? v.total : v.n} commits`;
    $('hPeriod').textContent = ymLabel(all ? D.first : v.w0) + ' – ' + ymLabel(v.m);
    const rel = D.releases.filter(r => ym(r[0]) === v.m).map(r => r[1]);
    $('hRelease').textContent = rel.length ? 'release ' + rel.join(', ') : '';
    $('hLgGone').hidden = !all;

    const radius = p => 4.5 + Math.sqrt(all ? p.cdeg : p.deg) * (all ? 2.4 : 3.2);
    const gone = all ? [...v.hist.values()].filter(g => !v.per.has(g.id)) : [];

    const want = new Map(), hubs = new Set();
    for (const p of v.per.values()) for (const [a] of p.top) hubs.add(a);
    for (const g of gone) if (g.order[0]) hubs.add(g.order[0][0]);
    for (const a of hubs) {
      const cnt = (all ? v.areaAll.get(a) : v.area.get(a))?.c || 1;
      want.set('a' + a, { hub: true, ref: a, label: D.areas[a], r: 7 + Math.sqrt(cnt) * (all ? 0.5 : 1.0) });
    }
    for (const p of v.per.values()) {
      want.set('p' + p.id, { hub: false, gone: false, ref: p.id, label: D.people[p.id].n, r: radius(p), isNew: p.isNew, top: p.top });
    }
    for (const g of gone) {
      want.set('p' + g.id, { hub: false, gone: true, ref: g.id, label: D.people[g.id].n, r: radius(g), isNew: false, top: g.order.slice(0, 1) });
    }

    for (const [id] of hNodeById) if (!want.has(id)) hNodeById.delete(id);
    for (const [id, w] of want) {
      let n = hNodeById.get(id);
      if (!n) { n = { id, x: (Math.random() - 0.5) * 140, y: (Math.random() - 0.5) * 140 }; hNodeById.set(id, n); }
      Object.assign(n, w);
    }

    hNodes = [...hNodeById.values()];
    hLinks = [];
    for (const p of v.per.values()) for (const [a, c] of p.top) hLinks.push({ source: 'p' + p.id, target: 'a' + a, pp: false, kind: 'area', share: c / p.c });
    for (const g of gone) if (g.order[0]) hLinks.push({ source: 'p' + g.id, target: 'a' + g.order[0][0], pp: false, kind: 'area', faint: true });
    for (const e of v.edges) if (hNodeById.has('p' + e[0]) && hNodeById.has('p' + e[1])) hLinks.push({ source: 'p' + e[0], target: 'p' + e[1], pp: true, kind: 'file', w: e[2] });
    if (hShowReviews) {
      for (const r of v.reviewEdges) if (hNodeById.has('p' + r[0]) && hNodeById.has('p' + r[1])) hLinks.push({ source: 'p' + r[0], target: 'p' + r[1], pp: true, kind: 'review', w: r[2] });
    }

    hSim.nodes(hNodes);
    hSim.force('link').links(hLinks);
    hSim.alpha(0.45).restart();
    if (hSel && hNodeById.has(hSel)) openHeroCard(hSel);
    drawHeroBars();
  }

  function drawHero() {
    if (!hW || !hNodes.length) return;
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (const n of hNodes) {
      x0 = Math.min(x0, n.x - n.r); x1 = Math.max(x1, n.x + n.r);
      y0 = Math.min(y0, n.y - n.r); y1 = Math.max(y1, n.y + n.r);
    }
    const pn = hPinned && hNodeById.get(hPinned);
    let target;
    if (pn) {
      const k = 1.15;
      target = { k, x: hW / 2 - k * pn.x, y: hH / 2 - k * pn.y };
    } else {
      const k = Math.min(1.65, (hW - 120) / Math.max(80, x1 - x0), (hH - 84) / Math.max(80, y1 - y0));
      target = { k, x: hW / 2 - k * (x0 + x1) / 2, y: hH / 2 - k * (y0 + y1) / 2 };
    }
    hT = { x: hT.x + (target.x - hT.x) * 0.2, y: hT.y + (target.y - hT.y) * 0.2, k: hT.k + (target.k - hT.k) * 0.2 };

    const dpr = window.devicePixelRatio || 1;
    hCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    hCtx.clearRect(0, 0, hW, hH);
    hCtx.translate(hT.x, hT.y);
    hCtx.scale(hT.k, hT.k);

    const near = new Set();
    if (hSel) {
      near.add(hSel);
      for (const l of hLinks) {
        if (l.source.id === hSel) near.add(l.target.id);
        if (l.target.id === hSel) near.add(l.source.id);
      }
    }

    for (const l of hLinks) {
      const on = !hSel || l.source.id === hSel || l.target.id === hSel;
      hCtx.save();
      if (l.kind === 'review') {
        hCtx.globalAlpha = on ? 0.72 : 0.08;
        hCtx.strokeStyle = C.review;
        hCtx.setLineDash([5 / hT.k, 3 / hT.k]);
        hCtx.lineWidth = 1.4 / Math.sqrt(hT.k);
      } else {
        hCtx.globalAlpha = on ? (l.faint ? 0.25 : l.pp ? 0.45 : 0.65) : 0.08;
        hCtx.strokeStyle = l.pp ? C.person : C.line;
        hCtx.lineWidth = (l.pp ? Math.min(2.6, 0.8 + Math.log2(1 + l.w) * 0.38) : 1) / Math.sqrt(hT.k);
      }
      hCtx.beginPath(); hCtx.moveTo(l.source.x, l.source.y); hCtx.lineTo(l.target.x, l.target.y); hCtx.stroke();
      hCtx.restore();
    }

    const fs = 10.5 / hT.k;
    hCtx.font = `400 ${fs}px ${getComputedStyle(document.body).fontFamily}`;
    hCtx.textBaseline = 'middle';

    for (const n of hNodes) {
      const dim = hSel && !near.has(n.id);
      hCtx.globalAlpha = dim ? 0.2 : (n.gone ? 0.42 : 1);
      if (n.hub) {
        const s = n.r;
        hCtx.beginPath(); hCtx.rect(n.x - s, n.y - s, s * 2, s * 2);
        hCtx.fillStyle = C.surface; hCtx.fill();
        hCtx.lineWidth = (n.id === hSel ? 2 : 1) / Math.sqrt(hT.k);
        hCtx.strokeStyle = n.id === hSel ? C.ink : C.muted; hCtx.stroke();
      } else {
        hCtx.beginPath(); hCtx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        hCtx.fillStyle = n.gone ? C.muted : n.isNew ? C.new : C.person; hCtx.fill();
        hCtx.lineWidth = 2 / hT.k; hCtx.strokeStyle = C.bg; hCtx.stroke();
        if (n.isNew) {
          hCtx.beginPath(); hCtx.arc(n.x, n.y, n.r + 3 / hT.k, 0, Math.PI * 2);
          hCtx.lineWidth = 1.4 / hT.k; hCtx.strokeStyle = C.new; hCtx.stroke();
        }
        if (n.id === hPinned) {
          const s = n.r + 9 / hT.k;
          hCtx.lineWidth = 1.2 / hT.k; hCtx.strokeStyle = C.ink;
          hCtx.strokeRect(n.x - s, n.y - s, s * 2, s * 2);
        }
      }
      // Labels
      if (!dim) {
        const text = n.hub ? n.label.toUpperCase() : shortName(n.label);
        const tw = hCtx.measureText(text).width;
        const tx = n.hub ? n.x - tw / 2 : n.x + n.r + 4 / hT.k;
        const ty = n.hub ? n.y + n.r + fs * 0.9 : n.y;
        hCtx.lineWidth = 3 / hT.k; hCtx.strokeStyle = C.bg; hCtx.lineJoin = 'round'; hCtx.strokeText(text, tx, ty);
        hCtx.fillStyle = n.hub ? C.muted : C.ink; hCtx.fillText(text, tx, ty);
      }
    }
    hCtx.globalAlpha = 1;
  }

  function openHeroCard(id) {
    hSel = id;
    $('heroHint').hidden = true;
    const card = $('heroCard');
    let h = '<button type="button" class="card-x" id="closeHeroCard" aria-label="Close">×</button>';
    if (id[0] === 'p') {
      const pid = +id.slice(1), P = D.people[pid], p = hView.per.get(pid);
      const revCnt = hView.reviewEdges.filter(r => r[0] === pid || r[1] === pid).length;
      h += `<h4>${esc(P.n)}</h4>`;
      h += `<div class="sub">@${esc(D.accounts[pid].login)} · ${p ? p.c + ' commits in window' : 'no commits in window'} · ${revCnt} review links</div>`;
      if (p) {
        const es = hView.edges.filter(e => e[0] === pid || e[1] === pid).slice(0, 3);
        if (es.length) {
          h += '<strong>Shared files</strong><ul>' + es.map(e => {
            const other = e[0] === pid ? e[1] : e[0];
            return `<li>${esc(D.people[other].n)} <span style="color:var(--muted)">(${e[3]} files, e.g. <code>${esc(D.files[e[4][0]])}</code>)</span></li>`;
          }).join('') + '</ul>';
        }
      }
    } else {
      const aid = +id.slice(1), A = (hDataMode === 'all' ? hView.areaAll : hView.area).get(aid);
      h += `<h4>${esc(D.areas[aid])}</h4>`;
      h += `<div class="sub">Code area · ${A ? A.c : 0} commits · ${A ? A.people.size : 0} contributors</div>`;
      if (A) {
        h += '<strong>Active here</strong><ul>' + [...A.people.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
          .map(([pid, c]) => `<li>${esc(D.people[pid].n)} <span style="color:var(--muted)">(${c})</span></li>`).join('') + '</ul>';
      }
    }
    card.innerHTML = h;
    card.hidden = false;
    $('closeHeroCard').onclick = () => { hSel = null; card.hidden = true; drawHero(); };
    drawHero();
  }

  function drawHeroBars() {
    const cv = $('hBars'), dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
    if (!w) return;
    cv.width = w * dpr; cv.height = h * dpr;
    const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = monthCount.length, step = w / n, max = Math.max(1, ...monthCount);
    for (let i = 0; i < n; i++) {
      const inScope = i <= hCur && (hDataMode === 'all' || i > hCur - D.window);
      const bh = Math.max(2, monthCount[i] / max * (h - 6));
      c.globalAlpha = inScope ? 1 : 0.28;
      c.fillStyle = inScope ? C.person : C.muted;
      c.fillRect(i * step + 1, h - bh, Math.max(2, step - 2), bh);
    }
    c.globalAlpha = 0.9; c.fillStyle = C.new;
    for (const r of D.releases) {
      const i = ym(r[0]) - D.first;
      if (i >= 0 && i < n) c.fillRect(i * step + step / 2 - 1, 0, 2, 4);
    }
  }

  function resizeHero() {
    const dpr = window.devicePixelRatio || 1;
    hW = hCanvas.clientWidth; hH = hCanvas.clientHeight;
    hCanvas.width = hW * dpr; hCanvas.height = hH * dpr;
    if (!hT.x) hT = { x: hW / 2, y: hH / 2, k: 1 };
    drawHeroBars();
    drawHero();
  }

  function stopHeroPlay() {
    if (hPlaying) { clearInterval(hPlaying); hPlaying = null; $('hPlay').textContent = '▶'; }
  }
  function startHeroPlay() {
    if (hPlaying) return;
    $('hPlay').textContent = '❚❚';
    hPlaying = setInterval(() => {
      setHeroMonth((hCur + 1) % D.frames.length);
    }, 950);
  }

  hCanvas.addEventListener('click', e => {
    const b = hCanvas.getBoundingClientRect();
    const x = (e.clientX - b.left - hT.x) / hT.k, y = (e.clientY - b.top - hT.y) / hT.k;
    let best = null, bd = 1e9;
    for (const n of hNodes) {
      const d = Math.hypot(n.x - x, n.y - y) - n.r;
      if (d < bd) { bd = d; best = n; }
    }
    if (best && bd < 18 / hT.k) { stopHeroPlay(); openHeroCard(best.id); }
    else if (hSel) { hSel = null; $('heroCard').hidden = true; drawHero(); }
  });

  $('hPlay').onclick = () => hPlaying ? stopHeroPlay() : startHeroPlay();
  $('hMonth').addEventListener('input', e => { stopHeroPlay(); setHeroMonth(+e.target.value); });
  $('hWin').onclick = () => { hDataMode = 'win'; $('hWin').setAttribute('aria-pressed', 'true'); $('hAll').setAttribute('aria-pressed', 'false'); setHeroMonth(hCur); };
  $('hAll').onclick = () => { hDataMode = 'all'; $('hAll').setAttribute('aria-pressed', 'true'); $('hWin').setAttribute('aria-pressed', 'false'); setHeroMonth(hCur); };
  $('hRev').onclick = () => { hShowReviews = !hShowReviews; $('hRev').setAttribute('aria-pressed', String(hShowReviews)); $('hLgRev').hidden = !hShowReviews; setHeroMonth(hCur); };
  $('hPin').onclick = () => { hPinned = hPinned ? null : 'p0'; $('hPin').setAttribute('aria-pressed', String(Boolean(hPinned))); $('hPin').textContent = hPinned ? 'Unpin Maya' : 'Pin Maya'; drawHero(); };

  // =========================================================================
  // 2. FEATURE 01 LIVE TABS: STORYLINE / EVOLUTION / MATRIX
  // =========================================================================
  let activeTab = 'storyline';
  const tabDescs = {
    storyline: 'Contributors braided across code-area swimlanes',
    evolution: 'Code area activity + Newcomer / Continuing / Returning cohorts',
    matrix: 'Contributors × Code Areas grouped by primary subsystem (no ranking)',
  };

  for (const b of document.querySelectorAll('[data-demo-tab]')) {
    b.onclick = () => {
      activeTab = b.dataset.demoTab;
      for (const x of document.querySelectorAll('[data-demo-tab]')) x.setAttribute('aria-selected', String(x.dataset.demoTab === activeTab));
      for (const p of document.querySelectorAll('.tab-panel')) p.hidden = p.id !== 'tab-' + activeTab;
      $('tabDesc').textContent = tabDescs[activeTab];
      renderActiveTab();
    };
  }

  function renderActiveTab() {
    if (activeTab === 'storyline') renderStorylineDemo($('tab-storyline'));
    else if (activeTab === 'evolution') renderEvolutionDemo($('tab-evolution'));
    else renderMatrixDemo($('tab-matrix'));
  }

  function renderStorylineDemo(box) {
    box.innerHTML = '';
    const nFrames = D.frames.length;
    const laneH = 44, padL = 96, padR = 120, padT = 20, padB = 26;
    const innerW = Math.max(620, (box.clientWidth || 860) - padL - padR);
    const w = padL + innerW + padR;
    const h = padT + D.areas.length * laneH + padB;
    const x = d3.scaleLinear().domain([0, nFrames - 1]).range([padL, padL + innerW]);

    const perM = Array.from({ length: D.people.length }, () => new Map());
    for (let j = 0; j < D.commits.length; j++) {
      const fi = cm[j] - D.first, pid = D.commits[j][1];
      let m = perM[pid].get(fi);
      if (!m) perM[pid].set(fi, m = new Map());
      for (const a of D.commits[j][2]) m.set(a, (m.get(a) || 0) + 1);
    }

    const svg = d3.select(box).append('svg').attr('width', w).attr('height', h).style('display', 'block');
    D.areas.forEach((aname, idx) => {
      const y = padT + idx * laneH;
      svg.append('rect').attr('x', padL).attr('y', y).attr('width', innerW).attr('height', laneH)
        .attr('fill', idx % 2 ? C['surface-alt'] : 'transparent').attr('opacity', 0.65);
      svg.append('line').attr('x1', padL).attr('x2', padL + innerW).attr('y1', y + laneH).attr('y2', y + laneH)
        .attr('stroke', C.line);
      svg.append('text').attr('x', padL - 10).attr('y', y + laneH / 2).attr('text-anchor', 'end')
        .attr('dominant-baseline', 'middle').attr('font-size', 10.5).attr('fill', C.muted).text(aname.toUpperCase());
    });

    const curve = d3.line().x(d => d.x).y(d => d.y).curve(d3.curveMonotoneX);
    const palette = d3.schemeTableau10;
    const tip = $('demoTooltip');
    const labels = [];

    for (let pid = 0; pid < D.people.length; pid++) {
      const pts = [];
      for (const [fi, map] of [...perM[pid].entries()].sort((a, b) => a[0] - b[0])) {
        const bestA = [...map.entries()].sort((a, b) => b[1] - a[1])[0][0];
        const jitter = ((pid % 5) - 2) * 5;
        pts.push({ fi, x: x(fi), y: padT + bestA * laneH + laneH / 2 + jitter });
      }
      if (!pts.length) continue;
      const col = pid >= 13 ? C.new : palette[pid % palette.length];
      svg.append('path').attr('d', curve(pts)).attr('fill', 'none').attr('stroke', col).attr('stroke-width', 1.8).attr('opacity', 0.85)
        .style('cursor', 'pointer')
        .on('mouseenter', e => {
          tip.innerHTML = `<strong>${esc(D.people[pid].n)}</strong><br>${D.people[pid].c} commits (${D.people[pid].f} – ${D.people[pid].l})`;
          tip.hidden = false; tip.style.left = (e.clientX + 12) + 'px'; tip.style.top = (e.clientY + 12) + 'px';
        })
        .on('mouseleave', () => { tip.hidden = true; });
      const last = pts[pts.length - 1];
      labels.push({ pid, x: last.x, y: last.y, ly: last.y });
    }
    labels.sort((a, b) => a.y - b.y);
    for (let i = 1; i < labels.length; i++) {
      if (Math.abs(labels[i].x - labels[i - 1].x) < 90 && labels[i].ly - labels[i - 1].ly < 12) {
        labels[i].ly = labels[i - 1].ly + 12;
      }
    }
    for (const lb of labels) {
      svg.append('text').attr('x', lb.x + 6).attr('y', Math.min(h - 10, lb.ly))
        .attr('dominant-baseline', 'middle').attr('font-size', 10).attr('fill', C.muted).text(shortName(D.people[lb.pid].n));
    }
    for (let yr = 2024; yr <= 2026; yr++) {
      const fi = yr * 12 - D.first;
      svg.append('text').attr('x', x(fi)).attr('y', h - 8).attr('text-anchor', 'middle').attr('font-size', 10).attr('fill', C.muted).text(yr);
    }
  }

  function renderEvolutionDemo(box) {
    box.innerHTML = `<div class="ev-grid">
      <div class="ev-panel"><h4>Code Area Activity (commits / month)</h4><div id="evDemoArea"></div></div>
      <div class="ev-panel"><h4>Contributor Cohorts (Newcomers · Continuing · Returning)</h4><div id="evDemoCohort"></div></div>
    </div>`;

    const nFrames = D.frames.length;
    const aBox = $('evDemoArea'), cBox = $('evDemoCohort');
    const aw = Math.max(380, aBox.clientWidth || 480), cw = Math.max(340, cBox.clientWidth || 420), h = 240;
    const m = { t: 14, r: 12, b: 26, l: 34 };

    // Stacked area
    const rows = Array.from({ length: nFrames }, (_, fi) => {
      const o = { fi }; D.areas.forEach((_, idx) => { o[idx] = 0; }); return o;
    });
    for (let j = 0; j < D.commits.length; j++) {
      const fi = cm[j] - D.first;
      for (const a of D.commits[j][2]) rows[fi][a]++;
    }
    const series = d3.stack().keys(D.areas.map((_, i) => i))(rows);
    const x1 = d3.scaleLinear().domain([0, nFrames - 1]).range([m.l, aw - m.r]);
    const y1 = d3.scaleLinear().domain([0, d3.max(series, s => d3.max(s, d => d[1])) || 1]).range([h - m.b, m.t]);
    const svg1 = d3.select(aBox).append('svg').attr('width', aw).attr('height', h);
    const areaGen = d3.area().x(d => x1(d.data.fi)).y0(d => y1(d[0])).y1(d => y1(d[1])).curve(d3.curveMonotoneX);
    svg1.selectAll('path').data(series).join('path').attr('d', areaGen).attr('fill', (_, i) => d3.schemeTableau10[i % 10]).attr('opacity', 0.85);
    svg1.append('g').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y1).ticks(4).tickSizeOuter(0))
      .call(g => g.selectAll('text').attr('fill', C.muted).attr('font-size', 10))
      .call(g => g.selectAll('line,path').attr('stroke', C.line));

    // Cohorts
    const firstF = new Int32Array(D.people.length).fill(999);
    const activeByF = Array.from({ length: nFrames }, () => new Set());
    for (let j = 0; j < D.commits.length; j++) {
      const fi = cm[j] - D.first, pid = D.commits[j][1];
      activeByF[fi].add(pid);
      if (fi < firstF[pid]) firstF[pid] = fi;
    }
    const lastSeen = new Int32Array(D.people.length).fill(-1);
    const cRows = [];
    for (let fi = 0; fi < nFrames; fi++) {
      let newcomers = 0, continuing = 0, returning = 0;
      for (const pid of activeByF[fi]) {
        if (firstF[pid] === fi) newcomers++;
        else if (lastSeen[pid] >= 0 && fi - lastSeen[pid] <= D.window) continuing++;
        else returning++;
        lastSeen[pid] = fi;
      }
      cRows.push({ fi, newcomers, continuing, returning });
    }
    const cStack = d3.stack().keys(['continuing', 'returning', 'newcomers'])(cRows);
    const x2 = d3.scaleBand().domain(d3.range(nFrames)).range([m.l, cw - m.r]).padding(0.18);
    const y2 = d3.scaleLinear().domain([0, d3.max(cRows, r => r.newcomers + r.continuing + r.returning) || 1]).range([h - m.b, m.t]);
    const svg2 = d3.select(cBox).append('svg').attr('width', cw).attr('height', h);
    const cColors = { continuing: C.person, returning: C.review, newcomers: C.new };
    for (const layer of cStack) {
      svg2.selectAll(`rect.c-${layer.key}`).data(layer).join('rect')
        .attr('x', d => x2(d.data.fi)).attr('y', d => y2(d[1]))
        .attr('width', Math.max(2, x2.bandwidth())).attr('height', d => Math.max(0, y2(d[0]) - y2(d[1])))
        .attr('fill', cColors[layer.key]);
    }
    svg2.append('g').attr('transform', `translate(${m.l},0)`).call(d3.axisLeft(y2).ticks(4).tickSizeOuter(0))
      .call(g => g.selectAll('text').attr('fill', C.muted).attr('font-size', 10))
      .call(g => g.selectAll('line,path').attr('stroke', C.line));
  }

  function renderMatrixDemo(box) {
    box.innerHTML = '';
    const v = computeFrame(D.frames.length - 1);
    const ppl = [...v.per.values()].sort((a, b) => (a.top[0]?.[0] ?? 9) - (b.top[0]?.[0] ?? 9) || D.people[a.id].n.localeCompare(D.people[b.id].n));
    const cell = 26, padL = 138, padT = 76;
    const w = padL + D.areas.length * cell + 60, h = padT + ppl.length * cell + 16;
    let maxC = 1;
    for (const p of ppl) for (const c of p.areas.values()) if (c > maxC) maxC = c;
    const svg = d3.select(box).append('svg').attr('width', w).attr('height', h).style('display', 'block');
    const tip = $('demoTooltip');

    D.areas.forEach((a, ci) => {
      svg.append('text').attr('transform', `translate(${padL + ci * cell + cell / 2},${padT - 8}) rotate(-40)`)
        .attr('font-size', 10.5).attr('fill', C.muted).text(a.toUpperCase());
    });
    ppl.forEach((p, ri) => {
      const y = padT + ri * cell;
      svg.append('text').attr('x', padL - 8).attr('y', y + cell / 2).attr('text-anchor', 'end')
        .attr('dominant-baseline', 'middle').attr('font-size', 11).attr('fill', p.isNew ? C.new : C.ink)
        .text(shortName(D.people[p.id].n));
      D.areas.forEach((aname, ci) => {
        const cnt = p.areas.get(ci) || 0;
        svg.append('rect').attr('x', padL + ci * cell + 1).attr('y', y + 1).attr('width', cell - 2).attr('height', cell - 2)
          .attr('fill', cnt ? (p.isNew ? C.new : C.person) : 'transparent')
          .attr('opacity', cnt ? (0.2 + 0.8 * Math.sqrt(cnt / maxC)) : 1)
          .attr('stroke', C.line).attr('stroke-width', 0.5)
          .on('mouseenter', e => {
            if (!cnt) return;
            tip.innerHTML = `<strong>${esc(D.people[p.id].n)}</strong> × <strong>${esc(aname)}</strong><br>${cnt} commits in 6-month window`;
            tip.hidden = false; tip.style.left = (e.clientX + 12) + 'px'; tip.style.top = (e.clientY + 12) + 'px';
          })
          .on('mouseleave', () => { tip.hidden = true; });
      });
    });
  }

  // =========================================================================
  // 3. FEATURE 02 LIVE FULL AI SEARCH & DECISIONS DEMO
  // =========================================================================
  let aiKind = 'all';

  function renderAiDemo() {
    const q = ($('aiDemoSearch').value || '').trim().toLowerCase();
    const out = [];

    // AI Decisions
    if (aiKind === 'all' || aiKind === 'decision') {
      for (const th of D.threads) {
        const dec = th.decision;
        const hay = `decision ${dec.summary} ${th.title} #${th.number} ${dec.decided_by.map(x => x.name + ' @' + x.login).join(' ')}`.toLowerCase();
        if (!q || hay.includes(q)) {
          out.push(`<article class="ai-rec decision">
            <div class="ai-rec-head">
              <span><span class="ai-badge">AI</span> ${th.kind.toUpperCase()} #${th.number} · ${esc(th.title)}</span>
              <span>${th.closed_at.slice(0, 10)}</span>
            </div>
            <p class="ai-rec-text">${esc(dec.summary)}</p>
            <div class="ai-rec-foot">
              <span>Decided: ${esc(dec.decided_by.map(x => x.name).join(', '))}${dec.disagreed_by.length ? ' · Disagreed: ' + esc(dec.disagreed_by.map(x => x.name).join(', ')) : ''}</span>
              ${dec.sources.map((s, idx) => `<span class="src-tag">Source ${idx + 1} (@${esc(s.author)})</span>`).join('')}
            </div>
          </article>`);
        }
      }
    }

    // PR Reviews (platform facts)
    if (aiKind === 'all' || aiKind === 'review') {
      const revs = D.reviews.frames[D.frames.length - 1] || [];
      for (const r of revs.slice(0, 6)) {
        const rn = D.people[r[0]].n, an = D.people[r[1]].n;
        const hay = `review ${rn} ${an} @${D.accounts[r[0]].login} @${D.accounts[r[1]].login}`.toLowerCase();
        if (!q || hay.includes(q)) {
          out.push(`<article class="ai-rec review">
            <div class="ai-rec-head">
              <span style="color:var(--review);font-weight:700;">PR REVIEW · PLATFORM FACT</span>
              <span>${r[2]} PR${r[2] === 1 ? '' : 's'} in window</span>
            </div>
            <p class="ai-rec-text"><strong>${esc(rn)}</strong> reviewed pull requests by <strong>${esc(an)}</strong></p>
            <div class="ai-rec-foot"><span class="src-tag">Stub link: ${esc(r[3][0].split('/').slice(-2).join('/'))}</span></div>
          </article>`);
        }
      }
    }

    // Threads
    if (aiKind === 'thread') {
      for (const th of D.threads) {
        const hay = `${th.kind} #${th.number} ${th.title} ${th.participant_logins.join(' ')}`.toLowerCase();
        if (!q || hay.includes(q)) {
          out.push(`<article class="ai-rec">
            <div class="ai-rec-head">
              <span>${th.kind.toUpperCase()} #${th.number}</span>
              <span>closed ${th.closed_at.slice(0, 10)}</span>
            </div>
            <p class="ai-rec-text"><strong>${esc(th.title)}</strong></p>
            <div class="ai-rec-foot"><span>Participants: ${esc(th.participant_logins.map(x => '@' + x).join(', '))}</span></div>
          </article>`);
        }
      }
    }

    $('aiDemoResults').innerHTML = out.length
      ? out.join('')
      : '<div style="padding:14px;color:var(--muted);font-size:12px;">No matching stub records. Try "framing", "WAL", "Maya", or "review".</div>';
  }

  $('aiDemoSearch').addEventListener('input', renderAiDemo);
  for (const b of document.querySelectorAll('[data-ai-kind]')) {
    b.onclick = () => {
      aiKind = b.dataset.aiKind;
      for (const x of document.querySelectorAll('[data-ai-kind]')) x.setAttribute('aria-pressed', String(x.dataset.aiKind === aiKind));
      renderAiDemo();
    };
  }

  // Boot
  initTheme();
  readTokens();
  new ResizeObserver(() => { resizeHero(); renderActiveTab(); }).observe(hCanvas);
  resizeHero();
  setHeroMonth(hCur);
  startHeroPlay();
  renderActiveTab();
  renderAiDemo();
})();
