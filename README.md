# 3% Listing Co. — MLS Comps Connector

Keeps a private copy of MRED listings for the Quad Cities (from MLS Grid) and lets Claude and the Listing Portal run CMAs on it using the 3% Listing Co. Step 1 rules.

- **Hourly-ish sync** (every 15 minutes) from MLS Grid, Broker Back Office subscription, source `mred`
- **Only the service area is stored:** Scott, Muscatine, Cedar and Clinton Counties IA; Rock Island and Henry Counties IL (change `SERVICE_AREA` in `wrangler.toml`; adding a county re-downloads the history once so its past sales are included)
- **Only records the MLS allows for Back Office use** are used for comps (`MlgCanUse` contains `BO`)
- **Never mixes Iowa and Illinois comps**
- **One key per person**, and every tool call is logged with who ran it
- **Agent and office rosters** (MLS Grid `Member` and `Office` resources) are synced too, and every listing stores its listing, co-listing, buyer and co-buyer agent IDs and offices. This is the base for agent contact lookups and the Agent Sales Tracker.

## Tools Claude gets

| Tool | What it does |
|---|---|
| `run_cma` | Full Step 1 CMA: 5–8 sold comps and 3–4 actives (at each distance it looks back 6, then 12 months before widening the radius, up to 12 mi by default; sales outside the bedroom rule are kept but flagged and listed after matching ones), adjustments, value, $10k range, recommended price, confidence score with concerns, top 3 competitors |
| `find_sold_comps` | Closed sales near an address, best matches first |
| `find_active_listings` | Active / coming soon / pending listings near an address |
| `get_listing` | One listing by MLS number, including remarks and the listing/buyer agents with contact info |
| `search_listings_by_address` | Past and current MLS records for an address |
| `find_agent` | Agent contact info (email, phones, office) by name, MLS ID or office, plus their last-12-month activity in the service area. In-house use only. |
| `find_listings_by_status` | Prospecting lists: listings in chosen cities or ZIP codes by status (expired, canceled, withdrawn, stale actives, ...), filtered by price, the date the listing reached its status, days on market and price cuts. Expired/canceled listings whose address has since been relisted or sold are left out. 25 per page, up to `STATUS_SEARCH_MAX_TOTAL` per search. In-house use only. |
| `sales_rankings` | Agent Sales Tracker: ranks agents, offices or companies by closed volume or units for a year or date range, both sides counted, filterable by city, ZIP, county, state, price and property type. In-house use only. |
| `publish_presentation` | Puts a client listing presentation built in the Listing Portal on the client-link site (`present.listforthree.com`) and returns its link. Publishing the same file name again updates it. |
| `unpublish_presentation` | Takes a client presentation off the site. Only the agent who published it, or an admin (broker), can. |
| `list_presentations` | Your live client presentations with links and removal dates (`all=true` shows every agent's, admins only) |
| `sync_status` | How current the data is, record counts, recent usage |

The Listing Portal can call the same tools at `POST /api/tools/<tool name>` with the same key.

## Setup (one time)

You'll need: your MLS Grid access token, a Cloudflare account, and about 30 minutes.

1. **Cloudflare plan.** In Cloudflare, switch Workers to the **Workers Paid** plan. The free plan doesn't allow enough processing time per sync run.
2. **Create the database.** In the Cloudflare dashboard, go to **Storage & Databases → D1**, choose **Create**, and name it `listing-portal-mls`. Its Database ID is already in `wrangler.toml`.
3. **Deploy from GitHub.** In **Workers & Pages**, choose **Create**, then **Import a repository**, and pick `petevoss56/listing-portal-mls`. Keep the default build settings; it reads everything from `wrangler.toml`. Cloudflare redeploys automatically whenever this repo changes.
4. **Add the two secrets.** In the Worker, go to **Settings → Variables and Secrets** and add two values, both as type **Secret**:
   - `MLSGRID_TOKEN`: your MLS Grid token.
   - `CONNECTOR_KEYS`: one entry per person, as `name:key` pairs separated by commas, e.g. `pete:<key>,chris:<key>`. Make each key a random 40+ character password from your password manager. Don't send keys or the token in chat.
5. **Before the first import, email support@mlsgrid.com** and ask for an initial-import "grace period". MLS Grid's Best Practices Guide asks for this so a large first download doesn't hit the normal rate limits.
6. **Let the first import run.** The sync runs every 15 minutes. The first full import of MRED residential data may take several runs. Ask Claude to call `sync_status` to watch progress. Your Worker's address is shown in Cloudflare and looks like `https://listing-portal-mls.<your-subdomain>.workers.dev`. Opening `/health` there should show `"ok": true`.
7. **Connect Claude (Pro plan).** In Claude, open **Customize → Connectors**, choose **+ Add**, then **Add custom connector**:
   - Name: `3% MLS Comps`
   - URL: `https://listing-portal-mls.<your-subdomain>.workers.dev/mcp`
   - Authentication: **No sign in**
   - Request header: `Authorization` = `Bearer <your key from step 4>`
8. **Test it:** ask Claude to "run a CMA on 709 40th Ave, East Moline IL."

**Adding an agent later:** add `name:key` to `CONNECTOR_KEYS` and give the agent their key. **Removing one:** delete their entry. On a Claude Team plan, the Owner adds the connector once for everyone.

## Client presentation publishing (one-time setup)

Agents click **Publish** in the Listing Portal; the Worker commits the page to the presentations repo with one GitHub token, so agents never need GitHub accounts. Every publish and removal is in the usage log under the agent's key name, and pages are removed automatically after `PRESENTATIONS_MAX_DAYS`.

1. In GitHub, go to **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
   - Name: `listing-portal-mls publishing`. Expiration: 1 year (set a reminder to renew it).
   - Repository access: **Only select repositories** → `listforthree-presentations`.
   - Permissions → Repository permissions → **Contents: Read and write**. Leave everything else at No access.
2. In Cloudflare, open this Worker → **Settings → Variables and Secrets → Add**, type **Secret**, name `GITHUB_TOKEN`, and paste the token. Don't paste it in chat.
3. Test: ask Claude to "list my published presentations". An empty list (not a setup error) means it's working.

When the token expires, publishing returns "GitHub rejected the publishing token"; make a new one the same way and replace the secret.

## Settings (`wrangler.toml` → `[vars]`)

| Setting | Default | Meaning |
|---|---|---|
| `ORIGINATING_SYSTEM` | `mred` | MLS Grid source |
| `SERVICE_AREA` | `IA:Scott;IA:Muscatine;IA:Cedar;IA:Clinton;IL:Rock Island;IL:Henry` | State:County pairs to keep. When it changes, the next syncs re-download the history once (paced, like the field backfill) so added counties get their past listings. |
| `SYNC_PROPERTY_TYPES` | `Residential` | Property types pulled from MLS Grid |
| `ADMIN_AGENTS` | `pete` | Key names allowed to run `POST /admin/sync` |
| `AI_ACCESS_ENABLED` | `true` | Set to `false` to cut off Claude's access immediately (the Listing Portal API keeps working) |
| `KEY_PREFIX` | `MRD` | MLS Grid prefix on MRED key fields, removed before display |
| `MAX_RESULTS` | `25` | Most listings any one search returns |
| `STATUS_SEARCH_MAX_TOTAL` | `200` | Most results one `find_listings_by_status` search can page through (25 per page) |
| `SYNC_PAGE_SIZE` / `SYNC_MAX_PAGES` | `5000` / `10` | Records per request / requests per 15-minute run (at most 40 requests an hour) |
| `INITIAL_IMPORT_MAX_PAGES` | `10` | Requests per run during the first import only. Raise to `300` while MLS Grid has granted a grace period; afterwards runs drop back to `SYNC_MAX_PAGES` automatically. |
| `ALLOW_LARGER_REQUESTS` | `false` | Whether to retry with bigger full-record downloads if MLS Grid rejects the slim request |
| `COMPANY_ALIASES` | (empty) | Agent Sales Tracker: `part of office name=Company` pairs, separated by `;`, for offices that don't group into the right company on their own |
| `PRESENTATIONS_REPO` / `PRESENTATIONS_BRANCH` | `petevoss56/listforthree-presentations` / `main` | GitHub repo and branch that GitHub Pages serves the client presentations from |
| `PRESENTATIONS_BASE_URL` | `https://present.listforthree.com` | Public address of that site; links are `<base>/<file name without .html>` |
| `PRESENTATIONS_MAX_DAYS` | `90` | Days a presentation stays live after it was last published; a daily cleanup (8:41 UTC) removes older ones |

## Agent data

- Each sync run first brings listings up to date, then pulls agent (`Member`) and office (`Office`) changes, using the same checkpoint-and-resume rules as listings. All MRED agents and offices are kept (a few tens of thousands of small rows), since agents from anywhere in MRED can list or sell in the service area.
- If the MLS Grid subscription doesn't include those resources, listings keep syncing normally and `sync_status` shows the error under `agent_roster`.
- **One-time backfill.** Listings stored before agent IDs were added are re-downloaded once, on their own checkpoint, using whatever request budget is left each run (about 7 of the 10 requests per run). It runs alongside the normal sync and finishes on its own; `sync_status` shows `listing_agent_ids: complete` when done. To speed it up, an admin can `POST /admin/sync?pages=50`.
- Activity counts in `find_agent` cover only the stored service-area listings.

## Prospecting searches (`find_listings_by_status`)

- **Status date.** Each listing stores the date it reached its current status (MLS Grid `StatusChangeTimestamp`, else `OffMarketDate`). If the MLS sends neither, the listing's last-modified date stands in. "Expired in the last 90 days" uses this date.
- **One-time backfill.** Version 0.3.0 adds the status date, so existing listings are re-downloaded once on the same paced backfill used for agent IDs (it uses the request budget left over each run and finishes on its own). `sync_status` shows `status_dates: complete` when done; until then results carry a note and fall back to the last-modified date.
- **Relisted or sold:** an expired, canceled, withdrawn or held listing is left out when the same address has a newer active, pending or closed listing. Pass `include_relisted: true` to keep them.
- **Canceled is not the same as expired.** A canceled or withdrawn listing can still be under a listing agreement with the listing brokerage, so results include a reminder to confirm the agreement has ended before contacting the owner.
- **Caps:** 25 results per page, and paging stops at `STATUS_SEARCH_MAX_TOTAL` (200) per search, so the feed can't be copied through the tool. A city or ZIP is required.

## Agent Sales Tracker (`sales_rankings`)

- **Both sides count.** The listing side is credited to the listing agent and listing office, the buyer side to the buyer's agent and buyer's office. An agent on both sides of a sale gets both, so a full ranking adds up to twice the market volume.
- **Volume** is the close price for each side credited; **units** are sides.
- **Co-agents:** a side with a co-agent is split 50/50 between them by default (`co_agent_credit: "full"` gives each the whole side). Offices and companies always get the whole side through the primary agent's office, since MRED doesn't send a co-agent's office.
- **Companies** combine branch offices and teams under one brand by office name: city names at the end are dropped ("Ruhl&Ruhl REALTORS Moline" → Ruhl&Ruhl REALTORS), a team's brokerage after " - " is used ("QC Reserve - Real Broker, LLC" → Real Broker), and LLC/Inc. are ignored. Each company lists the offices it combined. Fix any that group wrong with `COMPANY_ALIASES` in `wrangler.toml`, e.g. `"kw 1advantage=Keller Williams;keller williams=Keller Williams"`.
- **Left out:** non-member / non-MLS entries, sales without a close price, and records not licensed for Back Office use. Sales with no buyer's agent recorded are counted in the market total, but that buyer side is credited to no one.
- The agent's office shown is their current office in the MLS roster.
- Only stored service-area listings (residential) are counted.

## How the valuation works

- **Indicated value:** `(price + adjustments) ÷ comp sq ft × subject sq ft`. Results are weighted toward closer, more similar, more recent sales.
- **Adjustments:** condition grade step by size tier ($5k/$10k/$15k/$20k/$25k), $10k per full bath, $5k per half bath, $10k per garage stall, finished basement at $70 per sf ($35 per sf for homes more than 30 years old; each home's basement is valued at its own rate).
- **Eligibility:** bedroom eligibility from the Listing Portal brief. Age is only a criterion for new construction (a subject 5 years old or newer prefers comps 10 years old or newer); past that, any age can be a comp and the agent decides. Comps are always from the same state.
- **Condition:** the MLS doesn't record condition, so comps start at the subject's grade. Pass `comp_grades` (for example `{"12345678": "B"}`) after reviewing photos.
- **Square footage:** uses above-grade sq ft when the MLS reports it; otherwise total living area, and it says so in the concerns.

## Compliance notes (MLS GRID Data License Agreement and AI Use Addendum)

Built in:
- **Sync follows the Best Practices Guide:**
  - one request at a time, at most 2 per second, gzip,
  - resumes from the newest timestamp after any error and never starts over,
  - records marked `MlgCanView = false` are deleted on the next sync.
- **Only Back Office records are used:** only records whose `MlgCanUse` allows Back Office (`BO`) are used for comps.
- **MLS prefixes removed:** the MLS prefix is removed from MLS numbers before display.
- **Attribution (Addendum 3(d)):** every response names MRED and MLS GRID as the source, and every listing carries its listing office.
- **Access can be cut off (Addendum 3(c)):** each person has their own key and can be removed individually, and `AI_ACCESS_ENABLED = "false"` cuts off Claude's access to the data immediately.
- **No bulk copying (Addendum 3(e)):** results are capped (`MAX_RESULTS`) so the feed can't be reproduced through the tools.
- **No photos stored.**
- **Every call is logged** with who made it (`usage_log`).

Your responsibility outside the code:
- **Which AI uses are authorized.** The AI Use Addendum allows AI use for *Permitted Marketing Use*, which includes listing presentation materials and prospective listing intelligence, and for *Permitted Search/Response Use*, which requires IDX or VOW licenses. Anything else needs written MLS approval. Get MRED's written confirmation that AI-assisted CMAs under this subscription are allowed.
- **Data retention and training (Addendum 3(a)–(b)).** MLS data may not be kept by an AI tool beyond the request, or used for training. Keep Claude's model-training setting off, don't save MLS details to Claude memory or projects, and consider a plan with retention controls.
- **End-user terms (Addendum 4(a)).** Agent terms of use must prohibit scraping and non-compliant AI use.
- **Breach notice.** Report any security breach to MLS GRID within 24 hours (License V(a)).
- **If the license ends,** destroy the data: delete the D1 database.

## Development

```
npm test        # runs the test suite (Node 22+, no install needed)
npm run deploy  # manual deploy with Wrangler (normally Cloudflare deploys from GitHub)
```

Code: `src/sync.js` (MLS Grid replication), `src/cma.js` (Step 1 rules), `src/tools.js` (tool definitions), `src/mcp.js` (Claude connector protocol), `src/index.js` (routes, keys, cron), `src/db.js` (database).
