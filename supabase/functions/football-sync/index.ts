// Admin-only batch fixture reader for the matches sync button in the admin panel.
//
// Input (one of):
//   { leagueId: number, season: number }   whole league season in ONE upstream request
//   { fixtureIds: number[] }               up to 100 ids, 20 per upstream request
// Output: { fixtures: ApiFixture[], errors: string[], quota, quotaExhausted }
//
// The function only READS from API-Football and returns raw fixture objects.
// All business logic (what to update, how to map statuses) stays in the admin
// client, so there is a single source of truth for the sync rules.
//
// Deploy: supabase functions deploy football-sync
// Secrets: FOOTBALL_API_KEY (or API_FOOTBALL_KEY / RAPIDAPI_KEY), optional FOOTBALL_API_BASE_URL

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const API_KEY_ENV_NAMES = [
  'FOOTBALL_API_KEY',
  'API_FOOTBALL_KEY',
  'APIFOOTBALL_KEY',
  'API_SPORTS_KEY',
  'RAPIDAPI_KEY',
  'X_RAPIDAPI_KEY',
];

const DEFAULT_BASE_URL = 'https://v3.football.api-sports.io';
const MAX_FIXTURE_IDS = 100;
const CHUNK_SIZE = 20; // API-Football allows up to 20 ids per /fixtures?ids= call

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

const resolveApiKey = (): string | null => {
  for (const name of API_KEY_ENV_NAMES) {
    const value = Deno.env.get(name);
    if (value && value.trim()) {
      return value.trim();
    }
  }
  return null;
};

const buildApiHeaders = (baseUrl: string, apiKey: string): Record<string, string> => {
  if (baseUrl.includes('rapidapi')) {
    return {
      'x-rapidapi-key': apiKey,
      'x-rapidapi-host': new URL(baseUrl).host,
    };
  }

  return { 'x-apisports-key': apiKey };
};

const chunk = <T>(items: T[], size: number): T[][] => {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
};

interface QuotaInfo {
  dayLimit: number | null;
  dayRemaining: number | null;
  minuteRemaining: number | null;
}

const readNumberHeader = (headers: Headers, name: string): number | null => {
  const raw = headers.get(name);
  if (raw === null) {
    return null;
  }

  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
};

// API-Football reports both counters on every response.
const readQuota = (headers: Headers): QuotaInfo => ({
  dayLimit: readNumberHeader(headers, 'x-ratelimit-requests-limit'),
  dayRemaining: readNumberHeader(headers, 'x-ratelimit-requests-remaining'),
  minuteRemaining: readNumberHeader(headers, 'x-ratelimit-remaining'),
});

