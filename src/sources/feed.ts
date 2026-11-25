// Tiny dependency-free RSS 2.0 / RSS 1.0 (RDF) / Atom parser, plus helpers shared by the feed sources.
import fs from 'node:fs';
import path from 'node:path';
import { SECRETS_DIR } from '../paths.ts';
import { decodeEntities } from '../text.ts';

export interface FeedItem {
  title: string;
  link: string;
  guid: string;
  /** HTML (or text) body: content:encoded > description > Atom content/summary. */
  html: string;
  /** Raw date string as found (pubDate, dc:date, published, updated). */
  date: string | null;
  categories: string[];
  /** The raw XML of the item, for site-specific tags (see `tag`). */
  raw: string;
}

/** Text of the first <name ...>...</name> element in `xml` (CDATA unwrapped, entities decoded once). */
export function tag(xml: string, name: string): string | null {
  const esc = name.replace(/[.:-]/g, (c) => '\\' + c);
  const m = xml.match(new RegExp(`<${esc}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc}>`, 'i'));
  if (!m) return null;
  return unwrap(m[1]);
}

/** All values of a repeated element. */
export function tags(xml: string, name: string): string[] {
  const esc = name.replace(/[.:-]/g, (c) => '\\' + c);
  return [...xml.matchAll(new RegExp(`<${esc}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc}>`, 'gi'))].map((m) => unwrap(m[1])).filter(Boolean);
}

function unwrap(s: string): string {
  // A literal "]]>" inside CDATA is written "]]]]><![CDATA[>": join such split sections first.
  const joined = s.replace(/\]\]>\s*<!\[CDATA\[/g, '');
  const whole = joined.match(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/);
  if (whole && !whole[1].includes('<![CDATA[')) return whole[1].trim();
  return decodeEntities(joined.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim();
}

export function parseFeed(xml: string): FeedItem[] {
  const out: FeedItem[] = [];
  const blocks = xml.match(/<(item|entry)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi) ?? [];
  for (const raw of blocks) {
    const atomLink =
      raw.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i) ?? raw.match(/<link\b[^>]*href=["']([^"']+)["']/i);
    const link = (tag(raw, 'link') || (atomLink ? decodeEntities(atomLink[1]) : '') || '').trim();
    const rdfAbout = raw.match(/rdf:about=["']([^"']+)["']/i);
    out.push({
      title: tag(raw, 'title') ?? '',
      link,
      guid: tag(raw, 'guid') || tag(raw, 'id') || (rdfAbout ? decodeEntities(rdfAbout[1]) : '') || link,
      html: tag(raw, 'content:encoded') || tag(raw, 'description') || tag(raw, 'content') || tag(raw, 'summary') || '',
      date: tag(raw, 'pubDate') || tag(raw, 'dc:date') || tag(raw, 'published') || tag(raw, 'updated') || null,
      categories: tags(raw, 'category').map((c) => decodeEntities(c)),
      raw,
    });
  }
  return out;
}

/** Reads an API key from the environment or secrets/<name>-key.txt. Returns null when none is set. */
export function readKey(name: string, envVar: string): string | null {
  const env = process.env[envVar]?.trim();
  if (env) return env;
  const file = path.join(SECRETS_DIR, `${name}-key.txt`);
  try {
    const k = fs.readFileSync(file, 'utf8').trim();
    return k || null;
  } catch {
    return null;
  }
}

/** Stable short id from a URL: last numeric run or the path, without query. */
export function idFromUrl(url: string): string {
  const clean = url.split(/[?#]/)[0].replace(/\/+$/, '');
  return clean.replace(/^https?:\/\/[^/]+\//, '') || url;
}
