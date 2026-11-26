import type { Q } from './db.ts';

// Plain-English summary of the analytics tables. Used by the owner page (/admin/stats) and by
// server/scripts/analytics-report.ts (runnable with DATABASE_URL).

export interface Report {
  days: number; from: string; to: string;
  visitors: number; pageviews: number;
  sources: Array<{ name: string; visitors: number }>;
  pages: Array<{ path: string; views: number }>;
  devices: Array<{ name: string; visitors: number }>;
  countries: Array<{ name: string; visitors: number }>;
  daily: Array<{ day: string; visitors: number }>;
  funnel: Array<{ key: string; label: string; count: number; ofPrev: number | null; dropPct: number | null }>;
  extras: { cvNotCv: number; checkoutOpened: number; canceled: number; searchesFinished: number; avgFits: number | null; pricingViewers: number };
}

const rows = async (q: Q, sql: string, p: unknown[]) => (await q.query(sql, p)).rows;
const num = (v: unknown) => Number(v ?? 0);

export async function buildReport(q: Q, days: number): Promise<Report> {
  const w = `ts >= now() - make_interval(days => $1)`;
  const visitorsOf = (where: string) => `select count(distinct (ts::date, visitor_hash))::int n from public.analytics_events where ${w} and ${where}`;
  const usersOf = (name: string) => `select count(distinct user_id)::int n from public.analytics_events where ${w} and name = '${name}' and user_id is not null`;
  const one = async (sql: string) => num((await rows(q, sql, [days]))[0]?.n);

  const visitors = await one(visitorsOf(`name = 'pageview'`));
  const pageviews = await one(`select count(*)::int n from public.analytics_events where ${w} and name = 'pageview'`);
  const tryIt = await one(visitorsOf(`name = 'try_it_used'`));
  const steps: Array<[string, string, number]> = [
    ['visit', 'Visited the website', visitors],
    ['try_it', 'Clicked "Try it free"', tryIt],
    ['signed_up', 'Signed up', await one(usersOf('signed_up'))],
    ['cv_uploaded', 'Uploaded a CV', await one(usersOf('cv_uploaded'))],
    ['search_started', 'Started a first search', await one(usersOf('search_started'))],
    ['job_applied', 'Applied to a job', await one(usersOf('job_applied'))],
    ['plan_upgraded', 'Paid', await one(usersOf('plan_upgraded'))],
  ];
  const funnel = steps.map(([key, label, count], i) => {
    const prev = i ? steps[i - 1][2] : null;
    const ofPrev = prev ? Math.round((count / prev) * 100) : null;
    return { key, label, count, ofPrev, dropPct: ofPrev == null ? null : Math.max(0, 100 - ofPrev) };
  });

  const fin = (await rows(q, `select count(*)::int n, avg((props->>'fits')::numeric) a from public.analytics_events where ${w} and name = 'search_finished'`, [days]))[0];
  const pageEvents = `${w} and name = 'pageview'`;
  return {
    days, from: new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10), to: new Date().toISOString().slice(0, 10),
    visitors, pageviews,
    sources: (await rows(q, `select coalesce(utm_source, ref_domain, 'direct (typed or bookmarked)') name, count(distinct (ts::date, visitor_hash))::int visitors
      from public.analytics_events where ${pageEvents} group by 1 order by 2 desc, 1 limit 8`, [days])).map((r) => ({ name: r.name, visitors: num(r.visitors) })),
    pages: (await rows(q, `select path, count(*)::int views from public.analytics_events where ${pageEvents} group by 1 order by 2 desc, 1 limit 8`, [days]))
      .map((r) => ({ path: r.path ?? '?', views: num(r.views) })),
    devices: (await rows(q, `select coalesce(device, 'unknown') name, count(distinct (ts::date, visitor_hash))::int visitors from public.analytics_events
      where ${pageEvents} group by 1 order by 2 desc`, [days])).map((r) => ({ name: r.name, visitors: num(r.visitors) })),
    countries: (await rows(q, `select coalesce(country, 'unknown') name, count(distinct (ts::date, visitor_hash))::int visitors from public.analytics_events
      where ${pageEvents} group by 1 order by 2 desc, 1 limit 6`, [days])).map((r) => ({ name: r.name, visitors: num(r.visitors) })),
    daily: (await rows(q, `select to_char(ts::date, 'YYYY-MM-DD') as day, count(distinct visitor_hash)::int visitors from public.analytics_events
      where ${pageEvents} group by ts::date order by ts::date`, [days])).map((r) => ({ day: r.day, visitors: num(r.visitors) })),
    funnel,
    extras: {
      cvNotCv: await one(`select count(*)::int n from public.analytics_events where ${w} and name = 'cv_not_a_cv'`),
      checkoutOpened: await one(usersOf('plan_checkout_opened')),
      canceled: await one(usersOf('plan_canceled')),
      searchesFinished: num(fin?.n),
      avgFits: fin?.a == null ? null : Math.round(num(fin.a) * 10) / 10,
      pricingViewers: await one(visitorsOf(`name = 'pricing_viewed'`)),
    },
  };
}

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** Short, friendly sentences the owner (or the lead) can read in one minute. */
export function insights(r: Report): string[] {
  const out: string[] = [];
  if (!r.visitors) return ['Nobody has visited yet in this period (or the tracking script is not live). Check that the website loads /app/ui/a.js.'];
  const best = r.sources[0];
  if (best) out.push(`Most visitors came from ${best.name} (${best.visitors} of ${r.visitors}).`);
  const mobile = r.devices.find((d) => d.name === 'mobile');
  if (mobile && r.visitors >= 10 && mobile.visitors / r.visitors > 0.5) out.push(`${Math.round((mobile.visitors / r.visitors) * 100)}% of visitors use a phone, so check the website and the app on a small screen first.`);
  // biggest leak: the step after the first where the fewest people continue (only judge steps that had >= 5 people before)
  const leaks = r.funnel.filter((f, i) => i > 0 && f.dropPct != null && r.funnel[i - 1].count >= 5).sort((a, b) => (b.dropPct ?? 0) - (a.dropPct ?? 0));
  if (leaks[0]) {
    const i = r.funnel.indexOf(leaks[0]);
    out.push(`Biggest drop: ${r.funnel[i - 1].count} people reached "${r.funnel[i - 1].label}" but only ${leaks[0].count} went on to "${leaks[0].label}" (${leaks[0].dropPct}% left). That is the first place to improve.`);
  }
  if (r.extras.cvNotCv >= 2) out.push(`${plural(r.extras.cvNotCv, 'file')} uploaded as a CV were not CVs. The upload page may need clearer wording.`);
  if (r.extras.checkoutOpened > 0 && r.funnel[6].count === 0) out.push(`${plural(r.extras.checkoutOpened, 'person', 'people')} opened the checkout but nobody paid yet. Check that checkout works and the price is clear.`);
  if (r.extras.pricingViewers >= 10 && r.extras.checkoutOpened === 0) out.push('People look at the prices but nobody opens the checkout. The paid plans may need a clearer reason to upgrade.');
  if (r.extras.avgFits != null && r.extras.avgFits < 1) out.push('Searches find almost no good fits on average. Matching quality or the job sources may need attention.');
  return out;
}