const normalizeApiErrors = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.map((item) => String(item)).filter(Boolean);
  }

  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${String(item)}`);
  }

  return [];
};

const QUOTA_ERROR_PATTERN = /limit|upgrade|subscription|plan|quota/i;

const isQuotaError = (message: string) => QUOTA_ERROR_PATTERN.test(message);

// A full league season is ~380 fixtures. Only the fields the sync actually reads are
// returned, which keeps the response around 10% of the raw payload.
const trimFixture = (fixture: any) => ({
  fixture: {
    id: fixture?.fixture?.id,
    date: fixture?.fixture?.date,
    status: { short: fixture?.fixture?.status?.short },
  },
  league: { round: fixture?.league?.round },
  teams: {
    home: { id: fixture?.teams?.home?.id, name: fixture?.teams?.home?.name },
    away: { id: fixture?.teams?.away?.id, name: fixture?.teams?.away?.name },
  },
  goals: { home: fixture?.goals?.home ?? null, away: fixture?.goals?.away ?? null },
  score: { fulltime: fixture?.score?.fulltime ?? null },
});

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return jsonResponse({ error: 'Function is not configured: missing Supabase env vars' }, 500);
  }

  const authHeader = req.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Missing Authorization header' }, 401);
  }

  // Identify the caller from their JWT.
  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });

  const { data: userData, error: userError } = await callerClient.auth.getUser();
  if (userError || !userData?.user) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  // Preferred: read the role with the service role, which the caller cannot influence.
  // Some projects do not grant service_role on public.profiles, and there the function
  // falls back to the caller's own row through RLS, the same read the admin UI does.
  const adminClient = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });

  const serviceLookup = await adminClient
    .from('profiles')
    .select('role')
    .eq('id', userData.user.id)
    .maybeSingle();

  let profileRole: string | null = serviceLookup.data?.role ?? null;
  let roleSource = 'service_role';
  let roleWarning: string | null = null;

  if (serviceLookup.error) {
    const selfLookup = await callerClient
      .from('profiles')
      .select('role')
      .eq('id', userData.user.id)
      .maybeSingle();

    if (selfLookup.error) {
      return jsonResponse(
        { error: `Profile lookup failed: ${serviceLookup.error.message}; self read: ${selfLookup.error.message}` },
        500,
      );
    }

    profileRole = selfLookup.data?.role ?? null;
    roleSource = 'caller';
    roleWarning = `service_role cannot read profiles (${serviceLookup.error.message}), role was read with the caller's own grants`;
  } else if (!serviceLookup.data) {
    return jsonResponse({ error: 'No profiles row for the current user' }, 403);
  }

  if (profileRole === null) {
    return jsonResponse({ error: 'No profiles row for the current user' }, 403);
  }

  const role = String(profileRole).trim().toLowerCase();

  if (role !== 'admin') {
    return jsonResponse({ error: `Role "${profileRole}" is not allowed` }, 403);
  }

  let payload: { fixtureIds?: unknown; leagueId?: unknown; season?: unknown; probe?: unknown };
  try {
    payload = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  // Access check that costs no API-Football quota.
  if (payload.probe === true) {
    return jsonResponse({
      ok: true,
      role: profileRole,
      roleSource,
      warning: roleWarning,
      hasApiKey: !!resolveApiKey(),
    });
  }

  const leagueId = Number(payload.leagueId);
  const season = Number(payload.season);
  const isLeagueMode = Number.isInteger(leagueId) && leagueId > 0 && Number.isInteger(season) && season > 0;

  const rawIds = Array.isArray(payload.fixtureIds) ? payload.fixtureIds : [];
  const fixtureIds = Array.from(
    new Set(
      rawIds
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0),
    ),
  );

  if (!isLeagueMode && !fixtureIds.length) {
    return jsonResponse({ error: 'Either leagueId + season, or fixtureIds, is required' }, 400);
  }

  if (!isLeagueMode && fixtureIds.length > MAX_FIXTURE_IDS) {
    return jsonResponse({ error: `Too many fixtureIds, max ${MAX_FIXTURE_IDS} per call` }, 400);
  }

  const apiKey = resolveApiKey();
  if (!apiKey) {
    return jsonResponse(
      { error: `API-Football key is not set. Add one of: ${API_KEY_ENV_NAMES.join(', ')}` },
      500,
    );
  }

  const baseUrl = (Deno.env.get('FOOTBALL_API_BASE_URL') || DEFAULT_BASE_URL).replace(/\/$/, '');
  const apiHeaders = buildApiHeaders(baseUrl, apiKey);

  const fixtures: unknown[] = [];
  const errors: string[] = [];
  let quota: QuotaInfo | null = null;
  let quotaExhausted = false;

  const requests = isLeagueMode
    ? [{ url: `${baseUrl}/fixtures?league=${leagueId}&season=${season}`, label: `league ${leagueId}/${season}` }]
    : chunk(fixtureIds, CHUNK_SIZE).map((ids) => ({
        url: `${baseUrl}/fixtures?ids=${ids.join('-')}`,
        label: `ids ${ids.join(',')}`,
      }));

  for (const { url, label } of requests) {
    try {
      const response = await fetch(url, { headers: apiHeaders });
      quota = readQuota(response.headers);

      // Stop the whole run on a quota wall: the remaining chunks would only burn retries.
      if (response.status === 429) {
        errors.push('API-Football request limit reached (429)');
        quotaExhausted = true;
        break;
      }

      if (!response.ok) {
        errors.push(`API-Football ${response.status} for ${label}`);
        continue;
      }

      const json = await response.json();
      const apiErrors = normalizeApiErrors(json?.errors);

      if (apiErrors.length) {
        errors.push(...apiErrors);

        if (apiErrors.some(isQuotaError)) {
          quotaExhausted = true;
          break;
        }
      }

      if (Array.isArray(json?.response)) {
        fixtures.push(...json.response.map(trimFixture));
      }
    } catch (error) {
      errors.push(`Request failed for ${label}: ${(error as Error).message}`);
    }
  }

  return jsonResponse({ fixtures, errors, quota, quotaExhausted });
});
