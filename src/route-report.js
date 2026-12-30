import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function preview(config, rank) {
  const byId = (id) => document.getElementById(id);
  const money = (n) =>
    '$' +
    (n && (n < 0.000001 || n >= 1e7)
      ? n.toPrecision(4)
      : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 }));
  const time = (n) => {
    if (n >= 1e6) return n.toPrecision(4) + 's';
    if (n > 0 && n < 0.01) return '<0.01s';
    const s = Math.round(n * 100) / 100;
    return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + Number((s % 60).toFixed(2)) + 's';
  };
  const drivers = { docker: 'Docker', modal: 'Modal', e2b: 'E2B' };
  const label = (p) => (p.driver === 'docker' ? p.id : drivers[p.driver]);
  const reasons = {
    'unsupported-worker': 'No GitHub runner',
    deadline: 'Over deadline',
    'price-limit': 'Over budget',
    disabled: 'Offline',
  };
  const duration = byId('duration'),
    slider = byId('slider'),
    deadline = byId('deadline'),
    limit = byId('limit');
  const rows = new Map();
  const set = (id, value) => {
    byId(id).textContent = value;
  };
  const display = (row, sel, text) => {
    row.querySelector(sel).textContent = text;
  };
  for (const p of config.providers) {
    const row = byId('entry').content.firstElementChild.cloneNode(true);
    const toggle = row.querySelector('input');
    toggle.setAttribute('aria-label', 'Simulate availability of ' + p.id);
    display(row, '.id', label(p));
    display(row, '.driver', (p.driver === 'docker' ? drivers[p.driver] : p.id) + ' · ' + p.speed + '×');
    const item = document.createElement('p');
    item.textContent =
      p.id +
      '   ·   ' +
      money(p.perMinute) +
      '/min   ·   ' +
      time(p.queueSeconds) +
      ' queue   ·   ' +
      time(p.startupSeconds) +
      ' startup   ·   ' +
      time(p.roundSeconds) +
      ' billing interval   ·   ' +
      p.slots +
      (p.slots === 1 ? ' slot' : ' slots');
    byId('details').append(item);
    byId('rows').append(row);
    rows.set(p.id, row);
    toggle.addEventListener('change', render);
  }
  function graph(row, key, text, fraction) {
    display(row, '.' + key + ' b', text);
    row.querySelector('.' + key + ' i').style.width = 100 * fraction + '%';
  }
  function render() {
    const durationSeconds = duration.valueAsNumber;
    const deadlineSeconds = deadline.value === '' ? undefined : deadline.valueAsNumber;
    const maxEstimatedUsd = limit.value === '' ? undefined : limit.valueAsNumber;
    let result;
    try {
      if (![duration, deadline, limit].every((el) => el.validity.valid)) throw new Error();
      if (durationSeconds > 0) slider.value = Math.max(1, Math.round(durationSeconds));
      const providers = config.providers.map((p) => ({
        ...p,
        available: rows.get(p.id).querySelector('input').checked,
      }));
      const policy = byId('fastest').checked ? 'fastest' : 'cheapest';
      result = rank(
        { providers },
        { durationSeconds, worker: byId('worker').checked, policy, deadlineSeconds, maxEstimatedUsd },
      );
    } catch {
      byId('results').hidden = true;
      byId('error').hidden = false;
      return;
    }
    byId('error').hidden = true;
    byId('results').hidden = false;
    const { candidates, selected, policy } = result;
    const eligible = candidates.filter((c) => !c.excluded);
    const byPrice = policy === 'cheapest';
    const next = eligible[1];
    set('count', eligible.length + ' of ' + candidates.length + ' eligible');
    byId('summary').classList.toggle('none', !selected);
    set('winner', selected ? label(selected) : 'No eligible provider');
    set('price', selected ? money(selected.estimatedUsd) : '—');
    set('finish', selected ? time(selected.seconds) : '—');
    set('why', selected ? (byPrice ? 'Lowest cost' : 'Fastest finish') : 'No match');
    let note = 'Check availability, job type and limits below.';
    if (selected) {
      note =
        (selected.driver === 'docker' ? 'Docker' : selected.id) +
        ' · ' +
        time(selected.billedSeconds) +
        ' billable';
      if (next) {
        const delta = byPrice ? next.estimatedUsd - selected.estimatedUsd : next.seconds - selected.seconds;
        if (delta > 0)
          note +=
            ' · ' + (byPrice ? money(delta) + ' less' : time(delta) + ' faster') + ' than ' + label(next);
        else note += byPrice ? ' · Tied on price' : ' · Tied on finish time';
      } else note += ' · Only eligible provider';
    }
    set('note', note);
    const peakCost = Math.max(...candidates.map((c) => c.estimatedUsd)) || 1;
    const peakTime = Math.max(...candidates.map((c) => c.seconds));
    const focus = document.activeElement;
    for (const c of candidates) {
      const row = rows.get(c.id);
      const wins = c.id === selected?.id;
      row.className = 'grid row ' + (wins ? 'selected' : c.excluded ? 'excluded' : '');
      graph(row, 'cost', money(c.estimatedUsd), c.estimatedUsd / peakCost);
      graph(row, 'time', time(c.seconds), c.seconds / peakTime);
      display(row, '.status', wins ? 'Selected' : (reasons[c.excluded] ?? 'Eligible'));
      byId('rows').append(row);
    }
    if (focus?.matches('.row input')) focus.focus({ preventScroll: true });
  }
  function reset() {
    duration.value = config.durationSeconds;
    slider.max = Math.max(900, Math.ceil(config.durationSeconds));
    set('rangeMax', time(Number(slider.max)));
    deadline.value = config.deadlineSeconds ?? '';
    limit.value = config.maxEstimatedUsd ?? '';
    byId(config.policy).checked = true;
    byId(config.worker ? 'worker' : 'standalone').checked = true;
    for (const p of config.providers) rows.get(p.id).querySelector('input').checked = p.available;
    render();
  }
  byId('controls').addEventListener('input', (e) => {
    if (e.target === slider) duration.value = slider.value;
    render();
  });
  byId('reset').addEventListener('click', reset);
  reset();
}

