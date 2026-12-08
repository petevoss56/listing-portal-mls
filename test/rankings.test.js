import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, fakeMlsGrid, rec } from './helpers.js';
import { runSync } from '../src/sync.js';
import { callTool } from '../src/tools.js';
import { companyName, companyKey, parseAliases } from '../src/rankings.js';

const sale = (o) => rec(Object.assign({ StandardStatus: 'Closed', CloseDate: '2026-05-01', ClosePrice: 200000, ListPrice: 200000, StreetNumber: '1', StreetName: 'Main' }, o));
const A = (k, n, ok, on) => ({ ListAgentKey: k, ListAgentMlsId: 'MRD' + k, ListAgentFullName: n, ListOfficeKey: ok, ListOfficeName: on });
const B = (k, n, ok, on) => ({ BuyerAgentKey: k, BuyerAgentMlsId: 'MRD' + k, BuyerAgentFullName: n, BuyerOfficeKey: ok, BuyerOfficeName: on });

function records() {
  return [
    // Jane lists and sells her own listing (both sides), Ruhl Davenport
    sale(Object.assign({ ClosePrice: 300000 }, A('J', 'Jane Lister', 'O1', 'Ruhl&Ruhl REALTORS Davenport'), B('J', 'Jane Lister', 'O1', 'Ruhl&Ruhl REALTORS Davenport'))),
    // Jane lists with co-agent Carl; Bob (Mel Foster) brings the buyer
    sale(Object.assign({ ClosePrice: 400000, CoListAgentKey: 'C', CoListAgentFullName: 'Carl Co' }, A('J', 'Jane Lister', 'O1', 'Ruhl&Ruhl REALTORS Davenport'), B('BOB', 'Bob Buyer', 'O3', 'Mel Foster Co. Moline'))),
    // Bob lists in Moline branch of Ruhl? no — Ruhl Moline agent Mia lists, unrepresented buyer
    sale(Object.assign({ ClosePrice: 150000 }, A('M', 'Mia Moline', 'O2', 'Ruhl&Ruhl REALTORS Moline'))),
    // Team under a brokerage, buyer is non-member
    sale(Object.assign({ ClosePrice: 250000, StateOrProvince: 'IA', CountyOrParish: 'Scott', City: 'Bettendorf' }, A('T', 'Tess Team', 'O4', 'QC Reserve - Real Broker, LLC'), B('NM', 'NON MEMBER', 'O9', 'Non-Member Office'))),
    // 2025 sale, out of range
    sale(Object.assign({ ClosePrice: 999000, CloseDate: '2025-12-31' }, A('J', 'Jane Lister', 'O1', 'Ruhl&Ruhl REALTORS Davenport'))),
    // IDX-only record, never counted
    sale(Object.assign({ ClosePrice: 888000, MlgCanUse: ['IDX'] }, A('J', 'Jane Lister', 'O1', 'Ruhl&Ruhl REALTORS Davenport'))),
    // Active listing, not a sale
    rec(Object.assign({ StandardStatus: 'Active', ListPrice: 500000 }, A('J', 'Jane Lister', 'O1', 'Ruhl&Ruhl REALTORS Davenport'))),
  ];
}

async function env() {
  const e = makeEnv();
  await runSync(e, { fetch: fakeMlsGrid(records(), 50).fetch, sleep: async () => {} });
  return e;
}