export function renderText(r: Report): string {
  const L: string[] = [];
  L.push(`Snidget, ${r.days} days (${r.from} to ${r.to})`, '='.repeat(48), '');
  L.push(`${plural(r.visitors, 'visitor')} looked at ${plural(r.pageviews, 'page')}. (A visitor is counted once per day; nobody is tracked across days.)`, '');
  L.push('What I would look at first:');
  for (const s of insights(r)) L.push(`  - ${s}`);
  L.push('', 'The journey (how many people got to each step):');
  for (const f of r.funnel) L.push(`  ${String(f.count).padStart(5)}  ${f.label}${f.ofPrev == null ? '' : `  (${f.ofPrev}% of the step before, ${f.dropPct}% left)`}`);
  L.push('', 'Where visitors came from:');
  for (const s of r.sources) L.push(`  ${String(s.visitors).padStart(5)}  ${s.name}`);
  L.push('', 'Most viewed pages:');
  for (const s of r.pages) L.push(`  ${String(s.views).padStart(5)}  ${s.path}`);
  L.push('', 'Devices: ' + (r.devices.map((d) => `${d.name} ${d.visitors}`).join(', ') || 'none'));
  L.push('Countries: ' + (r.countries.map((d) => `${d.name} ${d.visitors}`).join(', ') || 'none'));
  L.push('', 'Visitors per day:');
  for (const d of r.daily) L.push(`  ${d.day}  ${'#'.repeat(Math.min(40, d.visitors))} ${d.visitors}`);
  L.push('', `Searches finished: ${r.extras.searchesFinished}${r.extras.avgFits != null ? ` (on average ${r.extras.avgFits} good fits each)` : ''}. Opened checkout: ${r.extras.checkoutOpened}. Canceled: ${r.extras.canceled}.`);
  return L.join('\n');
}

