// Agent Sales Tracker: closed-sales production rankings by agent, office or company.
//
// Counting rules (the usual MLS production-report conventions):
//  - Every closed sale has two sides. The listing side is credited to the listing agent and listing office,
//    the buyer side to the buyer's agent and buyer's office. An agent who represents both sides gets both.
//  - Volume is the close price for each side credited. Units are sides.
//  - Co-agents: by default a side with a co-agent is split 50/50 between the agent and co-agent
//    (co_agent_credit = "split"); "full" gives each of them the whole side.
//  - Offices and companies always get the whole side through the primary agent's office on the listing
//    (MRED doesn't send a co-agent's office), so co-agents never move volume between offices.
//  - Companies group offices by brand: "Ruhl&Ruhl REALTORS Davenport" and "Ruhl&Ruhl REALTORS Moline" are one
//    company; "QC Reserve - Real Broker, LLC" is Real Broker. COMPANY_ALIASES (wrangler.toml) fixes any odd ones.
// Only stored service-area listings, only Back Office records (MlgCanUse contains BO), only sales with a close price.
import { QC_CITIES, normCounty } from './config.js';

export const GROUPS = ['agent', 'office', 'company'];
const NON_MEMBER = /non[\s-]*(mls|member|board|mred)|^unknown|no (agent|broker)|unrepresented|^none$|^n\/a$|^na$/i;
export const isNonMember = (name) => !name || NON_MEMBER.test(String(name).trim());

// Words that end an office name and only say which branch it is.
const BRANCH_WORDS = [...new Set([...QC_CITIES.IA, ...QC_CITIES.IL, 'quad cities', 'qc', 'iowa city', 'cedar rapids', 'dubuque', 'galesburg',
  'kewanee', 'macomb', 'sterling', 'rockford', 'peoria', 'chicago', 'downtown', 'office', 'branch', 'main office', 'ia', 'il', 'iowa', 'illinois'])]
  .sort((a, b) => b.length - a.length);
const LEGAL = /[\s,]*(llc|l\.l\.c\.?|inc\.?|incorporated|ltd\.?|pllc|lc|corp\.?|corporation)\s*$/i;

/** "pattern=Company;pattern=Company" -> [[pattern, Company]]; a pattern matches anywhere in the office name, any case. */
export function parseAliases(s) {
  return String(s || '').split(';').map((x) => x.trim()).filter(Boolean).map((pair) => {
    const i = pair.indexOf('=');
    return i > 0 ? [pair.slice(0, i).trim().toLowerCase(), pair.slice(i + 1).trim()] : null;
  }).filter((p) => p && p[0] && p[1]);
}

