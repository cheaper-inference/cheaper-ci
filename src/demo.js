// A small deterministic fixture. No API requests and no customer data.
export function demo() {
  const runs = Array.from({ length: 48 }, (_, i) => {
    const start = Date.UTC(2026, 0, 1) + Math.floor(i / 2) * 3600000 + (i % 2) * 40000;
    const date = (sec) => new Date(start + sec * 1000).toISOString();
    const conclusion = i % 8 === 0 ? 'cancelled' : i % 17 === 4 ? 'failure' : 'success';
    const wall = conclusion === 'cancelled' ? 39 : 90 + ((i * 31) % 99) + (i % 6 === 2 ? 100 : 0);
    const jobs = ['test', 'lint'].map((name, n) => {
      const end = n ? Math.min(60 + (i % 35), wall - 2) : wall - 2;
      return {
        name,
        started_at: date(6),
        completed_at: date(end),
        labels: ['ubuntu-latest'],
        conclusion: n && conclusion === 'failure' ? 'success' : conclusion,
        steps: [
          { name: 'npm ci', started_at: date(8), completed_at: date(32) },
          { name: n ? 'npm run lint' : 'npm test', started_at: date(32), completed_at: date(end) },
        ],
      };
    });
    return { id: 1000 + i, created_at: date(0), updated_at: date(wall), run_attempt: 1, conclusion, jobs };
  });
  return { repo: 'example/storefront', workflow: 'ci.yml', runs, warnings: [], demo: true };
}
