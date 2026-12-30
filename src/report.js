import { hardwareView } from './hardware.js';
import { readFileSync } from 'node:fs';
import { duration } from './audit.js';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const esc = (x) =>
  String(x ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
  );
const fmtDate = (value) =>
  new Date(value).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
const metric = (title, value, note) =>
  `<div class="metric"><span>${title}</span><strong>${value}</strong><small>${note}</small></div>`;
const usd = (x) => '$' + x.toFixed(2);
const changes = (report) =>
  report.reviewed === false
    ? 'Workflow YAML was not provided for this offline audit'
    : report.changes.length
      ? report.changes.join(' · ')
      : 'No automatic edits suggested';

export function terminal(report) {
  const { repo, workflow, stats: s, findings, groups, fallback: f, warnings } = report;
  const lines = [
    'Cheaper CI   ' + repo + ' / ' + workflow + (report.demo ? '   [sample data]' : ''),
    '',
    s.count +
      ' PR runs   ' +
      s.successes +
      ' green   ' +
      s.failures +
      ' failed   ' +
      s.cancelled +
      ' cancelled',
    'Time to green   median ' + duration(s.medianSeconds) + '   p90 ' + duration(s.p90Seconds),
    'Runner time     total ' +
      duration(s.runnerSeconds) +
      '   cancelled ' +
      duration(s.cancelledSeconds) +
      (s.estimatedUsd == null ? '' : '   estimated ' + usd(s.estimatedUsd)),
    '',
    'Most compute on green runs',
  ];
  for (const g of groups.slice(0, 5))
    lines.push(
      String(g.share + '%').padStart(7) + '   ' + duration(g.runnerSeconds).padStart(8) + '   ' + g.name,
    );
  if (f.count)
    lines.push(
      '',
      'Unmapped changes   ' +
        duration(f.medianSeconds) +
        ' median vs ' +
        duration(f.otherMedianSeconds) +
        ' for other green runs.',
    );
  if (findings.length)
    lines.push(
      '',
      'Recommendations',
      ...findings.map((v, i) => i + 1 + '. ' + v.title + '\n   ' + v.detail),
    );
  lines.push('', changes(report));
  if (report.changes.length) lines.push('Review the diff with --patch <file>.');
  if (report.prUrl) lines.push('Draft PR  ' + report.prUrl);
  for (const w of warnings) lines.push('Note  ' + w);
  return lines.join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}

function link(report, id, text) {
  if (report.demo || !/^[\w.-]+\/[\w.-]+$/.test(report.repo) || !/^\d+$/.test(id)) return esc(text);
  return `<a target="_blank" rel="noreferrer" href="https://github.com/${esc(report.repo)}/actions/runs/${id}">${esc(text)} ↗</a>`;
}

function chart(report) {
  const runs = report.runs.filter((r) => r.conclusion === 'success');
  if (!runs.length) return '<p>No green runs to chart.</p>';
  const unit = Math.max(1, Math.ceil(Math.max(...runs.map((r) => r.wallSeconds)) / 180));
  const height = unit * 180;
  const bars = runs
    .map((r, i) => {
      const tip = '#' + r.id + ' · ' + duration(r.wallSeconds) + (r.fallback ? ' · Unmapped file' : '');
      return `<button class="bar${r.fallback ? ' amber' : ''}" data-run="${r.id}" aria-label="Inspect ${tip}" style="--h:${Math.max(1, (r.wallSeconds / height) * 100)}%;--p:${(i / (runs.length - 1 || 1)) * 100}%"><span></span><b>${tip}</b></button>`;
    })
    .join('');
  return `<div class="scroll"><div class="scale" style="min-width:${Math.max(220, runs.length * 3)}px">
    ${[3, 2, 1, 0].map((i) => `<div class="gridline" style="bottom:${(i / 3) * 100}%"><span>${i * unit}m</span></div>`).join('')}
    <div class="bars">${bars}</div>
    <div class="dates"><span>${fmtDate(runs[0].date)}</span><span>Oldest to newest</span><span>${fmtDate(runs.at(-1).date)}</span></div>
  </div></div>`;
}

