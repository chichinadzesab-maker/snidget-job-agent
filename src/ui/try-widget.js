// "Try it now, no sign-up": a visitor types a job title (and optionally a place) and sees REAL numbers from our data
// plus 3 real example jobs. Free, no AI, no login. Vanilla JS, no libraries, no inline handlers (works with the site's CSP).
// Also fills live counters. Backend: GET /api/public/try?q=…&where=… and GET /api/public/stats (server/src/public.ts).
//
// Use (nothing else needed):
//   <link rel="stylesheet" href="/app/ui/try-widget.css">   (optional default look; every part has a .sn-try-* class)
//   <div data-try-widget></div>                                the search box + results are built inside it
//   <b data-stat="jobsCheckedToday"></b>                       live counter; any key from /api/public/stats:
//        jobsCheckedToday, jobsCheckedThisWeek, newToday, newThisWeek, jobSources, companiesHiring
//   <script src="/app/ui/try-widget.js" defer></script>
// Options on the container: data-api="https://…" (default same origin), data-placeholder, data-title.
// JS: SnidgetTry.mount(el, opts), SnidgetTry.loadStats(root).
//
// Styling / animation hooks (classes and state attributes on the root .sn-try):
//   root[data-state]  = idle | loading | results | empty | error      (the whole widget changes with it)
//   .sn-try-form  .sn-try-q (input)  .sn-try-where (select)  .sn-try-go (button)  .sn-try-chips .sn-try-chip (examples to click)
//   .sn-try-out (live region)  .sn-try-headline  .sn-try-count (the big number, counts up)  .sn-try-msg  .sn-try-note
//   .sn-try-list  li.sn-try-job (gets --i = 0,1,2 for staggered entrance; class .is-in is added after a frame)
//   .sn-try-job-title .sn-try-job-co .sn-try-job-meta .sn-try-job-snip .sn-try-job-link   .sn-try-cta
// Reduced motion: numbers appear at once and entrance classes are set immediately.
'use strict';
(function () {
  const REDUCE = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)');
  const reduced = () => !!(REDUCE && REDUCE.matches);
  const nf = new Intl.NumberFormat('en-US');
  const EXAMPLES = ['Data analyst', 'Nurse', 'Software engineer', 'Accountant', 'Marketing manager'];
  const PLACES = [['', 'United States'], ['Remote', 'Remote (US)'], ['Worldwide', 'Worldwide'], ['United Kingdom', 'United Kingdom'], ['Canada', 'Canada'],
    ['California', 'California'], ['Texas', 'Texas'], ['New York', 'New York'], ['Florida', 'Florida'], ['Washington', 'Washington']];

  function h(tag, cls, text, attrs) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  // Counts a number up (about 600 ms) unless the visitor prefers reduced motion.
  function countUp(el, to) {
    const old = el._raf; if (old) cancelAnimationFrame(old);
    if (reduced() || to < 2) { el.textContent = nf.format(to); return; }
    const t0 = performance.now(), D = 600;
    const step = (t) => {
      const k = Math.min(1, (t - t0) / D), e = 1 - Math.pow(1 - k, 3);
      el.textContent = nf.format(Math.round(to * e));
      el._raf = k < 1 ? requestAnimationFrame(step) : 0;
    };
    el._raf = requestAnimationFrame(step);
  }

  const ago = (iso) => {
    const d = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 86400000));
    return d === 0 ? 'posted today' : d === 1 ? 'posted yesterday' : `posted ${d} days ago`;
  };

  async function getJson(base, path) {
    const r = await fetch(base + path, { headers: { Accept: 'application/json' } });
    let j = null; try { j = await r.json(); } catch { /* not json */ }
    if (!r.ok) { const e = new Error((j && j.error) || 'Something went wrong.'); e.status = r.status; throw e; }
    return j;
  }

  function mount(root, opts) {
    if (!root || root._snTry) return;
    root._snTry = true;
    const base = (opts && opts.api) || root.getAttribute('data-api') || '';
    const uid = 'sn' + Math.random().toString(36).slice(2, 7);
    root.classList.add('sn-try');
    root.setAttribute('data-state', 'idle');
    root.textContent = '';

    const form = h('form', 'sn-try-form', null, { role: 'search', 'aria-label': 'Try Snidget without signing up' });
    const lq = h('label', 'sn-try-label', root.getAttribute('data-title') || 'Which job are you after?', { for: uid + 'q' });
    const q = h('input', 'sn-try-q', null, { id: uid + 'q', type: 'text', name: 'q', maxlength: '80', autocomplete: 'off', enterkeyhint: 'search',
      placeholder: root.getAttribute('data-placeholder') || 'e.g. data analyst, nurse, electrician' });
    const lw = h('label', 'sn-try-label sn-try-label-where', 'Where?', { for: uid + 'w' });
    const where = h('select', 'sn-try-where', null, { id: uid + 'w', name: 'where' });
    for (const [v, t] of PLACES) where.appendChild(h('option', null, t, { value: v }));
    const go = h('button', 'sn-try-go', 'Show me', { type: 'submit' });
    form.append(lq, q, lw, where, go);

    const chips = h('div', 'sn-try-chips', null, { role: 'group', 'aria-label': 'Examples' });
    for (const ex of EXAMPLES) chips.appendChild(h('button', 'sn-try-chip', ex, { type: 'button' }));

    const out = h('div', 'sn-try-out', null, { 'aria-live': 'polite', 'aria-atomic': 'false' });
    root.append(form, chips, out);

    let seq = 0;
    function render(state, build) {
      out.textContent = '';
      if (build) build(out);
      root.setAttribute('data-state', state);
    }

    async function run() {
      const text = q.value.replace(/\s+/g, ' ').trim();
      if (!text) { render('idle'); q.focus(); return; }
      const me = ++seq;
      root.setAttribute('aria-busy', 'true');
      render('loading', (o) => o.appendChild(h('p', 'sn-try-msg sn-try-loading', 'Looking through today’s jobs…')));
      go.disabled = true;
      try {
        const d = await getJson(base, '/api/public/try?q=' + encodeURIComponent(text) + (where.value ? '&where=' + encodeURIComponent(where.value) : ''));
        if (me !== seq) return;
        show(d);
      } catch (e) {
        if (me !== seq) return;
        render('error', (o) => o.appendChild(h('p', 'sn-try-msg sn-try-error', e.status === 429 ? e.message : (e.message || 'We could not reach the job list just now. Please try again.'), { role: 'alert' })));
      } finally {
        if (me === seq) { go.disabled = false; root.removeAttribute('aria-busy'); }
      }
    }

    function show(d) {
      const has = d.count > 0;
      render(has ? 'results' : 'empty', (o) => {
        const head = h('div', 'sn-try-headline');
        if (has) {
          const n = h('b', 'sn-try-count', '0');
          head.append(n, h('span', 'sn-try-count-label',
            ` ${d.query} job${d.count === 1 ? '' : 's'} posted in the ${d.windowLabel}` + (d.where ? ` · ${d.where}` : '') +
            ` · ${nf.format(d.companies)} ${d.companies === 1 ? 'company' : 'companies'}`));
          countUp(n, d.count);
        }
        o.appendChild(head);
        o.appendChild(h('p', 'sn-try-msg', d.message));
        if (d.examples && d.examples.length) {
          const ul = h('ul', 'sn-try-list');
          d.examples.forEach((j, i) => {
            const li = h('li', 'sn-try-job'); li.style.setProperty('--i', String(i));
            const a = h('a', 'sn-try-job-link', null, { href: j.url, target: '_blank', rel: 'noopener noreferrer nofollow' });
            a.append(h('span', 'sn-try-job-title', j.title));
            const meta = [j.location || (j.workMode === 'remote' ? 'Remote' : ''), ago(j.postedAt), 'via ' + j.source].filter(Boolean).join(' · ');
            li.append(a, h('span', 'sn-try-job-co', j.company), h('span', 'sn-try-job-meta', meta));
            if (j.snippet) li.appendChild(h('span', 'sn-try-job-snip', j.snippet));
            ul.appendChild(li);
          });
          o.appendChild(ul);
          const add = () => ul.querySelectorAll('.sn-try-job').forEach((x) => x.classList.add('is-in'));
          if (reduced()) add(); else requestAnimationFrame(() => requestAnimationFrame(add));
        }
        o.appendChild(h('p', 'sn-try-note', 'Real jobs from our live list, counted over the ' + d.windowLabel + '. Sign up free and Snidget matches them to your CV.'));
        o.appendChild(h('a', 'sn-try-cta', 'Find my matches free', { href: '/app' }));
      });
    }

    form.addEventListener('submit', (e) => { e.preventDefault(); run(); });
    chips.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('.sn-try-chip');
      if (b) { q.value = b.textContent; run(); }
    });
    where.addEventListener('change', () => { if (q.value.trim()) run(); });
  }

  // Live counters: any element with data-stat="key" gets the number; the element's data-suffix is not needed, label it in HTML.
  async function loadStats(scope, base) {
    const els = (scope || document).querySelectorAll('[data-stat]');
    if (!els.length) return null;
    try {
      const d = await getJson(base || '', '/api/public/stats');
      els.forEach((el) => {
        const v = d[el.getAttribute('data-stat')];
        if (typeof v === 'number') { countUp(el, v); el.classList.add('is-live'); el.setAttribute('title', 'Updated ' + new Date(d.asOf).toLocaleTimeString()); }
      });
      return d;
    } catch { return null; } // keep whatever text the page shows by default
  }

  function auto() {
    document.querySelectorAll('[data-try-widget]').forEach((el) => mount(el));
    loadStats(document);
  }
  window.SnidgetTry = { mount, loadStats };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', auto); else auto();
})();
