// Admin-only batch fixture reader for the matches sync button in the admin panel.
//
// Input:  { fixtureIds: number[] }           (max 100 per call)
// Output: { fixtures: ApiFixture[], errors: string[] }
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

  // Role check runs with the service role so it cannot be bypassed by RLS tricks.
  const adminClient = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const { data: profile, error: profileError } = await adminClient
    .from('profiles')
    .select('role')
    .eq('id', userData.user.id)
    .single();

  if (profileError || profile?.role !== 'admin') {
    return jsonResponse({ error: 'Forbidden' }, 403);
  }

  let payload: { fixtureIds?: unknown };
  try {
    payload = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  const rawIds = Array.isArray(payload.fixtureIds) ? payload.fixtureIds : [];
  const fixtureIds = Array.from(
    new Set(
      rawIds
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0),
    ),
  );

  if (!fixtureIds.length) {
    return jsonResponse({ error: 'fixtureIds is required' }, 400);
  }

  if (fixtureIds.length > MAX_FIXTURE_IDS) {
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

  for (const ids of chunk(fixtureIds, CHUNK_SIZE)) {
    const url = `${baseUrl}/fixtures?ids=${ids.join('-')}`;

    try {
      const response = await fetch(url, { headers: apiHeaders });

      if (!response.ok) {
        errors.push(`API-Football ${response.status} for ids ${ids.join(',')}`);
        continue;
      }

      const json = await response.json();

      if (Array.isArray(json?.errors) && json.errors.length) {
        errors.push(json.errors.join('; '));
      } else if (json?.errors && typeof json.errors === 'object' && Object.keys(json.errors).length) {
        errors.push(Object.values(json.errors).join('; '));
      }

      if (Array.isArray(json?.response)) {
        fixtures.push(...json.response);
      }
    } catch (error) {
      errors.push(`Request failed for ids ${ids.join(',')}: ${(error as Error).message}`);
    }
  }

  return jsonResponse({ fixtures, errors });
});