export function html(report, models = []) {
  const { repo, workflow, runs, stats: s, findings, groups, fallback: f, warnings } = report;
  const rows = [...runs]
    .reverse()
    .map(
      (r) => `<tr data-status="${esc(r.conclusion)}" id="run-${r.id}">
      <td>${link(report, r.id, '#' + r.id)}</td><td>${new Date(r.date).toISOString().slice(0, 16).replace('T', ' ')}</td>
      <td><span class="pill ${['success', 'failure', 'cancelled'].includes(r.conclusion) ? r.conclusion : ''}">${esc(r.conclusion)}</span></td>
      <td>${duration(r.wallSeconds)}</td><td>${duration(r.runnerSeconds)}</td><td>${esc(r.fallback || '—')}</td></tr>`,
    )
    .join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${esc(repo)} · Cheaper CI</title><style>${read('report.css')}</style></head>
<body>
<header><div class="wrap nav"><div class="brand"><svg width="29" height="29" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#087457"/><path d="m7 9 7 7-7 7m10 0h8" fill="none" stroke="white" stroke-width="3.4" /></svg>Cheaper CI</div>
<nav><button data-view="overview" aria-pressed="true">Overview</button>${models.length ? '<button data-view="hardware" aria-pressed="false">Hardware</button>' : ''}<button data-view="runs" aria-pressed="false">Runs</button><button data-view="workflow" aria-pressed="false">Workflow</button></nav>
<button class="action" id="export"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M8 2v8m-3.5-3.5L8 10l3.5-3.5M2 11v3h12v-3" stroke="currentColor" stroke-width="1.5" fill="none"/></svg>Export CSV</button></div></header>
<main class="wrap">
<div class="kicker"><span class="dot"></span>${report.demo ? 'Synthetic demo' : 'GitHub Actions'} <i>/</i> ${esc(workflow)} <i>/</i> pull_request</div>
<h1>${esc(repo)}</h1>
<p class="subtitle">${s.count} completed runs · ${s.successes} passed · ${s.failures} failed · ${s.cancelled} cancelled${s.estimatedUsd == null ? '' : ' · ' + usd(s.estimatedUsd) + ' estimated compute'}</p>
<section id="overview">
<div class="panel metrics">
${metric('Median time to green', duration(s.medianSeconds), 'Successful first attempts')}
${metric('90th percentile', duration(s.p90Seconds), 'Time to green, including queue')}
${metric('Runner time', duration(s.runnerSeconds), 'All jobs, summed across runs')}
${metric('Cancelled compute', duration(s.cancelledSeconds), s.cancelled + ' cancelled runs')}
</div>
<div class="panel plot"><div class="top"><h2>Time to green</h2><div class="legend"><span>Successful run</span>${f.count ? '<span class="special">Unmapped file triggered full suite</span>' : ''}</div></div>${chart(report)}</div>
<div class="columns"><div class="panel">
<h2>What to fix first</h2>
${findings.map((v, i) => `<div class="finding"><span>${String(i + 1).padStart(2, '0')}</span><div><h3>${esc(v.title)}</h3><p>${esc(v.detail)}</p></div></div>`).join('') || '<p>No suggestions for this sample.</p>'}
</div><div>
<div class="panel"><h2>Where compute goes</h2><p>Share of runner time on successful runs</p>
${groups
  .slice(0, 6)
  .map(
    (g) =>
      `<div class="job"><div><strong>${esc(g.name)}</strong><small>${duration(g.runnerSeconds)}</small><b>${g.share}%</b></div><div class="track"><div style="width:${g.share}%"></div></div></div>`,
  )
  .join('')}
</div>
${
  f.count
    ? `<div class="panel"><h2>Full-suite triggers</h2><p>Median ${duration(f.medianSeconds)} vs ${duration(f.otherMedianSeconds)} on other green runs. This comparison does not measure savings.</p>
${f.paths.map((p) => `<div class="path"><code>${link(report, p.id, p.path)}</code><b>×${p.count}</b></div>`).join('')}</div>`
    : ''
}
</div></div></section>
<section id="runs" hidden><div class="panel">
<div class="top"><h2>Run history</h2><div class="filters"><input type="search" placeholder="Search runs" aria-label="Search runs"><select aria-label="Run status"><option value="">All statuses</option><option value="success">Passed</option><option value="failure">Failed</option><option value="cancelled">Cancelled</option></select></div></div>
<div class="table"><table><thead><tr><th>Run</th><th>Created (UTC)</th><th>Status</th><th>Elapsed</th><th>Compute</th><th>Unmapped file</th></tr></thead><tbody>${rows}</tbody></table></div>
<p id="empty" hidden>No matching runs.</p></div></section>
${hardwareView(models, esc)}
<section id="workflow" hidden><div class="panel"><h2>Workflow review</h2><p>${esc(changes(report))}</p>
${report.changes.length ? '<p>Use the CLI with <code>--patch changes.patch</code> to write a reviewable diff. Confirm cache inputs and cancellation behavior before applying.</p>' : '<p>Automatic edits cover simple Ubuntu npm workflows. Existing checks remain unchanged.</p>'}
<h3>How to read these numbers</h3><p>Each bar is one successful first attempt, from workflow creation to its last update, including queue time. Runner time sums timed jobs across machines. Test time is inferred from job names. Dollar estimates use supplied rates before discounts and credits. Review cancellations and full-suite triggers before estimating savings.</p>
</div></section>
<footer>${warnings.map((w) => `<div>${esc(w)}</div>`).join('')}<div>Cheaper CI · Local report · All dates in UTC</div></footer>
</main><script>${read('report-browser.js')}</script></body></html>`;
}
