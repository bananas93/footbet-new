# Match Sync with API-Football

The admin panel can pull kickoff times and scores from API-Football instead of typing them by hand.

## Where it lives

Admin → Матчі → **Синхронізувати з API**.

The dialog lets you choose:

- scope: selected rows, current page, or every match under the active filters
- what to update: kickoff date/time, score and status
- whether to skip matches already marked `Finished` in the DB
- whether to send a push notification when a score changes

Matches are matched by `matches.api_fixture_id`. Rows without that ID are skipped and reported.

## How data flows

1. The admin client collects the fixture IDs for the chosen matches.
2. Fixtures are fetched through a Supabase Edge Function, so the API key never reaches the browser.
   - Preferred: `football-sync` — one call for up to 100 fixtures (20 per upstream API request).
   - Fallback: `football-details` — one call per match. Used automatically when `football-sync` is not
     deployed. It works, but it is slower and burns more API quota, and the dialog warns about it.
3. The client applies the sync rules and writes `match_date`, `status`, `home_score`, `away_score`
   through the normal `matches` update path (same columns the manual edit form writes), so prediction
   points are recalculated exactly as they are after a manual score edit.

## Sync rules

| API `status.short`              | Effect                                                     |
| ------------------------------- | ---------------------------------------------------------- |
| `TBD`, `NS`                     | date only, score and status untouched                        |
| `1H`, `HT`, `2H`, `ET`, `BT`, `P`, `LIVE`, `INT`, `SUSP` | status → `Live`, score updated           |
| `FT`, `AET`, `PEN`, `AWD`, `WO` | status → `Finished`, score updated                           |
| `PST`                           | date only, reported as postponed                             |
| `CANC`, `ABD`                   | nothing written, reported for manual review                  |

Other notes:

- A kickoff change under 60 seconds is ignored.
- A match is never downgraded from `Finished` back to `Scheduled` by the sync.
- Every match gets a per-row result in the dialog: updated (with the exact diff), unchanged, skipped, or error.

## Deploying `football-sync`

The function is in `supabase/functions/football-sync/index.ts`.

```bash
supabase functions deploy football-sync
```

Secrets (set once per project):

```bash
supabase secrets set FOOTBALL_API_KEY=<your api-football key>
# optional, defaults to https://v3.football.api-sports.io
supabase secrets set FOOTBALL_API_BASE_URL=https://v3.football.api-sports.io
```

The function also accepts `API_FOOTBALL_KEY`, `APIFOOTBALL_KEY`, `API_SPORTS_KEY`, `RAPIDAPI_KEY` or
`X_RAPIDAPI_KEY`, so it can reuse whichever name `football-details` already uses. If the base URL points at
RapidAPI, the request is sent with `x-rapidapi-key` / `x-rapidapi-host` headers instead of `x-apisports-key`.

`SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are injected by Supabase automatically.

## Access control

`football-sync` is admin-only: it reads the caller's JWT, then checks `profiles.role = 'admin'` with the
service role key. Anyone else gets `403`. The function only reads from API-Football, it never writes to the
database, so a bug there cannot corrupt match data.

## Until the function is deployed

The button already works through the `football-details` fallback. Deploy `football-sync` when you want the
batched, cheaper path.
