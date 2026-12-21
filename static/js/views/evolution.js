/* Project Evolution Dashboard:
   1) Code Area Streamgraph / Stacked Area over time (with release markers + active window)
   2) Contributor Cohort Flow (Newcomers vs Continuing vs Returning per month — purely factual)
   3) Code Area Coverage in the active window (how many distinct contributors touched each area) */
window.GitloreEvolution = (() => {
  let streamMode = 'stacked'; // 'stacked' or 'stream'

  function render(container, api) {
    const { D, cm, cur, view, dataMode, colors, esc, ymLabel, plural, openSheet, setMonth, tooltip } = api;
    const nFrames = D.frames.length;
    if (!nFrames) {
      container.innerHTML = '<div class="dash-pad"><div class="dash-card">Not enough timeline frames for Evolution view.</div></div>';
      return;
    }

    container.innerHTML = `
      <div class="dash-pad">
        <div class="dash-bar">
          <div>
            <h2 class="dash-title">Project Evolution · Code Areas &amp; Contributor Cohorts</h2>
            <p class="dash-sub">Factual open-data breakdown synced to your timeline selection (${esc(ymLabel(dataMode === 'all' ? D.first : view.w0))} – ${esc(ymLabel(view.m))}).</p>
          </div>
          <div class="seg">
            <span>Area chart</span>
            <button type="button" data-ev-mode="stacked" aria-pressed="${streamMode === 'stacked'}">Stacked</button>
            <button type="button" data-ev-mode="stream" aria-pressed="${streamMode === 'stream'}">Stream</button>
          </div>
        </div>

        <div class="dash-card">
          <h3>Code Area Activity Over Time (commits / month)</h3>
          <div class="chart-box" id="evAreaChart"></div>
        </div>

        <div class="dash-grid-2">
          <div class="dash-card">
            <h3>Contributor Cohorts Over Time (Newcomers · Continuing · Returning)</h3>
            <div class="chart-box" id="evCohortChart"></div>
          </div>
          <div class="dash-card">
            <h3>Code Area Coverage (${dataMode === 'all' ? 'All time to selected month' : `Active ${D.window}-month window`})</h3>
            <p class="dash-sub ev-sub">Distinct contributors touching each area. Click an area to inspect its contributors &amp; commits.</p>
            <div class="chart-box" id="evCoverageChart"></div>
          </div>
        </div>
      </div>
    `;

    for (const b of container.querySelectorAll('[data-ev-mode]')) {
      b.onclick = () => { streamMode = b.dataset.evMode; render(container, api); };
    }

    renderAreaStream(container.querySelector('#evAreaChart'), api);
    renderCohorts(container.querySelector('#evCohortChart'), api);
    renderCoverage(container.querySelector('#evCoverageChart'), api);
  }

  function renderAreaStream(box, api) {
    const { D, cm, cur, dataMode, colors, esc, ymLabel, openSheet, setMonth, tooltip } = api;
    const nFrames = D.frames.length;

    // Top 8 areas + Other bucket
    const totals = new Map();
    for (const c of D.commits) for (const a of c[2]) totals.set(a, (totals.get(a) || 0) + 1);
    const topAreas = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([a]) => a);
    const topSet = new Set(topAreas);
    const keys = [...topAreas.map(String), 'rest'];

    const rows = Array.from({ length: nFrames }, (_, fi) => {
      const obj = { fi };
      for (const k of keys) obj[k] = 0;
      return obj;
    });
    for (let j = 0; j < D.commits.length; j++) {
      const fi = cm[j] - D.first;
      if (fi < 0 || fi >= nFrames) continue;
      for (const a of D.commits[j][2]) {
        const k = topSet.has(a) ? String(a) : 'rest';
        rows[fi][k]++;
      }
    }

    const w = Math.max(660, box.clientWidth || 820);
    const h = 230;
    const m = { t: 18, r: 16, b: 28, l: 42 };

    const stackGen = d3.stack().keys(keys);
    if (streamMode === 'stream') stackGen.offset(d3.stackOffsetWiggle);
    const series = stackGen(rows);

    const x = d3.scaleLinear().domain([0, Math.max(1, nFrames - 1)]).range([m.l, w - m.r]);
    const yMin = d3.min(series, s => d3.min(s, d => d[0])) || 0;
    const yMax = d3.max(series, s => d3.max(s, d => d[1])) || 1;
    const y = d3.scaleLinear().domain([yMin, yMax]).range([h - m.b, m.t]);

    const palette = d3.schemeTableau10;
    const colorOf = (k, idx) => k === 'rest' ? colors.muted : palette[idx % palette.length];
    const labelOf = k => k === 'rest' ? 'Other areas' : D.areas[+k];

    const svg = d3.select(box).append('svg').attr('width', w).attr('height', h).style('display', 'block');

    // Active window highlight
    const winStart = dataMode === 'all' ? 0 : Math.max(0, cur - D.window + 1);
    svg.append('rect')
      .attr('x', x(winStart)).attr('y', m.t)
      .attr('width', Math.max(4, x(cur) - x(winStart)))
      .attr('height', h - m.t - m.b)
      .attr('fill', colors.new).attr('opacity', 0.08);

    const areaGen = d3.area()
      .x(d => x(d.data.fi))
      .y0(d => y(d[0]))
      .y1(d => y(d[1]))
      .curve(d3.curveMonotoneX);

    svg.selectAll('path.band')
      .data(series)
      .join('path')
      .attr('class', 'band')
      .attr('d', areaGen)
      .attr('fill', (d, idx) => colorOf(d.key, idx))
      .attr('opacity', 0.82)
      .style('cursor', 'pointer')
      .on('mouseenter', (event, d) => {
        tooltip.innerHTML = `<strong>${esc(labelOf(d.key))}</strong><br>Click to inspect area`;
        tooltip.hidden = false;
        tooltip.style.left = (event.clientX + 12) + 'px';
        tooltip.style.top = (event.clientY + 12) + 'px';
      })
      .on('mousemove', event => {
        tooltip.style.left = (event.clientX + 12) + 'px';
        tooltip.style.top = (event.clientY + 12) + 'px';
      })
      .on('mouseleave', () => { tooltip.hidden = true; })
      .on('click', (event, d) => {
        if (d.key !== 'rest') openSheet('a' + d.key);
      });

    // Cursor line
    svg.append('line')
      .attr('x1', x(cur)).attr('x2', x(cur))
      .attr('y1', m.t).attr('y2', h - m.b)
      .attr('stroke', colors.ink).attr('stroke-width', 1.5);

    // Click scrub
    svg.on('dblclick', (event) => {
      const [mx] = d3.pointer(event);
      const fi = Math.round(x.invert(mx));
      if (fi >= 0 && fi < nFrames) setMonth(fi, true);
    });

    // Axes
    if (streamMode === 'stacked') {
      const yAxis = d3.axisLeft(y).ticks(4).tickSizeOuter(0);
      svg.append('g').attr('transform', `translate(${m.l},0)`).call(yAxis)
        .call(g => g.selectAll('text').attr('fill', colors.muted).attr('font-size', 10))
        .call(g => g.selectAll('line,path').attr('stroke', colors.line));
    }

    const y0 = Math.ceil(D.first / 12), y1 = Math.floor(D.last / 12);
    for (let yr = y0; yr <= y1; yr++) {
      const fi = yr * 12 - D.first;
      if (fi < 0 || fi >= nFrames) continue;
      svg.append('text').attr('x', x(fi)).attr('y', h - 8).attr('text-anchor', 'middle')
        .attr('font-size', 10).attr('fill', colors.muted).text(yr);
    }

    // Legend chips below
    const leg = document.createElement('div');
    leg.className = 'chips';
    leg.style.marginTop = '8px';
    for (let idx = 0; idx < keys.length; idx++) {
      const k = keys[idx];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip';
      btn.dataset.evArea = k;
      const sw = document.createElement('i');
      sw.className = 'ev-swatch';
      sw.style.background = colorOf(k, idx);
      btn.appendChild(sw);
      btn.appendChild(document.createTextNode(labelOf(k)));
      leg.appendChild(btn);
    }
    leg.addEventListener('click', e => {
      const b = e.target.closest('[data-ev-area]');
      if (b && b.dataset.evArea !== 'rest') openSheet('a' + b.dataset.evArea);
    });
    box.appendChild(leg);
  }

  function renderCohorts(box, api) {
    const { D, cm, cur, colors, ymLabel, setMonth, tooltip } = api;
    const nFrames = D.frames.length;

    // For each person, record all frame indices they committed in
    const firstFrame = new Int32Array(D.people.length).fill(1e9);
    const activeByFrame = Array.from({ length: nFrames }, () => new Set());
    for (let j = 0; j < D.commits.length; j++) {
      const fi = cm[j] - D.first;
      const pid = D.commits[j][1];
      if (fi < 0 || fi >= nFrames) continue;
      activeByFrame[fi].add(pid);
      if (fi < firstFrame[pid]) firstFrame[pid] = fi;
    }

    const lastSeen = new Int32Array(D.people.length).fill(-1);
    const rows = [];
    for (let fi = 0; fi < nFrames; fi++) {
      let newcomers = 0, continuing = 0, returning = 0;
      for (const pid of activeByFrame[fi]) {
        if (firstFrame[pid] === fi) newcomers++;
        else if (lastSeen[pid] >= 0 && fi - lastSeen[pid] <= D.window) continuing++;
        else returning++;
        lastSeen[pid] = fi;
      }
      rows.push({ fi, newcomers, continuing, returning });
    }

    const w = Math.max(400, box.clientWidth || 520);
    const h = 220;
    const m = { t: 14, r: 12, b: 28, l: 36 };
    const stack = d3.stack().keys(['continuing', 'returning', 'newcomers'])(rows);
    const maxY = d3.max(rows, r => r.newcomers + r.continuing + r.returning) || 1;
    const x = d3.scaleBand().domain(d3.range(nFrames)).range([m.l, w - m.r]).padding(0.15);
    const y = d3.scaleLinear().domain([0, maxY]).range([h - m.b, m.t]);

    const cMap = {
      continuing: colors.person,
      returning: colors.review || '#1d5fd6',
      newcomers: colors.new,
    };

    const svg = d3.select(box).append('svg').attr('width', w).attr('height', h).style('display', 'block');

    for (const layer of stack) {
      svg.selectAll(`rect.l-${layer.key}`)
        .data(layer)
        .join('rect')
        .attr('x', d => x(d.data.fi))
        .attr('y', d => y(d[1]))
        .attr('width', Math.max(1.5, x.bandwidth()))
        .attr('height', d => Math.max(0, y(d[0]) - y(d[1])))
        .attr('fill', cMap[layer.key])
        .attr('opacity', d => d.data.fi <= cur ? 0.9 : 0.25)
        .style('cursor', 'pointer')
        .on('mouseenter', (event, d) => {
          const r = d.data;
          tooltip.innerHTML = `<strong>${ymLabel(D.first + r.fi)}</strong><br>Newcomers: ${r.newcomers}<br>Continuing: ${r.continuing}<br>Returning (after ${D.window}m+ gap): ${r.returning}`;
          tooltip.hidden = false;
          tooltip.style.left = (event.clientX + 12) + 'px';
          tooltip.style.top = (event.clientY + 12) + 'px';
        })
        .on('mouseleave', () => { tooltip.hidden = true; })
        .on('click', (event, d) => setMonth(d.data.fi, true));
    }

    // Current month marker
    const cx = (x(cur) ?? m.l) + x.bandwidth() / 2;
    svg.append('line').attr('x1', cx).attr('x2', cx).attr('y1', m.t).attr('y2', h - m.b)
      .attr('stroke', colors.ink).attr('stroke-width', 1.5);

    const yAxis = d3.axisLeft(y).ticks(4).tickSizeOuter(0);
    svg.append('g').attr('transform', `translate(${m.l},0)`).call(yAxis)
      .call(g => g.selectAll('text').attr('fill', colors.muted).attr('font-size', 10))
      .call(g => g.selectAll('line,path').attr('stroke', colors.line));

    const y0 = Math.ceil(D.first / 12), y1 = Math.floor(D.last / 12);
    for (let yr = y0; yr <= y1; yr++) {
      const fi = yr * 12 - D.first;
      if (fi < 0 || fi >= nFrames) continue;
      svg.append('text').attr('x', (x(fi) ?? m.l)).attr('y', h - 8)
        .attr('font-size', 10).attr('fill', colors.muted).text(yr);
    }

    const leg = document.createElement('div');
    leg.className = 'legend';
    leg.style.position = 'static';
    leg.style.marginTop = '8px';
    leg.innerHTML = `
      <span><i class="dot n"></i>newcomers</span>
      <span><i class="dot"></i>continuing</span>
      <span><i class="dot ret"></i>returning</span>
    `;
    box.appendChild(leg);
  }

  function renderCoverage(box, api) {
    const { D, view, dataMode, colors, esc, plural, openSheet } = api;
    const areaMap = dataMode === 'all' ? view.areaAll : view.area;
    const items = [...areaMap.values()]
      .filter(a => D.areas[a.id] !== 'Other')
      .map(a => ({ id: a.id, name: D.areas[a.id], people: a.people.size, commits: a.c }))
      .sort((a, b) => a.name.localeCompare(b.name)); // Alphabetical (no ranking!)

    if (!items.length) {
      box.innerHTML = '<div class="sub">No code area commits in this window.</div>';
      return;
    }

    const maxP = Math.max(1, ...items.map(x => x.people));
    const rowH = 26;
    const w = Math.max(340, box.clientWidth || 440);
    const h = items.length * rowH + 14;
    const labelW = 128;

    const svg = d3.select(box).append('svg').attr('width', w).attr('height', h).style('display', 'block');
    const x = d3.scaleLinear().domain([0, maxP]).range([0, Math.max(60, w - labelW - 76)]);

    items.forEach((it, idx) => {
      const y = idx * rowH + 6;
      const g = svg.append('g').style('cursor', 'pointer').on('click', () => openSheet('a' + it.id));

      g.append('text')
        .attr('x', labelW - 8).attr('y', y + 12)
        .attr('text-anchor', 'end').attr('font-size', 11)
        .attr('fill', colors.ink)
        .text(it.name.slice(0, 16));

      g.append('rect')
        .attr('x', labelW).attr('y', y + 2)
        .attr('width', Math.max(4, x(it.people)))
        .attr('height', 14)
        .attr('fill', it.people === 1 ? colors.muted : colors.person)
        .attr('opacity', it.people === 1 ? 0.55 : 0.88);

      g.append('text')
        .attr('x', labelW + x(it.people) + 6).attr('y', y + 12)
        .attr('font-size', 10.5).attr('fill', colors.muted)
        .text(`${plural(it.people, 'person', 'people')}`);
    });
  }

  return { render };
})();
