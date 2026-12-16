import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DB } from '../db/connection.js';
import { countyKey, lookupZip } from './county.js';

// Towns to search Twilio near (New number → Near a town). Data: data/towns.json (every town in the ZIP list, placed at
// the middle of its ZIP codes, Census 2023). Matching forgives capitals, spaces, punctuation, St/Saint, Ft/Fort,
// Mt/Mount and a letter or two off, so "laporte" finds La Porte and "fortwayne" finds Fort Wayne.

export interface Town { name: string; state: string; county: string; lat: number; lng: number }

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = [path.resolve(here, '../data/towns.json'), path.resolve(here, '../../../src/server/data/towns.json')].find((f) => fs.existsSync(f));

let towns: (Town & { key: string })[] | null = null;
function load() {
  if (towns) return towns;
  const raw = DATA_FILE ? (JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) as { towns: [string, string, string, number, number][] }).towns : [];
  towns = raw.map(([name, state, county, lat, lng]) => ({ name, state, county, lat, lng, key: townKey(name) }));
  return towns;
}

/** A town name reduced so spelling differences don't matter: "St. Joe" and "saint joe" are both "stjoe". */
export function townKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/\bsaint\b/g, 'st')
    .replace(/\bsainte\b/g, 'ste')
    .replace(/\bfort\b/g, 'ft')
    .replace(/\bmount\b/g, 'mt')
    .replace(/[^a-z0-9]/g, '');
}

/** Letters to change, add or drop to turn a into b. */
function edits(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!;
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = d[j]!;
      d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return d[b.length]!;
}

/**
 * Towns matching what you typed, best first: a 5-digit ZIP finds its town; otherwise exact, then starts-with, then
 * contains, then one or two letters off. "Town, ST" or "Town ST" narrows to that state. Towns in counties you have
 * leads in come first among equals.
 */
export function searchTowns(db: DB, typed: string, limit = 8): Town[] {
  const all = load();
  const zip = /^\s*(\d{5})\s*$/.exec(typed);
  if (zip) {
    const z = lookupZip(zip[1]);
    return z ? all.filter((t) => t.state === z.state && t.key === townKey(z.place)).slice(0, 1).map(strip) : [];
  }
  let text = typed.trim();
  let state: string | null = null;
  const st = /^(.*\S)[\s,]+([A-Za-z]{2})$/.exec(text);
  if (st && all.some((t) => t.state === st[2]!.toUpperCase())) {
    text = st[1]!;
    state = st[2]!.toUpperCase();
  }
  const q = townKey(text);
  if (q.length < 2) return [];
  const yours = new Set((db.prepare('SELECT DISTINCT county_key FROM lead WHERE county_key IS NOT NULL').all() as { county_key: string }[]).map((r) => r.county_key));
  const allowed = q.length >= 8 ? 2 : q.length >= 4 ? 1 : 0;
  const scored: { t: Town & { key: string }; score: number }[] = [];
  for (const t of all) {
    if (state && t.state !== state) continue;
    let score: number;
    if (t.key === q) score = 0;
    else if (t.key.startsWith(q)) score = 1;
    else if (t.key.includes(q)) score = 2;
    else {
      if (!allowed) continue;
      const e = Math.min(edits(q, t.key.slice(0, q.length)), edits(q, t.key));
      if (e > allowed) continue;
      score = 2 + e;
    }
    if (yours.has(countyKey(t.state, t.county))) score -= 0.5;
    scored.push({ t, score });
  }
  return scored
    .sort((a, b) => a.score - b.score || a.t.name.length - b.t.name.length || a.t.name.localeCompare(b.t.name) || a.t.state.localeCompare(b.t.state))
    .slice(0, limit)
    .map((x) => strip(x.t));
}

const strip = ({ name, state, county, lat, lng }: Town): Town => ({ name, state, county, lat, lng });

/** Miles between two points (good enough for "about 12 mi away"). */
export function milesBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}
