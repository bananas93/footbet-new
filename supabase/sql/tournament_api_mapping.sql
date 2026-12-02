-- Links a tournament to an API-Football league + season.
-- With this filled the admin can sync a whole championship in ONE API request:
-- /fixtures?league=<api_league_id>&season=<api_season> returns every fixture of the season,
-- which is enough to fill matches.api_fixture_id automatically and update dates and scores.
-- Run in the Supabase SQL editor for each environment.

ALTER TABLE public.tournaments
  ADD COLUMN IF NOT EXISTS api_league_id integer,
  ADD COLUMN IF NOT EXISTS api_season integer;

COMMENT ON COLUMN public.tournaments.api_league_id IS 'API-Football league id, for example 39 for the Premier League';
COMMENT ON COLUMN public.tournaments.api_season IS 'API-Football season, the starting year, for example 2026';

CREATE INDEX IF NOT EXISTS matches_api_fixture_id_idx ON public.matches(api_fixture_id);

-- The football-sync edge function reads profiles.role with the service role key.
-- Projects where that grant was revoked answer "permission denied for table profiles".
-- This restores the Supabase default for that one table.
GRANT SELECT ON TABLE public.profiles TO service_role;