export function routeReport(config, options, logic) {
  const {
    policy = 'cheapest',
    deadlineSeconds,
    maxEstimatedUsd,
    durationSeconds = 300,
    worker = false,
  } = { ...config, ...options };
  const providers = config.providers.map(
    ({ id, driver, slots, available, perMinute, queueSeconds, startupSeconds, speed, roundSeconds }) => ({
      id,
      driver,
      slots,
      available,
      perMinute,
      queueSeconds,
      startupSeconds,
      speed,
      roundSeconds,
    }),
  );
  const data = JSON.stringify({
    policy,
    deadlineSeconds,
    maxEstimatedUsd,
    durationSeconds,
    worker,
    providers,
  }).replaceAll('<', '\\u003c');
  const script = logic + '\n;(' + preview.toString() + ')(' + data + ', rankProviders);';
  const hash = createHash('sha256').update(script).digest('base64');
  const css = readFileSync(new URL('./route-report.css', import.meta.url), 'utf8');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; connect-src 'none'">
<title>Provider comparison · Cheaper CI</title><style>${css}</style></head>
<body><header><div class="wrap nav"><svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#087457"/><path d="m7 9 7 7-7 7m10 0h8" fill="none" stroke="white" stroke-width="3.4"/></svg>Cheaper CI<span>Offline estimate</span></div></header>
<main class="wrap">
<h1>Provider comparison</h1>
<p>See where a job goes when local slots are full. ${options.sample ? 'This demo uses fictional rates and speeds.' : 'Estimates use configured rates and speeds.'} No jobs are launched.</p>
<noscript>Enable JavaScript to use this offline comparison.</noscript>
<div class="layout">
<aside id="controls" class="panel">
<div class="top"><h2>Job settings</h2><button id="reset">Reset</button></div>
<fieldset><legend>Optimize for</legend><div class="segment"><label><input type="radio" name="policy" id="cheapest"><span>Cheapest</span></label><label><input type="radio" name="policy" id="fastest"><span>Fastest</span></label></div></fieldset>
<fieldset><legend>Job type</legend><div class="segment"><label><input type="radio" name="mode" id="standalone"><span>Standalone</span></label><label><input type="radio" name="mode" id="worker"><span>GitHub runner</span></label></div></fieldset>
<div class="duration">
<div class="top"><label for="duration">Baseline duration</label><div class="input"><input type="number" required min="0" step="any" id="duration"><span>sec</span></div></div>
<input type="range" id="slider" aria-label="Baseline duration in seconds" min="1" max="900">
<div class="top small"><span>1s</span><span id="rangeMax"></span></div>
</div>
<div class="limits">
<label>Deadline<div class="input"><input type="number" min="0" step="any" id="deadline" placeholder="None"><span>sec</span></div></label>
<label>Price limit<div class="input"><input type="number" min="0" step="any" id="limit" placeholder="None"><span>USD</span></div></label>
</div>
<p>Clear either limit to remove it.</p>
</aside>
<div id="error" class="panel" hidden role="alert">Use a positive duration and deadline, and a price limit of zero or more. Try smaller values for large estimates.</div>
<div id="results">
<section id="summary" aria-live="polite">
<div class="pick"><span id="why"></span><h2 id="winner"></h2></div>
<div><span>Est. cost</span><strong id="price"></strong></div>
<div><span>Est. finish</span><strong id="finish"></strong></div>
<div id="note"></div>
</section>
<section class="panel comparison">
<div class="top"><h2>Providers</h2><span id="count"></span></div>
<div class="grid headings" aria-hidden="true"><span>Availability</span><span>Cost · USD</span><span>Finish time</span><span>Decision</span></div>
<div id="rows"></div>
<p>Toggle a provider to simulate availability. Shorter bars mean lower cost or less time.</p>
</section>
<details id="details"><summary>Rates and timing assumptions</summary>
<p>Finish time includes queueing and startup. Billable time includes startup and rounds up to each provider’s billing interval. Queue time is unbilled. Rates are in USD.</p></details>
</div></div></main>
<template id="entry"><div class="grid row">
<div class="name"><input type="checkbox" role="switch"><div><b class="id"></b><small class="driver"></small></div></div>
<div class="cost"><span>Cost</span><b></b><div class="track"><i></i></div></div>
<div class="time"><span>Finish</span><b></b><div class="track"><i></i></div></div>
<span class="status"></span></div></template>
<script>${script}</script></body></html>`;
}