test('agent rankings count both sides, split co-agent sides, and skip other years, IDX-only and non-members', async () => {
  const e = await env();
  const r = await callTool(e, 'sales_rankings', { year: 2026 });
  assert.ok(r.source.includes('MLS GRID'));
  assert.equal(r.market.closed_sales, 4);
  assert.equal(r.market.closed_volume, 1100000);
  assert.equal(r.market.sales_without_buyer_agent, 1);
  const by = Object.fromEntries(r.results.map((x) => [x.name, x]));
  // Jane: 300k x2 sides + half of 400k listing side
  assert.equal(by['Jane Lister'].volume, 800000);
  assert.equal(by['Jane Lister'].units, 2.5);
  assert.equal(by['Jane Lister'].list_side_units, 1.5);
  assert.equal(by['Jane Lister'].buyer_side_units, 1);
  assert.equal(by['Carl Co'].volume, 200000);
  assert.equal(by['Bob Buyer'].volume, 400000);
  assert.equal(r.results[0].name, 'Jane Lister');
  assert.equal(r.results[0].rank, 1);
  assert.ok(!by['NON MEMBER'], 'non-members left out');
  assert.equal(r.excluded_non_members.entries, 1);

  const full = await callTool(e, 'sales_rankings', { year: 2026, co_agent_credit: 'full' });
  assert.equal(full.results.find((x) => x.name === 'Jane Lister').volume, 1000000);
});

test('company rankings combine branch offices and teams under one brand', async () => {
  const e = await env();
  const r = await callTool(e, 'sales_rankings', { year: 2026, group_by: 'company' });
  const ruhl = r.results.find((x) => x.name === 'Ruhl&Ruhl REALTORS');
  assert.ok(ruhl, JSON.stringify(r.results));
  // 300k both sides + 400k listing side + 150k listing side
  assert.equal(ruhl.volume, 1150000);
  assert.equal(ruhl.units, 4);
  assert.deepEqual(ruhl.offices_included.sort(), ['Ruhl&Ruhl REALTORS Davenport', 'Ruhl&Ruhl REALTORS Moline']);
  assert.ok(r.results.find((x) => x.name === 'Real Broker'));
  assert.ok(r.results.find((x) => x.name === 'Mel Foster Co.'));
  assert.equal(r.results[0].name, 'Ruhl&Ruhl REALTORS');

  const offices = await callTool(e, 'sales_rankings', { year: 2026, group_by: 'office' });
  assert.equal(offices.results.length, 4);
});

test('filters by city, county, state, side and sorts by units', async () => {
  const e = await env();
  const ia = await callTool(e, 'sales_rankings', { year: 2026, state: 'IA' });
  assert.equal(ia.market.closed_sales, 1);
  const scott = await callTool(e, 'sales_rankings', { year: 2026, counties: ['Scott County'] });
  assert.equal(scott.market.closed_sales, 1);
  const city = await callTool(e, 'sales_rankings', { year: 2026, cities: ['east moline'] });
  assert.equal(city.market.closed_sales, 3);
  const buyer = await callTool(e, 'sales_rankings', { year: 2026, sides: 'buyer' });
  assert.deepEqual(buyer.results.map((x) => x.name).sort(), ['Bob Buyer', 'Jane Lister']);
  const units = await callTool(e, 'sales_rankings', { year: 2026, sort_by: 'units', limit: 2 });
  assert.equal(units.results.length, 2);
  assert.equal(units.results[0].name, 'Jane Lister');
  const bad = await callTool(e, 'sales_rankings', { close_since: '2026-13' });
  assert.ok(bad.error);
});

test('company names: branches, teams, legal suffixes and aliases', () => {
  assert.equal(companyName('Ruhl&Ruhl REALTORS DeWitt'), 'Ruhl&Ruhl REALTORS');
  assert.equal(companyName('Mel Foster Co. Davenport'), 'Mel Foster Co.');
  assert.equal(companyName('RE/MAX Concepts Bettendorf'), 'RE/MAX Concepts');
  assert.equal(companyName('The Riverview Group - Epique Realty'), 'Epique Realty');
  assert.equal(companyName('3% Listing Company, LLC'), '3% Listing Company');
  assert.equal(companyName('NextHome QC Realty'), 'NextHome QC Realty');
  assert.equal(companyKey('Epique Realty'), companyKey('Epique Realty, LLC'.replace(', LLC', '')));
  const aliases = parseAliases('kw 1advantage=Keller Williams; keller williams=Keller Williams');
  assert.equal(companyName('KW 1Advantage', aliases), 'Keller Williams');
});
