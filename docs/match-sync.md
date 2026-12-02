# Match Sync with API-Football

The admin panel can pull kickoff times and scores from API-Football instead of typing them by hand.

## Where it lives

Admin → Матчі → **Синхронізувати з API**.

Scopes in the dialog:

- **Весь турнір**: pulls the whole league season in ONE API request and fills `api_fixture_id` itself.
  Needs `api_league_id` and `api_season` on the tournament. This is the scope to use for a 380-match league.
- selected rows, current page, or every match under the active filters: these only touch matches that
  already have `api_fixture_id`, and cost one API request per 20 matches.

Other switches: what to update (date, score and status), whether to leave matches already marked
`Finished` alone, and whether to push a notification when a score changes.

## Linking a championship without typing 380 ids

1. Tournaments → edit the tournament → fill **API-Football League ID** and **сезон**
   (39 and 2026 for the Premier League, for example). SQL for the two columns:
   `supabase/sql/tournament_api_mapping.sql`.
2. Matches → filter by that tournament → Синхронізувати з API → scope **Весь турнір**.
3. The run pulls every fixture of the season and links each local match by its team pair, writing
   `api_fixture_id` into the matches table.
4. Teams are linked first, by `teams.api_team_id` when it is set, otherwise by normalized name. Teams
   that stay unlinked (Ukrainian names will not match English ones) are listed in the dialog with a
   dropdown of the league's API teams. Pick each one, save, re-run. That is a one time job per league:
   about 20 teams instead of 380 matches.

After that every later sync of that tournament is a single API request.

## How data flows

1. The admin client decides what to ask for: a whole league season, or a list of fixture IDs.
2. Data is fetched through a Supabase Edge Function, so the API key never reaches the browser.
   - `football-sync`, league mode: `/fixtures?league=X&season=Y`, one upstream request for the season.
   - `football-sync`, ids mode: up to 100 fixtures per call, 20 per upstream request.
   - Fallback `football-details`: one call per match, used only in the id-based scopes when
     `football-sync` is not deployed. Slower and far more expensive, and the dialog warns about it.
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

## Request budget

The free API-Football plan allows 100 requests a day, reset at 00:00 UTC, and 10 per minute. Every
response carries the counters, and the dialog shows what is left after each run.

What things cost:

| Action | Requests |
| --- | --- |
| Sync a whole tournament, any size | 1 |
| Sync 20 matches by fixture id | 1 |
| Sync 20 matches through the `football-details` fallback | up to 80 |

Three championships synced together cost 3 requests, so the free plan covers a sync every 45 minutes
all day. Avoid the fallback path on large scopes, that is what empties the daily quota.

## Access control

`football-sync` is admin-only: it reads the caller's JWT, then checks `profiles.role = 'admin'` with the
service role key. The function only reads from API-Football, it never writes to the database, so a bug
there cannot corrupt match data.

The dialog has a **Перевірити доступ до функції** button. It calls the function with `{ probe: true }`,
which returns right after the role check and costs no API quota. What the answers mean:

| Answer | Cause |
| --- | --- |
| `Role "<x>" is not allowed` | that account's `profiles.role` is not `admin` |
| `No profiles row for the current user` | the signed in auth user has no row in `profiles` |
| `permission denied for table profiles` in the warning | `service_role` has no `SELECT` on `public.profiles`. Run the `GRANT` at the end of `supabase/sql/tournament_api_mapping.sql`. Until then the function reads the role with the caller's own grants |
| `Profile lookup failed: ...` (500) | neither the service role nor the caller can read `profiles` |
| `Edge function football-sync не знайдена` (404) | not deployed, or deployed under another name |
| ok, but no API key | the API-Football secret is missing from the function's secrets |

## Until the function is deployed

The id-based scopes work through the `football-details` fallback. Tournament sync needs `football-sync`,
because only that function has the league mode.
