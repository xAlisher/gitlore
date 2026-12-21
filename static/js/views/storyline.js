/* Storyline View: 2D time-flow collaboration ribbons across code-area swimlanes.
   Inspired by "Software Evolution Storylines" — each contributor is a smooth horizontal path
   through time; contributors active in the same code area run together in that swimlane. */
window.GitloreStoryline = (() => {
  let maxPeople = 24;

  function render(container, api) {
    const { D, cm, cur, view, sel, pinned, dataMode, colors, esc, ymLabel, shortName, openSheet, setMonth, tooltip } = api;
    const nFrames = D.frames.length;
    if (!nFrames) {
      container.innerHTML = '<div class="dash-pad"><div class="dash-card">Not enough timeline frames for Storyline view.</div></div>';
      return;
    }

    // Pick top active code areas (excluding Other if enough named areas exist)
    const areaCounts = new Map();
    for (const c of D.commits) {
      for (const a of c[2]) areaCounts.set(a, (areaCounts.get(a) || 0) + 1);
    }
    const lanes = [...areaCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 9)
      .map(([aid]) => aid);
    const laneIdx = new Map(lanes.map((aid, idx) => [aid, idx]));
    const fallbackLane = lanes.length - 1;

    // Pick contributors to trace: prioritize active contributors in current window + selected/pinned, up to maxPeople
    const picked = new Set();
    if (sel && sel[0] === 'p') picked.add(+sel.slice(1));
    if (pinned && pinned[0] === 'p') picked.add(+pinned.slice(1));
    for (const p of view.per.values()) {
      if (picked.size >= maxPeople) break;
      picked.add(p.id);
    }
    for (let pid = 0; pid < D.people.length && picked.size < maxPeople; pid++) {
      picked.add(pid);
    }
    const personIds = [...picked].sort((a, b) => D.people[a].f.localeCompare(D.people[b].f));

    // Per-person monthly primary area
    const perMonthArea = new Map(); // pid -> Map(frameIdx -> { area, commits })
    for (const pid of personIds) perMonthArea.set(pid, new Map());

    for (let j = 0; j < D.commits.length; j++) {
      const c = D.commits[j];
      const pid = c[1];
      const map = perMonthArea.get(pid);
      if (!map) continue;
      const fi = cm[j] - D.first;
      if (fi < 0 || fi >= nFrames) continue;
      let rec = map.get(fi);
      if (!rec) map.set(fi, rec = { counts: new Map(), total: 0 });
      rec.total++;
      for (const a of c[2]) {
        const la = laneIdx.has(a) ? a : lanes[fallbackLane];
        rec.counts.set(la, (rec.counts.get(la) || 0) + 1);
      }
    }

    // Build month-by-month lane occupancy so people in the same lane braid neatly without overlap
    const laneSlots = Array.from({ length: nFrames }, () => new Map()); // fi -> lane -> [pids]
    const personPos = new Map(); // pid -> [{ fi, lane, slot, total }]

    for (const pid of personIds) {
      const map = perMonthArea.get(pid);
      for (const [fi, rec] of map.entries()) {
        let bestArea = lanes[fallbackLane], bestC = -1;
        for (const [a, cnt] of rec.counts.entries()) {
          if (cnt > bestC) { bestC = cnt; bestArea = a; }
        }
        const l = laneIdx.get(bestArea) ?? fallbackLane;
        const mMap = laneSlots[fi];
        if (!mMap.has(l)) mMap.set(l, []);
        mMap.get(l).push(pid);
      }
    }

    const laneHeight = 64;
    const padTop = 34, padBottom = 36, padLeft = 148, padRight = 150;
    const innerW = Math.max(760, nFrames * 16);
    const svgW = padLeft + innerW + padRight;
    const svgH = padTop + lanes.length * laneHeight + padBottom;

    const xScale = d3.scaleLinear().domain([0, Math.max(1, nFrames - 1)]).range([padLeft, padLeft + innerW]);

    for (const pid of personIds) {
      const map = perMonthArea.get(pid);
      const pts = [];
      for (const [fi, rec] of [...map.entries()].sort((a, b) => a[0] - b[0])) {
        let bestArea = lanes[fallbackLane], bestC = -1;
        for (const [a, cnt] of rec.counts.entries()) {
          if (cnt > bestC) { bestC = cnt; bestArea = a; }
        }
        const l = laneIdx.get(bestArea) ?? fallbackLane;
        const crowd = laneSlots[fi].get(l) || [pid];
        const idxInCrowd = crowd.indexOf(pid);
        const spread = Math.min(laneHeight - 16, Math.max(12, crowd.length * 7));
        const offset = crowd.length === 1 ? 0 : ((idxInCrowd / (crowd.length - 1)) - 0.5) * spread;
        const y = padTop + l * laneHeight + laneHeight / 2 + offset;
        pts.push({ fi, x: xScale(fi), y, lane: l, total: rec.total });
      }
      if (pts.length) personPos.set(pid, pts);
    }

    container.innerHTML = `
      <div class="dash-pad">
        <div class="dash-bar">
          <div>
            <h2 class="dash-title">Storyline View · Contributors Across Code Areas Over Time</h2>
            <p class="dash-sub">Each ribbon follows one contributor through their primary code area each month. Ribbons braid together when people work in the same area. Click any ribbon to inspect, or click the timeline to scrub.</p>
          </div>
          <div class="seg">
            <span>Shown</span>
            <button type="button" data-sl-max="16" aria-pressed="${maxPeople === 16}">16</button>
            <button type="button" data-sl-max="24" aria-pressed="${maxPeople === 24}">24</button>
            <button type="button" data-sl-max="40" aria-pressed="${maxPeople === 40}">40</button>
          </div>
        </div>
        <div class="dash-card">
          <div class="chart-box" id="storylineBox"></div>
        </div>
      </div>
    `;

    for (const b of container.querySelectorAll('[data-sl-max]')) {
      b.onclick = () => { maxPeople = +b.dataset.slMax; render(container, api); };
    }

    const box = container.querySelector('#storylineBox');
    const svg = d3.select(box).append('svg')
      .attr('width', svgW)
      .attr('height', svgH)
      .style('display', 'block');

    // Active window band
    const winStart = dataMode === 'all' ? 0 : Math.max(0, cur - D.window + 1);
    const x0 = xScale(winStart), x1 = xScale(cur);
    svg.append('rect')
      .attr('x', Math.min(x0, x1) - 4)
      .attr('y', padTop - 8)
      .attr('width', Math.max(8, Math.abs(x1 - x0) + 8))
      .attr('height', lanes.length * laneHeight + 16)
      .attr('fill', colors.new)
      .attr('opacity', 0.08);

    // Swimlane bands & labels
    lanes.forEach((aid, idx) => {
      const yTop = padTop + idx * laneHeight;
      svg.append('rect')
        .attr('x', padLeft)
        .attr('y', yTop)
        .attr('width', innerW)
        .attr('height', laneHeight)
        .attr('fill', idx % 2 === 0 ? 'transparent' : colors['surface-alt'] || colors.bg)
        .attr('opacity', 0.55);

      svg.append('line')
        .attr('x1', padLeft).attr('x2', padLeft + innerW)
        .attr('y1', yTop + laneHeight).attr('y2', yTop + laneHeight)
        .attr('stroke', colors.line).attr('stroke-width', 1);

      const isAreaSel = sel === 'a' + aid;
      svg.append('text')
        .attr('x', padLeft - 10)
        .attr('y', yTop + laneHeight / 2)
        .attr('text-anchor', 'end')
        .attr('dominant-baseline', 'middle')
        .attr('font-size', 11)
        .attr('font-weight', isAreaSel ? 700 : 400)
        .attr('fill', isAreaSel ? colors.ink : colors.muted)
        .style('cursor', 'pointer')
        .text(D.areas[aid].toUpperCase().slice(0, 18))
        .on('click', () => openSheet('a' + aid));
    });

    // Release markers
    for (const r of D.releases) {
      const fi = api.ym(r[0]) - D.first;
      if (fi < 0 || fi >= nFrames) continue;
      const rx = xScale(fi);
      svg.append('line')
        .attr('x1', rx).attr('x2', rx)
        .attr('y1', padTop - 6).attr('y2', padTop + lanes.length * laneHeight)
        .attr('stroke', colors.line)
        .attr('stroke-dasharray', '2,3');
    }

    // Current month cursor line
    const curX = xScale(cur);
    svg.append('line')
      .attr('x1', curX).attr('x2', curX)
      .attr('y1', padTop - 10).attr('y2', padTop + lanes.length * laneHeight + 6)
      .attr('stroke', colors.ink)
      .attr('stroke-width', 1.5);

    svg.append('text')
      .attr('x', curX)
      .attr('y', padTop - 15)
      .attr('text-anchor', 'middle')
      .attr('font-size', 10)
      .attr('fill', colors.ink)
      .text(ymLabel(D.first + cur));

    // Clickable scrubbing overlay behind ribbons
    svg.append('rect')
      .attr('x', padLeft).attr('y', padTop)
      .attr('width', innerW).attr('height', lanes.length * laneHeight)
      .attr('fill', 'transparent')
      .style('cursor', 'crosshair')
      .on('click', (event) => {
        const [mx] = d3.pointer(event);
        const fi = Math.round(xScale.invert(mx));
        if (fi >= 0 && fi < nFrames) setMonth(fi, true);
      });

    // Contributor ribbons
    const curve = d3.line().x(d => d.x).y(d => d.y).curve(d3.curveMonotoneX);
    const palette = d3.schemeTableau10;

    // Pre-compute non-overlapping end-label Y positions per approximate x-bucket
    const endLabels = [];
    for (const [pid, pts] of personPos.entries()) {
      const lastPt = pts[pts.length - 1];
      endLabels.push({ pid, x: lastPt.x, y: lastPt.y, ly: lastPt.y });
    }
    endLabels.sort((a, b) => a.x - b.x || a.y - b.y);
    for (let i = 0; i < endLabels.length; i++) {
      for (let j = 0; j < i; j++) {
        if (Math.abs(endLabels[i].x - endLabels[j].x) < 95 && Math.abs(endLabels[i].ly - endLabels[j].ly) < 12) {
          endLabels[i].ly = endLabels[j].ly + 12;
        }
      }
    }
    const labelYByPid = new Map(endLabels.map(e => [e.pid, e.ly]));

    for (const [pid, pts] of personPos.entries()) {
      const id = 'p' + pid;
      const isSelected = sel === id || pinned === id;
      const isNew = view.per.get(pid)?.isNew;
      const dimmed = sel && sel[0] === 'p' && !isSelected;
      const strokeColor = isSelected ? colors.ink : isNew ? colors.new : palette[pid % palette.length];

      // Split into contiguous segments (gap <= 3 months = solid, wider gap = thin dashed bridge)
      const segs = [];
      let curSeg = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        if (pts[i].fi - pts[i - 1].fi <= 3) {
          curSeg.push(pts[i]);
        } else {
          segs.push(curSeg);
          // dashed bridge
          svg.append('path')
            .attr('d', curve([pts[i - 1], pts[i]]))
            .attr('fill', 'none')
            .attr('stroke', strokeColor)
            .attr('stroke-width', 1)
            .attr('stroke-dasharray', '3,4')
            .attr('opacity', dimmed ? 0.08 : 0.3);
          curSeg = [pts[i]];
        }
      }
      segs.push(curSeg);

      const g = svg.append('g').style('cursor', 'pointer');
      for (const seg of segs) {
        if (seg.length === 1) {
          g.append('circle')
            .attr('cx', seg[0].x).attr('cy', seg[0].y)
            .attr('r', isSelected ? 4 : 2.6)
            .attr('fill', strokeColor)
            .attr('opacity', dimmed ? 0.14 : 0.85);
        } else {
          g.append('path')
            .attr('d', curve(seg))
            .attr('fill', 'none')
            .attr('stroke', strokeColor)
            .attr('stroke-width', isSelected ? 3.2 : 1.8)
            .attr('opacity', dimmed ? 0.14 : 0.85);
        }
      }

      // Label at last point (de-collided)
      const lastPt = pts[pts.length - 1];
      const ly = Math.min(svgH - 14, labelYByPid.get(pid) ?? lastPt.y);
      g.append('text')
        .attr('x', lastPt.x + 6)
        .attr('y', ly)
        .attr('dominant-baseline', 'middle')
        .attr('font-size', isSelected ? 11 : 10)
        .attr('font-weight', isSelected ? 700 : 400)
        .attr('fill', isSelected ? colors.ink : colors.muted)
        .attr('opacity', dimmed ? 0.2 : 0.95)
        .text(shortName(D.people[pid].n));

      g.on('mouseenter', (event) => {
        tooltip.innerHTML = `<strong>${esc(D.people[pid].n)}</strong><br>${Number(D.people[pid].c)} commits (${esc(D.people[pid].f)} – ${esc(D.people[pid].l)})`;
        tooltip.hidden = false;
        tooltip.style.left = (event.clientX + 12) + 'px';
        tooltip.style.top = (event.clientY + 12) + 'px';
      }).on('mousemove', (event) => {
        tooltip.style.left = (event.clientX + 12) + 'px';
        tooltip.style.top = (event.clientY + 12) + 'px';
      }).on('mouseleave', () => {
        tooltip.hidden = true;
      }).on('click', (event) => {
        event.stopPropagation();
        openSheet(id);
      });
    }

    // Bottom year axis
    const y0 = Math.ceil(D.first / 12), y1 = Math.floor(D.last / 12);
    for (let y = y0; y <= y1; y++) {
      const fi = y * 12 - D.first;
      if (fi < 0 || fi >= nFrames) continue;
      svg.append('text')
        .attr('x', xScale(fi))
        .attr('y', padTop + lanes.length * laneHeight + 20)
        .attr('text-anchor', 'middle')
        .attr('font-size', 10.5)
        .attr('fill', colors.muted)
        .text(y);
    }
  }

  return { render };
})();
