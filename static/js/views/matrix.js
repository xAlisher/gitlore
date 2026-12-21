/* Collaboration Matrix:
   Toggle between:
   1) People x Code Areas (who worked in which areas in the selected scope)
   2) People x People (shared files & PR reviews in the selected window, grouped by primary area — not ranked) */
window.GitloreMatrix = (() => {
  let matrixMode = 'pa'; // 'pa' (People x Areas) or 'pp' (People x People)

  function render(container, api) {
    const { D, view, dataMode, colors, esc, ymLabel, plural, shortName, openSheet, tooltip } = api;
    const all = dataMode === 'all';

    container.innerHTML = `
      <div class="dash-pad">
        <div class="dash-bar">
          <div>
            <h2 class="dash-title">Collaboration Matrix · ${matrixMode === 'pa' ? 'Contributors × Code Areas' : 'Contributors × Contributors'}</h2>
            <p class="dash-sub">Grouped by primary code area (not ranked). Scope: ${esc(ymLabel(all ? D.first : view.w0))} – ${esc(ymLabel(view.m))}. Click any cell to inspect.</p>
          </div>
          <div class="seg">
            <span>Matrix</span>
            <button type="button" data-mx-mode="pa" aria-pressed="${matrixMode === 'pa'}">People × Areas</button>
            <button type="button" data-mx-mode="pp" aria-pressed="${matrixMode === 'pp'}">People × People</button>
          </div>
        </div>
        <div class="dash-card">
          <div class="matrix-wrap" id="matrixBox"></div>
        </div>
      </div>
    `;

    for (const b of container.querySelectorAll('[data-mx-mode]')) {
      b.onclick = () => { matrixMode = b.dataset.mxMode; render(container, api); };
    }

    const box = container.querySelector('#matrixBox');
    if (matrixMode === 'pa') renderPeopleAreas(box, api);
    else renderPeoplePeople(box, api);
  }

  function orderedPeople(D, view, all, limit) {
    const src = all ? [...view.hist.values()] : [...view.per.values()];
    // Group by primary code area, then alphabetically by name (keeps teams together without ranking)
    return src
      .map(p => {
        const topArea = (p.top && p.top[0]) ? p.top[0][0] : (p.order && p.order[0]) ? p.order[0][0] : 9999;
        return { p, topArea, name: D.people[p.id].n };
      })
      .sort((a, b) => a.topArea - b.topArea || a.name.localeCompare(b.name))
      .slice(0, limit)
      .map(x => x.p);
  }

  function renderPeopleAreas(box, api) {
    const { D, view, dataMode, colors, esc, plural, shortName, openSheet, tooltip } = api;
    const all = dataMode === 'all';
    const ppl = orderedPeople(D, view, all, 40);
    const areaMap = all ? view.areaAll : view.area;
    const areaIds = [...areaMap.keys()].sort((a, b) => D.areas[a].localeCompare(D.areas[b]));

    if (!ppl.length || !areaIds.length) {
      box.innerHTML = '<div class="sub">No activity in this window.</div>';
      return;
    }

    const cell = 24, padLeft = 140, padTop = 96;
    const w = padLeft + areaIds.length * cell + 20;
    const h = padTop + ppl.length * cell + 20;

    let maxC = 1;
    for (const p of ppl) for (const c of p.areas.values()) if (c > maxC) maxC = c;

    const svg = d3.select(box).append('svg').attr('width', w).attr('height', h).style('display', 'block');

    // Column headers (areas)
    areaIds.forEach((aid, ci) => {
      const x = padLeft + ci * cell + cell / 2;
      svg.append('text')
        .attr('transform', `translate(${x},${padTop - 8}) rotate(-45)`)
        .attr('text-anchor', 'start')
        .attr('font-size', 10.5)
        .attr('fill', colors.muted)
        .style('cursor', 'pointer')
        .text(D.areas[aid].slice(0, 16))
        .on('click', () => openSheet('a' + aid));
    });

    // Rows (people)
    ppl.forEach((p, ri) => {
      const y = padTop + ri * cell;
      const isNew = view.per.get(p.id)?.isNew;

      svg.append('text')
        .attr('x', padLeft - 8).attr('y', y + cell / 2)
        .attr('text-anchor', 'end').attr('dominant-baseline', 'middle')
        .attr('font-size', 11)
        .attr('fill', isNew ? colors.new : colors.ink)
        .style('cursor', 'pointer')
        .text(shortName(D.people[p.id].n))
        .on('click', () => openSheet('p' + p.id));

      areaIds.forEach((aid, ci) => {
        const cnt = p.areas.get(aid) || 0;
        const x = padLeft + ci * cell;
        svg.append('rect')
          .attr('x', x + 1).attr('y', y + 1)
          .attr('width', cell - 2).attr('height', cell - 2)
          .attr('fill', cnt ? (isNew ? colors.new : colors.person) : 'transparent')
          .attr('opacity', cnt ? (0.2 + 0.8 * Math.sqrt(cnt / maxC)) : 1)
          .attr('stroke', colors.line)
          .attr('stroke-width', 0.5)
          .style('cursor', cnt ? 'pointer' : 'default')
          .on('mouseenter', (event) => {
            if (!cnt) return;
            tooltip.innerHTML = `<strong>${esc(D.people[p.id].n)}</strong> × <strong>${esc(D.areas[aid])}</strong><br>${plural(cnt, 'commit', 'commits')}`;
            tooltip.hidden = false;
            tooltip.style.left = (event.clientX + 12) + 'px';
            tooltip.style.top = (event.clientY + 12) + 'px';
          })
          .on('mouseleave', () => { tooltip.hidden = true; })
          .on('click', () => {
            if (cnt) openSheet('p' + p.id);
          });
      });
    });
  }

  function renderPeoplePeople(box, api) {
    const { D, view, colors, esc, plural, shortName, openSheet, tooltip } = api;
    // Focus on active people who have at least one shared-file or review link in the window
    const linkedSet = new Set();
    const pairFile = new Map();
    const pairRev = new Map();

    for (const e of view.edges) {
      linkedSet.add(e[0]); linkedSet.add(e[1]);
      pairFile.set(`${e[0]}:${e[1]}`, e);
      pairFile.set(`${e[1]}:${e[0]}`, e);
    }
    for (const r of view.reviewEdges) {
      linkedSet.add(r[0]); linkedSet.add(r[1]);
      const k = `${r[0]}:${r[1]}`;
      pairRev.set(k, (pairRev.get(k) || 0) + r[2]);
    }

    const ppl = orderedPeople(D, view, false, 34).filter(p => linkedSet.has(p.id));
    if (ppl.length < 2) {
      box.innerHTML = '<div class="sub">No shared-file or review links between contributors in this 6-month window.</div>';
      return;
    }

    const cell = 22, padLeft = 135, padTop = 122, padRight = 92;
    const w = padLeft + ppl.length * cell + padRight;
    const h = padTop + ppl.length * cell + 20;
    const maxW = Math.max(1, ...view.edges.map(e => e[3]));

    const svg = d3.select(box).append('svg').attr('width', w).attr('height', h).style('display', 'block');

    ppl.forEach((p, i) => {
      const x = padLeft + i * cell + cell / 2;
      svg.append('text')
        .attr('transform', `translate(${x},${padTop - 8}) rotate(-50)`)
        .attr('text-anchor', 'start').attr('font-size', 10)
        .attr('fill', colors.muted)
        .style('cursor', 'pointer')
        .text(shortName(D.people[p.id].n))
        .on('click', () => openSheet('p' + p.id));

      const y = padTop + i * cell;
      svg.append('text')
        .attr('x', padLeft - 8).attr('y', y + cell / 2)
        .attr('text-anchor', 'end').attr('dominant-baseline', 'middle')
        .attr('font-size', 10.5)
        .attr('fill', p.isNew ? colors.new : colors.ink)
        .style('cursor', 'pointer')
        .text(shortName(D.people[p.id].n))
        .on('click', () => openSheet('p' + p.id));

      ppl.forEach((q, j) => {
        const cx = padLeft + j * cell;
        if (i === j) {
          svg.append('rect')
            .attr('x', cx + 1).attr('y', y + 1)
            .attr('width', cell - 2).attr('height', cell - 2)
            .attr('fill', colors.line).attr('opacity', 0.35);
          return;
        }
        const fe = pairFile.get(`${p.id}:${q.id}`);
        const rv = pairRev.get(`${p.id}:${q.id}`) || 0;
        const hasAny = Boolean(fe || rv);

        const g = svg.append('g').style('cursor', hasAny ? 'pointer' : 'default');
        g.append('rect')
          .attr('x', cx + 1).attr('y', y + 1)
          .attr('width', cell - 2).attr('height', cell - 2)
          .attr('fill', fe ? colors.person : 'transparent')
          .attr('opacity', fe ? (0.2 + 0.75 * Math.sqrt(fe[3] / maxW)) : 1)
          .attr('stroke', colors.line)
          .attr('stroke-width', 0.5);

        // Distinct review indicator dot (blue) when p reviewed q's PRs
        if (rv > 0) {
          g.append('circle')
            .attr('cx', cx + cell / 2).attr('cy', y + cell / 2)
            .attr('r', Math.min(6, 2.5 + Math.sqrt(rv)))
            .attr('fill', colors.review || '#1d5fd6');
        }

        if (hasAny) {
          g.on('mouseenter', (event) => {
            const bits = [`<strong>${esc(D.people[p.id].n)}</strong> ↔ <strong>${esc(D.people[q.id].n)}</strong>`];
            if (fe) bits.push(`${plural(fe[3], 'shared file', 'shared files')} (e.g. ${esc(D.files[fe[4][0]])})`);
            if (rv) bits.push(`${esc(shortName(D.people[p.id].n))} reviewed ${plural(rv, 'PR', 'PRs')} by ${esc(shortName(D.people[q.id].n))}`);
            tooltip.innerHTML = bits.join('<br>');
            tooltip.hidden = false;
            tooltip.style.left = (event.clientX + 12) + 'px';
            tooltip.style.top = (event.clientY + 12) + 'px';
          }).on('mouseleave', () => {
            tooltip.hidden = true;
          }).on('click', () => {
            openSheet('p' + p.id);
          });
        }
      });
    });
  }

  return { render };
})();