const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function renderAdminHtml(r: Report): string {
  const max = Math.max(1, ...r.daily.map((d) => d.visitors));
  const list = (items: Array<{ name: string; n: number }>) => items.length ? `<ul>${items.map((i) => `<li><span>${esc(i.name)}</span><b>${i.n}</b></li>`).join('')}</ul>` : '<p class="muted">Nothing yet.</p>';
  const top = Math.max(1, r.funnel[0]?.count ?? 1);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Snidget stats</title><style>
:root{--bg:#fbf8f3;--card:#fff;--ink:#1d1b16;--muted:#6f6a5f;--line:#e6e0d4;--accent:#e8590c;--bar:#f3c9a8}
@media (prefers-color-scheme:dark){:root{--bg:#16140f;--card:#201d17;--ink:#f3efe6;--muted:#a39c8c;--line:#35302a;--accent:#ff8a4c;--bar:#5a3a22}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;padding:24px 16px}
main{max-width:860px;margin:0 auto}h1{font-size:26px;margin:0 0 4px}h2{font-size:15px;margin:0 0 12px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
.muted{color:var(--muted)}nav a{margin-right:12px;color:var(--muted);text-decoration:none;padding:4px 10px;border:1px solid var(--line);border-radius:99px}nav a.on{color:var(--ink);border-color:var(--accent)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:14px;margin-top:14px}.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px}.wide{grid-column:1/-1}
.big{font-size:38px;font-weight:700;color:var(--accent);line-height:1.1}ul{list-style:none;margin:0;padding:0}li{display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px solid var(--line)}li:last-child{border:0}li span{overflow:hidden;text-overflow:ellipsis}
.step{margin:10px 0}.step .row{display:flex;justify-content:space-between;gap:8px}.track{height:10px;background:var(--line);border-radius:99px;overflow:hidden;margin-top:4px}.track i{display:block;height:100%;background:var(--accent)}
.days{display:flex;align-items:flex-end;gap:3px;height:90px}.days i{flex:1;background:var(--bar);border-radius:3px 3px 0 0;min-height:2px}.tip li{display:block;border:0}
</style></head><body><main>
<h1>How Snidget is doing</h1><p class="muted">${esc(r.from)} to ${esc(r.to)}. Visitors are counted once per day and are never followed from day to day.</p>
<nav>${[7, 30, 90].map((d) => `<a href="/admin/stats?days=${d}"${d === r.days ? ' class="on"' : ''}>${d} days</a>`).join('')}</nav>
<div class="grid">
<div class="card"><h2>Visitors</h2><div class="big">${r.visitors}</div><p class="muted">${r.pageviews} pages viewed</p></div>
<div class="card"><h2>Signed up</h2><div class="big">${r.funnel[2].count}</div><p class="muted">${r.funnel[6].count} paid</p></div>
<div class="card wide"><h2>What to look at first</h2><ul class="tip">${insights(r).map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>
<div class="card wide"><h2>The journey</h2>${r.funnel.map((f) => `<div class="step"><div class="row"><span>${esc(f.label)}</span><b>${f.count}${f.ofPrev == null ? '' : ` <span class="muted">· ${f.ofPrev}% of the step before</span>`}</b></div><div class="track"><i style="width:${Math.round((f.count / top) * 100)}%"></i></div></div>`).join('')}</div>
<div class="card wide"><h2>Visitors per day</h2><div class="days">${r.daily.map((d) => `<i title="${esc(d.day)}: ${d.visitors}" style="height:${Math.max(2, Math.round((d.visitors / max) * 100))}%"></i>`).join('') || '<span class="muted">No data yet.</span>'}</div></div>
<div class="card"><h2>Where from</h2>${list(r.sources.map((s) => ({ name: s.name, n: s.visitors })))}</div>
<div class="card"><h2>Top pages</h2>${list(r.pages.map((s) => ({ name: s.path, n: s.views })))}</div>
<div class="card"><h2>Devices</h2>${list(r.devices.map((s) => ({ name: s.name, n: s.visitors })))}</div>
<div class="card"><h2>Countries</h2>${list(r.countries.map((s) => ({ name: s.name, n: s.visitors })))}</div>
</div></main></body></html>`;
}
