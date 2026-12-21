/* Fictional demo repository dataset for the Gitlore landing page: `northstar/compass`
   A realistic 42-month stub history (2023-07 to 2026-12) with 16 fictional contributors,
   7 code areas, 8 releases, shared-file collaboration edges, PR reviews, co-authors,
   and AI-extracted decisions with fictional source links. References no real project or person. */
window.GITLORE_DEMO = (() => {
  // Deterministic PRNG so the live demo is always smooth, rich, and reproducible
  let seed = 42019;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = arr => arr[Math.floor(rand() * arr.length)];

  const FIRST = 2023 * 12 + 6; // Jul 2023 (0-indexed month 6)
  const N_MONTHS = 42;         // Jul 2023 .. Dec 2026
  const LAST = FIRST + N_MONTHS - 1;
  const WINDOW = 6;

  const AREAS = ['sync', 'storage', 'protocol', 'cli', 'ui', 'tests', 'docs'];

  // Fictional contributors with realistic tenures and primary/secondary code areas
  const CAST = [
    { name: 'Maya Chen',       login: 'mayachen',   start: 0,  end: 41, areas: [0, 2, 5], rate: 5.2 },
    { name: 'Tomasz Nowak',    login: 'tnowak',     start: 0,  end: 41, areas: [1, 0, 5], rate: 4.8 },
    { name: 'Priya Nair',      login: 'priyanair',  start: 2,  end: 39, areas: [2, 0, 6], rate: 4.1 },
    { name: 'Lucas Weber',     login: 'lweber',     start: 4,  end: 26, areas: [3, 1, 5], rate: 3.4 },
    { name: 'Nadia Okafor',    login: 'nokafor',    start: 6,  end: 41, areas: [4, 3, 6], rate: 4.0 },
    { name: 'Kenji Sato',      login: 'ksato',      start: 9,  end: 41, areas: [1, 5, 0], rate: 3.8 },
    { name: 'Elena Popescu',   login: 'epopescu',   start: 12, end: 36, areas: [2, 5, 0], rate: 3.3 },
    { name: 'Samir Haddad',    login: 'shaddad',    start: 14, end: 41, areas: [4, 6, 3], rate: 3.1 },
    { name: 'Clara Lindqvist', login: 'clindqvist', start: 18, end: 41, areas: [0, 1, 2], rate: 3.9 },
    { name: 'Mateo Silva',     login: 'msilva',     start: 20, end: 32, areas: [3, 5, 6], rate: 2.5 },
    { name: 'Hanna Berg',      login: 'hberg',      start: 24, end: 41, areas: [1, 0, 5], rate: 3.2 },
    { name: 'Devon Brooks',    login: 'dbrooks',    start: 27, end: 41, areas: [4, 3, 5], rate: 2.9 },
    { name: 'Yuki Tanaka',     login: 'ytanaka',    start: 31, end: 41, areas: [2, 0, 5], rate: 3.1 },
    { name: 'Omar Farooq',     login: 'ofarooq',    start: 35, end: 41, areas: [6, 4, 3], rate: 2.6 },
    { name: 'Sora Kim',        login: 'skim',       start: 37, end: 41, areas: [0, 5, 2], rate: 2.8 },
    { name: 'Lina Morales',    login: 'lmorales',   start: 39, end: 41, areas: [1, 5, 6], rate: 2.4 },
  ];

  const FILES_BY_AREA = {
    0: ['sync/engine.rs', 'sync/merkle.rs', 'sync/scheduler.rs', 'sync/peer_state.rs'],
    1: ['storage/wal.rs', 'storage/snapshot.rs', 'storage/index.rs', 'storage/compaction.rs'],
    2: ['protocol/framing.rs', 'protocol/handshake.rs', 'protocol/codec.rs'],
    3: ['cli/main.rs', 'cli/status.rs', 'cli/daemon.rs'],
    4: ['ui/timeline.js', 'ui/graph.js', 'ui/inspector.js'],
    5: ['tests/sync_sim.rs', 'tests/crash_recovery.rs', 'tests/framing_v2.rs'],
    6: ['docs/architecture.md', 'docs/protocol.md', 'docs/self-hosting.md'],
  };

  const SUBJECTS = [
    'Reduce delta-sync memory footprint during catch-up',
    'Add WAL checkpointing before snapshot rotation',
    'Switch wire framing to length-prefixed v2 packets',
    'Handle reconnect backoff cleanly on flaky links',
    'Stream sync progress events to CLI status output',
    'Fix race condition when compacting tombstones',
    'Add deterministic simulation test for partition heal',
    'Document zero-config local startup and backup',
    'Split merkle diff calculation into bounded chunks',
    'Add keyboard shortcuts and pinning to timeline UI',
    'Validate peer handshake signatures before buffering',
    'Improve incremental index rebuild speed after restart',
  ];

  const ymToDate = (mIdx, day) => {
    const y = Math.floor(mIdx / 12);
    const mo = (mIdx % 12) + 1;
    return `${y}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  };

  // Generate chronological commits & file touches
  const rawCommits = [];
  for (let fi = 0; fi < N_MONTHS; fi++) {
    const mIdx = FIRST + fi;
    for (let pid = 0; pid < CAST.length; pid++) {
      const c = CAST[pid];
      if (fi < c.start || fi > c.end) continue;
      // Add occasional quiet month for returning-contributor cohort realism
      if (pid === 3 && fi >= 15 && fi <= 21) continue;
      if (pid === 6 && fi >= 23 && fi <= 29) continue;

      const count = Math.max(1, Math.round(c.rate * (0.55 + rand() * 0.9)));
      for (let k = 0; k < count; k++) {
        const day = 1 + Math.floor(rand() * 27);
        const primaryArea = rand() < 0.65 ? c.areas[0] : (rand() < 0.7 ? c.areas[1] : c.areas[2]);
        const secondArea = rand() < 0.35 ? c.areas[1] : null;
        const aList = secondArea !== null && secondArea !== primaryArea
          ? [primaryArea, secondArea].sort((a, b) => a - b)
          : [primaryArea];
        const files = [pick(FILES_BY_AREA[primaryArea])];
        if (secondArea !== null) files.push(pick(FILES_BY_AREA[secondArea]));
        const sha = Math.floor(rand() * 0xffffffff).toString(16).padStart(8, '0');
        rawCommits.push({
          date: ymToDate(mIdx, day),
          fi,
          mIdx,
          pid,
          areas: aList,
          files,
          sha,
          subj: pick(SUBJECTS),
        });
      }
    }
  }
  rawCommits.sort((a, b) => a.date.localeCompare(b.date));

  // Build people array
  const people = CAST.map((c, pid) => {
    const mine = rawCommits.filter(x => x.pid === pid);
    return {
      n: c.name,
      c: mine.length,
      f: mine[0].date,
      l: mine[mine.length - 1].date,
    };
  });

  const accounts = CAST.map(c => ({
    login: c.login,
    profile_url: `https://example.org/northstar/${c.login}`,
  }));

  const commits = rawCommits.map(c => [c.date, c.pid, c.areas, c.sha, c.subj]);

  // Build frames (shared-file edges, window degree, cumulative degree) + file table
  const filesTab = [];
  const fidx = new Map();
  const fid = f => {
    if (!fidx.has(f)) { fidx.set(f, filesTab.length); filesTab.push(f); }
    return fidx.get(f);
  };

  const byFrame = Array.from({ length: N_MONTHS }, () => []);
  for (const c of rawCommits) byFrame[c.fi].push(c);

  const frames = [];
  const partners = Array.from({ length: CAST.length }, () => new Set());
  for (let fi = 0; fi < N_MONTHS; fi++) {
    const touch = new Map(); // file -> Map(pid -> n)
    for (let k = Math.max(0, fi - WINDOW + 1); k <= fi; k++) {
      for (const c of byFrame[k]) {
        for (const f of c.files) {
          let m = touch.get(f);
          if (!m) touch.set(f, m = new Map());
          m.set(c.pid, (m.get(c.pid) || 0) + 1);
        }
      }
    }
    const pairW = new Map();
    const pairFiles = new Map();
    for (const [f, cnt] of touch.entries()) {
      const pids = [...cnt.keys()].sort((a, b) => a - b);
      if (pids.length < 2 || pids.length > 6) continue;
      for (let i = 0; i < pids.length; i++) {
        for (let j = i + 1; j < pids.length; j++) {
          const a = pids[i], b = pids[j], key = `${a}:${b}`;
          const w = Math.min(cnt.get(a), cnt.get(b));
          pairW.set(key, (pairW.get(key) || 0) + w);
          let pf = pairFiles.get(key);
          if (!pf) pairFiles.set(key, pf = new Map());
          pf.set(f, (pf.get(f) || 0) + w);
        }
      }
    }
    const per = new Map();
    const deg = new Map();
    for (const [key, w] of pairW.entries()) {
      if (w < 2) continue;
      const [a, b] = key.split(':').map(Number);
      deg.set(a, (deg.get(a) || 0) + 1);
      deg.set(b, (deg.get(b) || 0) + 1);
      partners[a].add(b); partners[b].add(a);
      if (!per.has(a)) per.set(a, []);
      if (!per.has(b)) per.set(b, []);
      per.get(a).push([w, a, b]);
      per.get(b).push([w, a, b]);
    }
    const keep = new Set();
    for (const lst of per.values()) {
      lst.sort((x, y) => y[0] - x[0]);
      for (const [, a, b] of lst.slice(0, 4)) keep.add(`${a}:${b}`);
    }
    const edges = [];
    for (const key of [...keep].sort()) {
      const [a, b] = key.split(':').map(Number);
      const pf = [...pairFiles.get(key).entries()].sort((x, y) => y[1] - x[1]);
      const topFiles = pf.slice(0, 2).map(([f]) => fid(f));
      edges.push([a, b, pairW.get(key), pf.length, topFiles]);
    }
    frames.push({
      e: edges,
      d: [...deg.entries()].sort((x, y) => x[0] - y[0]),
      cd: partners.map((s, p) => [p, s.size]).filter(([, n]) => n > 0),
    });
  }

  // Build PR review edges per frame (platform fact, separate from shared files)
  const REVIEW_PAIRS = [
    [0, 1], [1, 0], [0, 2], [2, 0], [4, 7], [7, 4], [1, 5], [5, 1],
    [0, 8], [8, 2], [5, 10], [10, 1], [4, 11], [2, 12], [0, 14], [1, 15], [7, 13],
  ];
  const reviewFrames = [];
  for (let fi = 0; fi < N_MONTHS; fi++) {
    const list = [];
    for (const [rev, auth] of REVIEW_PAIRS) {
      const rc = CAST[rev], ac = CAST[auth];
      if (fi >= Math.max(rc.start, ac.start) && fi <= Math.min(rc.end, ac.end)) {
        const cnt = 1 + ((fi + rev * 3 + auth) % 4);
        const prNum = 100 + fi * 9 + rev * 2 + auth;
        list.push([rev, auth, cnt, [`https://example.org/northstar/compass/pull/${prNum}`]]);
      }
    }
    reviewFrames.push(list);
  }

  // Releases across the 42-month arc
  const releases = [
    ['2023-10-15', 'v0.1.0'],
    ['2024-02-20', 'v0.2.0'],
    ['2024-07-08', 'v0.4.0'],
    ['2024-11-18', 'v0.6.0'],
    ['2025-04-12', 'v0.8.0'],
    ['2025-09-25', 'v1.0.0'],
    ['2026-03-14', 'v1.2.0'],
    ['2026-10-28', 'v1.4.0'],
  ];

  // Fictional AI-extracted decisions with mandatory source links
  const threads = [
    {
      id: 'pr:418', kind: 'pr', number: 418,
      title: 'Switch wire transport to length-prefixed framing v2',
      url: 'https://example.org/northstar/compass/pull/418',
      author_login: 'ytanaka', author_pid: 12,
      closed_at: '2026-11-19T14:22:00Z', month: FIRST + 40,
      participant_pids: [12, 0, 8, 2], participant_logins: ['ytanaka', 'mayachen', 'clindqvist', 'priyanair'],
      areas: [2, 0],
      decision: {
        has_decision: true,
        summary: 'Adopted framing v2 as the default transport protocol while keeping read-only v1 fallback through v1.5.',
        decided_by: [{ login: 'mayachen', pid: 0, name: 'Maya Chen' }, { login: 'clindqvist', pid: 8, name: 'Clara Lindqvist' }],
        disagreed_by: [],
        sources: [
          { comment_id: 'ic_8401', url: 'https://example.org/northstar/compass/pull/418#issuecomment-8401', author: 'mayachen', created_at: '2026-11-18T11:10:00Z' },
          { comment_id: 'rev_2219', url: 'https://example.org/northstar/compass/pull/418#pullrequestreview-2219', author: 'clindqvist', created_at: '2026-11-19T09:05:00Z' },
        ],
      },
    },
    {
      id: 'issue:404', kind: 'issue', number: 404,
      title: 'Keep snapshots immutable instead of overwriting in place',
      url: 'https://example.org/northstar/compass/issues/404',
      author_login: 'hberg', author_pid: 10,
      closed_at: '2026-10-08T17:04:00Z', month: FIRST + 39,
      participant_pids: [10, 1, 5, 15], participant_logins: ['hberg', 'tnowak', 'ksato', 'lmorales'],
      areas: [1],
      decision: {
        has_decision: true,
        summary: 'Each sync run writes an immutable gzipped snapshot atomically via temp-file rename rather than mutating previous snapshots.',
        decided_by: [{ login: 'tnowak', pid: 1, name: 'Tomasz Nowak' }, { login: 'ksato', pid: 5, name: 'Kenji Sato' }],
        disagreed_by: [{ login: 'hberg', pid: 10, name: 'Hanna Berg' }],
        sources: [
          { comment_id: 'ic_7912', url: 'https://example.org/northstar/compass/issues/404#issuecomment-7912', author: 'tnowak', created_at: '2026-10-07T16:40:00Z' },
          { comment_id: 'ic_7930', url: 'https://example.org/northstar/compass/issues/404#issuecomment-7930', author: 'hberg', created_at: '2026-10-08T10:12:00Z' },
        ],
      },
    },
    {
      id: 'pr:389', kind: 'pr', number: 389,
      title: 'Bound merkle diff chunks to 4 MB per sync round',
      url: 'https://example.org/northstar/compass/pull/389',
      author_login: 'skim', author_pid: 14,
      closed_at: '2026-09-14T09:30:00Z', month: FIRST + 38,
      participant_pids: [14, 0, 8], participant_logins: ['skim', 'mayachen', 'clindqvist'],
      areas: [0, 5],
      decision: {
        has_decision: true,
        summary: 'Capped per-round merkle diff payloads at 4 MB so low-memory peers can sync large histories without OOM.',
        decided_by: [{ login: 'mayachen', pid: 0, name: 'Maya Chen' }, { login: 'skim', pid: 14, name: 'Sora Kim' }],
        disagreed_by: [],
        sources: [
          { comment_id: 'ic_7510', url: 'https://example.org/northstar/compass/pull/389#issuecomment-7510', author: 'mayachen', created_at: '2026-09-13T18:22:00Z' },
        ],
      },
    },
    {
      id: 'issue:371', kind: 'issue', number: 371,
      title: 'Drop bundler from web inspector and ship plain ES modules',
      url: 'https://example.org/northstar/compass/issues/371',
      author_login: 'nokafor', author_pid: 4,
      closed_at: '2026-08-03T12:15:00Z', month: FIRST + 37,
      participant_pids: [4, 7, 11, 13], participant_logins: ['nokafor', 'shaddad', 'dbrooks', 'ofarooq'],
      areas: [4, 6],
      decision: {
        has_decision: true,
        summary: 'Removed the frontend build step in favor of static HTML, CSS, and plain JS so self-hosters need no Node toolchain.',
        decided_by: [{ login: 'nokafor', pid: 4, name: 'Nadia Okafor' }, { login: 'shaddad', pid: 7, name: 'Samir Haddad' }],
        disagreed_by: [],
        sources: [
          { comment_id: 'ic_7102', url: 'https://example.org/northstar/compass/issues/371#issuecomment-7102', author: 'nokafor', created_at: '2026-08-02T15:00:00Z' },
          { comment_id: 'ic_7115', url: 'https://example.org/northstar/compass/issues/371#issuecomment-7115', author: 'shaddad', created_at: '2026-08-03T09:44:00Z' },
        ],
      },
    },
    {
      id: 'pr:340', kind: 'pr', number: 340,
      title: 'Enable SQLite WAL mode and explicit numbered migrations',
      url: 'https://example.org/northstar/compass/pull/340',
      author_login: 'ksato', author_pid: 5,
      closed_at: '2026-03-04T16:45:00Z', month: FIRST + 32,
      participant_pids: [5, 1, 10], participant_logins: ['ksato', 'tnowak', 'hberg'],
      areas: [1, 5],
      decision: {
        has_decision: true,
        summary: 'Standardized on SQLite WAL mode with numbered SQL migration files and no ORM so backups are a single folder copy.',
        decided_by: [{ login: 'tnowak', pid: 1, name: 'Tomasz Nowak' }, { login: 'ksato', pid: 5, name: 'Kenji Sato' }],
        disagreed_by: [],
        sources: [
          { comment_id: 'rev_1804', url: 'https://example.org/northstar/compass/pull/340#pullrequestreview-1804', author: 'tnowak', created_at: '2026-03-04T14:20:00Z' },
        ],
      },
    },
    {
      id: 'issue:275', kind: 'issue', number: 275,
      title: 'Freeze v1.0 wire format and commit to semantic release tags',
      url: 'https://example.org/northstar/compass/issues/275',
      author_login: 'priyanair', author_pid: 2,
      closed_at: '2025-09-12T10:00:00Z', month: FIRST + 26,
      participant_pids: [2, 0, 1, 6, 8], participant_logins: ['priyanair', 'mayachen', 'tnowak', 'epopescu', 'clindqvist'],
      areas: [2, 6],
      decision: {
        has_decision: true,
        summary: 'Froze the v1.0 wire schema and required major-version checks before clients load newer snapshots.',
        decided_by: [{ login: 'priyanair', pid: 2, name: 'Priya Nair' }, { login: 'mayachen', pid: 0, name: 'Maya Chen' }],
        disagreed_by: [],
        sources: [
          { comment_id: 'ic_5210', url: 'https://example.org/northstar/compass/issues/275#issuecomment-5210', author: 'priyanair', created_at: '2025-09-11T19:15:00Z' },
        ],
      },
    },
  ];

  return {
    meta: {
      schema_version: '1.0',
      type: 'ai',
      period: { from: '2023-07', to: '2026-12' },
      note: 'Fictional stub repository generated for live feature demonstration.',
    },
    repo: 'northstar/compass',
    start: N_MONTHS - 1,
    window: WINDOW,
    first: FIRST,
    last: LAST,
    people,
    accounts,
    areas: AREAS,
    commits,
    frames,
    files: filesTab,
    releases,
    reviews: { frames: reviewFrames },
    threads,
  };
})();
