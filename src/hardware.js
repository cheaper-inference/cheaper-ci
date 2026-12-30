import { simulateCapacity } from './capacity.js';

// Precompute only totals for the shareable report. The browser never needs raw job logs.
export function hardwareOptions(history) {
  const labels = new Map();
  for (const run of history.runs) {
    if (run.run_attempt !== 1 || !Array.isArray(run.jobs)) continue;
    for (const j of run.jobs) {
      if (!Array.isArray(j.labels) || j.labels.length !== 1 || j.conclusion !== 'success') continue;
      const label = j.labels[0],
        duration = Date.parse(j.completed_at) - Date.parse(j.started_at);
      if (typeof label !== 'string' || !label.trim() || /[\x00-\x1f\x7f]/.test(label) || !(duration > 0))
        continue;
      labels.set(label, (labels.get(label) || 0) + duration);
    }
  }
  return [...labels]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([label]) => {
      const speeds = [0.5, 0.75, 1, 1.5, 2].map((speed) => {
        const model = simulateCapacity(history, { label, slots: 12, speed });
        const { observedPeak, totalJobs, observedSeconds, scenarios } = model;
        return { speed, observedPeak, totalJobs, observedSeconds, scenarios };
      });
      return { label, speeds };
    });
}

export function hardwareView(models, esc) {
  if (!models.length) return '';
  return `<section id="hardware" hidden><div class="panel">
  <h2>What would fit on your own hardware?</h2>
  <p>Replay historical job starts. When every local slot is busy, the next job goes straight to the cloud.</p>
  <div class="controls">
  <label>Original runner<select id="pool">${models.map((m, i) => `<option value="${i}">${esc(m.label)}</option>`).join('')}</select></label>
  <label>Relative speed<select id="speed">${models[0].speeds.map((m, i) => `<option value="${i}" ${m.speed === 1 ? 'selected' : ''}>${m.speed}×${m.speed === 1 ? ' · Same speed' : ''}</option>`).join('')}</select></label>
  <label>Local slots <b id="number"></b><input type="range" min="1" max="12" step="1" value="6" id="slots"></label>
  <label>Cloud USD / minute<input id="rate" type="number" step="any" min="0" placeholder="Optional"></label>
  </div>
  <div class="replay" data-models="${esc(JSON.stringify(models.map((m) => m.speeds)))}">
    <div class="top"><h2 id="share"></h2><span id="sample"></span></div>
    <div class="split"><div></div></div>
    <div class="top"><strong id="local"></strong><span id="cloud"></span></div>
    <p id="gross"></p>
  </div>
  <h3>How much does each extra slot help?</h3>
  <div class="table"><table><thead><tr><th>Slots</th><th>Local jobs</th><th>Cloud jobs</th><th>Local hours</th><th>Cloud hours</th><th>Compute moved</th></tr></thead><tbody id="sizes"></tbody></table></div>
  <p>Successful jobs on first attempts, including successful jobs in failed workflows. Each scenario covers one exact label. Up to eight labels are shown. Rates are linear estimates before credits, rounding, power and hardware. Speed is per concurrent slot. Actual machines can slow under load.</p>
  <p>Simulation only. Starts stay fixed. No runner is installed or selected. Keep untrusted changes away from persistent machines.</p>
  </div></section>`;
}
