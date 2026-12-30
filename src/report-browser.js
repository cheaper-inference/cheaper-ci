const all = (s) => [...document.querySelectorAll(s)];
const one = (s) => document.querySelector(s);
function view(name) {
  all('section').forEach((s) => {
    s.hidden = s.id !== name;
  });
  all('nav button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === name));
  one('#export').lastChild.textContent = name === 'hardware' ? 'Export model' : 'Export CSV';
}
all('nav button').forEach((b) => (b.onclick = () => view(b.dataset.view)));
const filter = () => {
  const value = one('#runs input').value.toLowerCase().trim();
  const status = one('#runs select').value;
  all('#runs tbody tr').forEach((r) => {
    r.hidden = (status && status !== r.dataset.status) || !r.textContent.toLowerCase().includes(value);
    r.classList.remove('selected');
  });
  one('#empty').hidden = !!one('#runs tbody tr:not([hidden])');
};
one('#runs input').oninput = filter;
one('#runs select').onchange = filter;
filter();
all('.bar').forEach(
  (b) =>
    (b.onclick = () => {
      one('#runs input').value = one('#runs select').value = '';
      filter();
      view('runs');
      const row = document.getElementById('run-' + b.dataset.run);
      row.classList.add('selected');
      row.scrollIntoView({ block: 'center' });
    }),
);
one('#export').onclick = () => {
  // Prevent spreadsheet formulas from untrusted CI text.
  const quote = (s) => '"' + s.replace(/^\s*[=+@-]/, (x) => "'" + x).replaceAll('"', '""') + '"';
  const model = one('#hardware') && !one('#hardware').hidden;
  const rows = model ? all('#hardware table tr') : all('#runs table tr:not([hidden])');
  const annotate = (i) =>
    !model
      ? []
      : i === 0
        ? ['Label', 'Speed']
        : [
            one('#pool').selectedOptions[0].textContent,
            one('#speed').selectedOptions[0].textContent.split(' ')[0],
          ];
  const csv = rows
    .map((row, i) =>
      [...annotate(i), ...[...row.cells].map((c) => c.textContent.replace(/ ↗$/, ''))].map(quote).join(','),
    )
    .join('\r\n');
  const a = document.createElement('a');
  a.download = model ? 'cheaper-ci-capacity.csv' : 'cheaper-ci-runs.csv';
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
};

if (one('#hardware')) {
  const models = JSON.parse(one('.replay').dataset.models);
  const pct = (part, whole) => ((100 * part) / whole).toFixed(1) + '%';
  const hours = (sec) => (sec / 3600).toFixed(2);
  const set = (id, text) => {
    one('#' + id).textContent = text;
  };
  function replay() {
    const data = models[one('#pool').value][one('#speed').value];
    const row = data.scenarios[Number(one('#slots').value) - 1];
    const ratio = pct(row.offloadedSeconds, data.observedSeconds);
    set('number', row.slots);
    set('share', ratio + ' of runner time moved locally');
    set('sample', data.totalJobs + ' jobs · peak concurrency ' + data.observedPeak);
    one('.split div').style.width = ratio;
    set('local', row.localJobs + ' local jobs · ' + hours(row.localSeconds) + 'h');
    set('cloud', row.cloudJobs + ' cloud jobs · ' + hours(row.cloudSeconds) + 'h');
    const rate = one('#rate').valueAsNumber;
    set(
      'gross',
      Number.isFinite(rate) && rate >= 0
        ? 'Gross cloud usage displaced in this sample at your rate: $' +
            ((row.offloadedSeconds * rate) / 60).toFixed(2) +
            ' before local costs.'
        : '',
    );
    const table = one('#sizes');
    table.replaceChildren();
    for (const s of data.scenarios) {
      const tr = table.insertRow();
      if (s === row) tr.className = 'selected';
      for (const n of [
        s.slots,
        s.localJobs,
        s.cloudJobs,
        hours(s.localSeconds),
        hours(s.cloudSeconds),
        pct(s.offloadedSeconds, data.observedSeconds),
      ]) {
        tr.insertCell().textContent = n;
      }
    }
  }
  all('#hardware input,#hardware select').forEach((el) => (el.oninput = replay));
  replay();
}