/** Company (brand) name for an office name. */
export function companyName(office, aliases) {
  const raw = String(office || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  for (const [pat, name] of aliases || []) if (lower.includes(pat)) return name;
  // "Team Name - Brokerage" -> the brokerage
  let name = raw.includes(' - ') ? raw.slice(raw.lastIndexOf(' - ') + 3) : raw;
  let prev;
  do {
    prev = name;
    name = name.replace(LEGAL, '').trim().replace(/[\s,\-–/]+$/, '');
    const l = name.toLowerCase();
    for (const w of BRANCH_WORDS) {
      if (l.endsWith(' ' + w) || l.endsWith('-' + w) || l.endsWith(',' + w)) { name = name.slice(0, name.length - w.length).trim().replace(/[\s,\-–/]+$/, ''); break; }
    }
  } while (name !== prev && name.length > 2);
  return name || raw;
}
export const companyKey = (name) => String(name || '').toLowerCase().replace(/&/g, ' and ').replace(/\b(realtors?|realty|real estate|the|co|company)\b/g, '').replace(/[^a-z0-9%]/g, '');

const ATTACHED = (col) => `(${col} LIKE '%condo%' OR ${col} LIKE '%town%' OR ${col} LIKE '%duplex%' OR ${col} LIKE '%co-op%' OR ${col} LIKE '%coop%' OR (${col} LIKE '%attached%' AND ${col} NOT LIKE '%detached%'))`;
const normCity = (c) => String(c || '').toLowerCase().replace(/[^a-z]/g, '');
const round = (v) => Math.round(v || 0);
const r1 = (v) => Math.round((v || 0) * 10) / 10;

/** WHERE clause for the closed sales being ranked. */
function salesFilter(o) {
  const where = ["status = 'Closed'", "(can_use IS NULL OR can_use LIKE '%BO%')", 'close_price > 0', 'close_date >= ?', 'close_date <= ?'];
  const args = [o.since, o.until];
  const place = [];
  if (o.cities && o.cities.length) {
    place.push(`lower(replace(replace(replace(city, ' ', ''), '-', ''), '.', '')) IN (${o.cities.map(() => '?').join(', ')})`);
    args.push(...o.cities.map(normCity));
  }
  if (o.zips && o.zips.length) { place.push(`zip IN (${o.zips.map(() => '?').join(', ')})`); args.push(...o.zips.map((z) => String(z).slice(0, 5))); }
  if (o.counties && o.counties.length) {
    place.push(`trim(replace(lower(COALESCE(county, '')), ' county', '')) IN (${o.counties.map(() => '?').join(', ')})`);
    args.push(...o.counties.map(normCounty));
  }
  if (place.length) where.push(`(${place.join(' OR ')})`);
  if (o.state) { where.push('state = ?'); args.push(o.state); }
  if (o.minPrice != null) { where.push('close_price >= ?'); args.push(o.minPrice); }
  if (o.maxPrice != null) { where.push('close_price <= ?'); args.push(o.maxPrice); }
  if (o.kind && o.kind !== 'any') {
    const sub = "lower(COALESCE(property_subtype, ''))";
    where.push(o.kind === 'attached' ? ATTACHED(sub) : `NOT ${ATTACHED(sub)}`);
  }
  return { where: where.join(' AND '), args };
}

/**
 * Rankings. o: { group, since, until, cities, zips, counties, state, minPrice, maxPrice, kind, sides, coAgentCredit,
 * sortBy, limit, aliases }.
 */
export async function salesRankings(db, o) {
  const { where, args } = salesFilter(o);
  const base = `WITH base AS (SELECT * FROM listings WHERE ${where})`;
  const market = (await db.prepare(`${base} SELECT COUNT(*) AS sales, SUM(close_price) AS volume,
    SUM(CASE WHEN buyer_agent_key IS NULL AND buyer_agent_name IS NULL THEN 1 ELSE 0 END) AS no_buyer_agent FROM base`).bind(...args).first()) || {};
  const wantList = o.sides !== 'buyer', wantBuyer = o.sides !== 'list';
  const co = o.coAgentCredit === 'full' ? '1.0' : '0.5';
  const parts = [];
  if (o.group === 'agent') {
    const side = (who, coWho, office, s, isCo) => `SELECT COALESCE(${who}_key, 'name:' || lower(${who}_name)) AS k, ${who}_name AS nm, ${who}_mls_id AS mid,
      ${office ? office : 'NULL'} AS office, close_date AS d, close_price AS p, '${s}' AS side,
      ${isCo ? co : `CASE WHEN ${coWho}_key IS NOT NULL OR ${coWho}_name IS NOT NULL THEN ${co} ELSE 1.0 END`} AS sh
      FROM base WHERE ${who}_key IS NOT NULL OR ${who}_name IS NOT NULL`;
    if (wantList) parts.push(side('list_agent', 'co_list_agent', 'list_office', 'L'), side('co_list_agent', null, null, 'L', true));
    if (wantBuyer) parts.push(side('buyer_agent', 'co_buyer_agent', 'buyer_office_name', 'B'), side('co_buyer_agent', null, null, 'B', true));
  } else {
    const side = (keyCol, nameCol, mlsCol, s, who) => `SELECT COALESCE(${keyCol}, 'name:' || lower(${nameCol})) AS k, ${nameCol} AS nm, ${mlsCol} AS mid,
      NULL AS office, close_date AS d, close_price AS p, '${s}' AS side, 1.0 AS sh
      FROM base WHERE (${keyCol} IS NOT NULL OR ${nameCol} IS NOT NULL) AND (${who}_key IS NOT NULL OR ${who}_name IS NOT NULL)`;
    if (wantList) parts.push(side('list_office_key', 'list_office', 'list_office_mls_id', 'L', 'list_agent'));
    if (wantBuyer) parts.push(side('buyer_office_key', 'buyer_office_name', 'buyer_office_mls_id', 'B', 'buyer_agent'));
  }
  const sql = `${base}, sides AS (${parts.join(' UNION ALL ')})
    SELECT k, MAX(nm) AS nm, MAX(mid) AS mid, MAX(d || '|' || COALESCE(office, '')) AS last_office,
      SUM(p * sh) AS volume, SUM(sh) AS units,
      SUM(CASE WHEN side = 'L' THEN sh ELSE 0 END) AS list_units, SUM(CASE WHEN side = 'B' THEN sh ELSE 0 END) AS buyer_units,
      SUM(CASE WHEN side = 'L' THEN p * sh ELSE 0 END) AS list_volume, SUM(CASE WHEN side = 'B' THEN p * sh ELSE 0 END) AS buyer_volume
    FROM sides GROUP BY k`;
  let rows = ((await db.prepare(sql).bind(...args).all()).results) || [];

  // Names from the rosters (current agent/office names beat the text on old listings).
  const keyed = rows.filter((r) => !String(r.k).startsWith('name:')).map((r) => r.k);
  const roster = new Map();
  for (let i = 0; i < keyed.length; i += 90) {
    const chunk = keyed.slice(i, i + 90);
    const q = o.group === 'agent'
      ? `SELECT member_key AS k, full_name AS nm, mls_id AS mid, office_name AS office, status FROM agents WHERE member_key IN (${chunk.map(() => '?').join(', ')})`
      : `SELECT office_key AS k, name AS nm, mls_id AS mid, NULL AS office, status FROM offices WHERE office_key IN (${chunk.map(() => '?').join(', ')})`;
    for (const r of ((await db.prepare(q).bind(...chunk).all()).results) || []) roster.set(r.k, r);
  }
  let excluded = { names: 0, units: 0, volume: 0 };
  rows = rows.map((r) => {
    const m = roster.get(r.k);
    const lastOffice = r.last_office ? String(r.last_office).split('|').slice(1).join('|') || null : null;
    return {
      key: r.k, name: (m && m.nm) || r.nm, mls_id: (m && m.mid) || r.mid || null,
      office: o.group === 'agent' ? (m && m.office) || lastOffice : undefined,
      volume: r.volume, units: r.units, list_units: r.list_units, buyer_units: r.buyer_units, list_volume: r.list_volume, buyer_volume: r.buyer_volume,
    };
  }).filter((r) => {
    if (!isNonMember(r.name)) return true;
    excluded.names++; excluded.units += r.units; excluded.volume += r.volume;
    return false;
  });

  if (o.group === 'company') {
    const byCo = new Map();
    for (const r of rows) {
      const name = companyName(r.name, o.aliases);
      const k = companyKey(name) || r.key;
      const c = byCo.get(k) || { key: k, names: new Map(), offices: [], volume: 0, units: 0, list_units: 0, buyer_units: 0, list_volume: 0, buyer_volume: 0 };
      for (const f of ['volume', 'units', 'list_units', 'buyer_units', 'list_volume', 'buyer_volume']) c[f] += r[f];
      c.names.set(name, (c.names.get(name) || 0) + r.volume);
      c.offices.push({ name: r.name, volume: r.volume });
      byCo.set(k, c);
    }
    rows = [...byCo.values()].map((c) => Object.assign(c, {
      name: [...c.names.entries()].sort((a, b) => b[1] - a[1])[0][0],
      offices: c.offices.sort((a, b) => b.volume - a.volume).map((x) => x.name),
    }));
  }

  const by = o.sortBy === 'units' ? (a, b) => b.units - a.units || b.volume - a.volume : (a, b) => b.volume - a.volume || b.units - a.units;
  rows.sort(by);
  const totalSideVolume = (market.volume || 0) * ((wantList ? 1 : 0) + (wantBuyer ? 1 : 0));
  let rank = 0, prev = null;
  const ranked = rows.slice(0, o.limit).map((r, i) => {
    const val = o.sortBy === 'units' ? r.units : r.volume;
    if (prev === null || val !== prev) rank = i + 1;
    prev = val;
    const out = { rank, name: r.name };
    if (o.group === 'agent') Object.assign(out, { mls_id: r.mls_id, office: r.office });
    if (o.group === 'office') out.mls_id = r.mls_id;
    Object.assign(out, {
      volume: round(r.volume), units: r1(r.units), list_side_units: r1(r.list_units), buyer_side_units: r1(r.buyer_units),
      list_side_volume: round(r.list_volume), buyer_side_volume: round(r.buyer_volume),
      avg_price: r.units ? round(r.volume / r.units) : null,
      share_of_market_pct: totalSideVolume ? Math.round((r.volume / totalSideVolume) * 10000) / 100 : null,
    });
    if (o.group === 'company') { out.offices_included = r.offices.slice(0, 12); if (r.offices.length > 12) out.more_offices = r.offices.length - 12; }
    return out;
  });
  return {
    market: { closed_sales: market.sales || 0, closed_volume: round(market.volume), sales_without_buyer_agent: market.no_buyer_agent || 0 },
    ranked_count: rows.length, results: ranked, excluded_non_members: excluded.names ? { entries: excluded.names, units: r1(excluded.units), volume: round(excluded.volume) } : null,
  };
}
