// Plain-English analytics summary.   DATABASE_URL=... node scripts/analytics-report.ts [days=7]
// Read-only. Prints visitors, sources, the sign-up journey with drop-off, devices, pages and a daily trend.
import { renderText, buildReport } from '../src/analytics-report.ts';
import { createPool } from '../src/db.ts';

const url = process.env.DATABASE_URL;
if (!url) { console.error('Set DATABASE_URL (the Supabase connection string).'); process.exit(2); }
const days = [1, 7, 14, 30, 90, 365].includes(Number(process.argv[2])) ? Number(process.argv[2]) : 7;
const pool = createPool(url, 1);
try { console.log(renderText(await buildReport(pool, days))); } finally { await pool.end(); }
