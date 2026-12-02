import { supabase } from './supabase';
import { normalizeMatchDate } from './date';
import { sendMatchUpdatePush } from './push';
import { IMatch, MatchStatus } from '../interfaces/match';

// Fixtures are pulled through an edge function (API key never reaches the browser).
// `football-sync` reads up to 100 fixtures in one call; when it is not deployed yet
// we fall back to the already deployed `football-details` function, one call per match.
const SYNC_FUNCTION_NAME = 'football-sync';
const DETAILS_FUNCTION_NAME = 'football-details';

const SYNC_FUNCTION_BATCH_SIZE = 100;
const DETAILS_CONCURRENCY = 3;

// Ignore sub-minute drift between API kickoff time and the stored one.
const DATE_TOLERANCE_MS = 60 * 1000;

export interface ApiTeamRef {
  id?: number;
  name?: string;
}

export interface ApiFixture {
  fixture?: {
    id?: number;
    date?: string;
    status?: { short?: string; long?: string; elapsed?: number | null };
  };
  league?: { round?: string };
  teams?: { home?: ApiTeamRef; away?: ApiTeamRef };
  goals?: { home?: number | null; away?: number | null };
  score?: {
    fulltime?: { home?: number | null; away?: number | null };
    penalty?: { home?: number | null; away?: number | null };
  };
}

export interface SyncOptions {
  updateDate: boolean;
  updateScore: boolean;
  skipFinished: boolean;
  sendPush: boolean;
}

export type SyncItemStatus = 'updated' | 'unchanged' | 'skipped' | 'error';

export interface SyncResultItem {
  matchId: number;
  label: string;
  status: SyncItemStatus;
  changes: string[];
  message?: string;
}

export interface SyncProgress {
  phase: 'fetching' | 'saving';
  done: number;
  total: number;
}

export interface QuotaInfo {
  dayLimit: number | null;
  dayRemaining: number | null;
  minuteRemaining: number | null;
}

export interface SyncSummary {
  results: SyncResultItem[];
  errors: string[];
  usedFallback: boolean;
  quota?: QuotaInfo | null;
}

export interface UnlinkedTeam {
  id: number;
  name: string;
}

export interface TournamentSyncSummary extends SyncSummary {
  linkedMatches: number;
  linkedTeams: number;
  unlinkedTeams: UnlinkedTeam[];
  apiTeams: ApiTeamRef[];
  fixtureCount: number;
}

type StatusGroup = 'scheduled' | 'live' | 'finished' | 'postponed' | 'cancelled' | 'unknown';

// https://www.api-football.com/documentation-v3#tag/Fixtures (status.short)
const STATUS_GROUPS: Record<StatusGroup, string[]> = {
  scheduled: ['TBD', 'NS'],
  live: ['1H', 'HT', '2H', 'ET', 'BT', 'P', 'LIVE', 'INT', 'SUSP'],
  finished: ['FT', 'AET', 'PEN', 'AWD', 'WO'],
  postponed: ['PST'],
  cancelled: ['CANC', 'ABD'],
  unknown: [],
};

export const resolveStatusGroup = (short?: string): StatusGroup => {
  if (!short) {
    return 'unknown';
  }

  const code = short.toUpperCase();
  const entry = (Object.keys(STATUS_GROUPS) as StatusGroup[]).find((group) => STATUS_GROUPS[group].includes(code));
  return entry || 'unknown';
};

const toTimestamp = (value?: string | null): number | null => {
  if (!value) {
    return null;
  }

  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : timestamp;
};

const pickGoals = (fixture: ApiFixture, side: 'home' | 'away'): number | null => {
  const live = fixture.goals?.[side];
  if (typeof live === 'number') {
    return live;
  }

  const fulltime = fixture.score?.fulltime?.[side];
  return typeof fulltime === 'number' ? fulltime : null;
};

const getAccessToken = async (): Promise<string> => {
  const { data, error } = await supabase.auth.getSession();

  if (error) {
    throw new Error(error.message);
  }

  const accessToken = data.session?.access_token;
  if (!accessToken) {
    throw new Error('Відсутня активна сесія. Увійди в адмінку ще раз');
  }

  return accessToken;
};

const resolveFunctionErrorStatus = (error: any): number | null => {
  const status = error?.context?.status ?? error?.status ?? null;
  return typeof status === 'number' ? status : null;
};

const readFunctionErrorMessage = async (error: any): Promise<string> => {
  try {
    const body = await error?.context?.clone?.()?.json?.();
    if (body?.error) {
      return String(body.error);
    }
  } catch {
    // body is not JSON, fall back to the generic message below
  }

  return error?.message || 'Помилка виклику edge function';
};

const chunk = <T>(items: T[], size: number): T[][] => {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
};

const fetchViaSyncFunction = async (
  fixtureIds: number[],
  onProgress?: (progress: SyncProgress) => void,
): Promise<{ fixtures: ApiFixture[]; errors: string[]; quota: QuotaInfo | null }> => {
  const accessToken = await getAccessToken();
  const fixtures: ApiFixture[] = [];
  const errors: string[] = [];
  let quota: QuotaInfo | null = null;
  let done = 0;

  for (const ids of chunk(fixtureIds, SYNC_FUNCTION_BATCH_SIZE)) {
    const { data, error } = await supabase.functions.invoke(SYNC_FUNCTION_NAME, {
      headers: { Authorization: `Bearer ${accessToken}` },
      body: { fixtureIds: ids },
    });

    if (error) {
      const status = resolveFunctionErrorStatus(error);
      const message = await readFunctionErrorMessage(error);
      const wrapped = new Error(message) as Error & { status: number | null };
      wrapped.status = status;
      throw wrapped;
    }

    fixtures.push(...((data?.fixtures || []) as ApiFixture[]));
    if (Array.isArray(data?.errors)) {
      errors.push(...data.errors.map((item: unknown) => String(item)));
    }

    if (data?.quota) {
      quota = data.quota as QuotaInfo;
    }

    done += ids.length;
    onProgress?.({ phase: 'fetching', done, total: fixtureIds.length });

    if (data?.quotaExhausted) {
      break;
    }
  }

  return { fixtures, errors, quota };
};

const fetchViaDetailsFunction = async (
  fixtureIds: number[],
  onProgress?: (progress: SyncProgress) => void,
): Promise<{ fixtures: ApiFixture[]; errors: string[] }> => {
  const fixtures: ApiFixture[] = [];
  const errors: string[] = [];
  const queue = [...fixtureIds];
  let done = 0;

  const worker = async () => {
    while (queue.length) {
      const fixtureId = queue.shift();
      if (fixtureId === undefined) {
        return;
      }

      try {
        const { data, error } = await supabase.functions.invoke(DETAILS_FUNCTION_NAME, {
          body: { type: 'match', fixtureId, forceRefresh: true },
        });

        if (error) {
          errors.push(`Fixture ${fixtureId}: ${await readFunctionErrorMessage(error)}`);
        } else {
          const fixture = data?.external?.fixture?.response?.[0] as ApiFixture | undefined;
          if (fixture) {
            fixtures.push(fixture);
          } else {
            errors.push(`Fixture ${fixtureId}: API не повернув дані`);
          }
        }
      } catch (requestError: any) {
        errors.push(`Fixture ${fixtureId}: ${requestError?.message || 'запит не виконано'}`);
      }

      done += 1;
      onProgress?.({ phase: 'fetching', done, total: fixtureIds.length });
    }
  };

  await Promise.all(Array.from({ length: Math.min(DETAILS_CONCURRENCY, fixtureIds.length) }, worker));

  return { fixtures, errors };
};

export const fetchFixtures = async (
  fixtureIds: number[],
  onProgress?: (progress: SyncProgress) => void,
): Promise<{ fixtures: ApiFixture[]; errors: string[]; usedFallback: boolean; quota: QuotaInfo | null }> => {
  try {
    const { fixtures, errors, quota } = await fetchViaSyncFunction(fixtureIds, onProgress);
    return { fixtures, errors, usedFallback: false, quota };
  } catch (error: any) {
    const status = error?.status ?? null;
    const isMissingFunction = status === 404 || error?.name === 'FunctionsFetchError';

    if (!isMissingFunction) {
      throw error;
    }
  }

  const { fixtures, errors } = await fetchViaDetailsFunction(fixtureIds, onProgress);
  return { fixtures, errors, usedFallback: true, quota: null };
};

export interface SyncProbeResult {
  ok: boolean;
  role?: string;
  roleSource?: string;
  warning?: string | null;
  hasApiKey?: boolean;
  status?: number | null;
  message?: string;
}

// Costs no API-Football quota: it stops right after the role check.
export const probeSyncFunction = async (): Promise<SyncProbeResult> => {
  const accessToken = await getAccessToken();

  const { data, error } = await supabase.functions.invoke(SYNC_FUNCTION_NAME, {
    headers: { Authorization: `Bearer ${accessToken}` },
    body: { probe: true },
  });

  if (error) {
    const status = resolveFunctionErrorStatus(error);
    return {
      ok: false,
      status,
      message:
        status === 404
          ? 'Edge function football-sync не знайдена. Перевір назву і деплой'
          : await readFunctionErrorMessage(error),
    };
  }

  return {
    ok: true,
    role: data?.role,
    roleSource: data?.roleSource,
    warning: data?.warning || null,
    hasApiKey: !!data?.hasApiKey,
  };
};

// One request returns the whole league season, which is the only affordable way to
// sync a 380-match championship on the free API-Football plan.
export const fetchLeagueFixtures = async (
  leagueId: number,
  season: number,
): Promise<{ fixtures: ApiFixture[]; errors: string[]; quota: QuotaInfo | null }> => {
  const accessToken = await getAccessToken();

  const { data, error } = await supabase.functions.invoke(SYNC_FUNCTION_NAME, {
    headers: { Authorization: `Bearer ${accessToken}` },
    body: { leagueId, season },
  });

  if (error) {
    const status = resolveFunctionErrorStatus(error);
    const message = await readFunctionErrorMessage(error);

    if (status === 404) {
      throw new Error('Edge function football-sync не розгорнута. Синхронізація турніру працює тільки через неї');
    }

    throw new Error(message);
  }

  return {
    fixtures: (data?.fixtures || []) as ApiFixture[],
    errors: Array.isArray(data?.errors) ? data.errors.map((item: unknown) => String(item)) : [],
    quota: (data?.quota as QuotaInfo) || null,
  };
};

export const buildMatchUpdate = (
  match: IMatch,
  fixture: ApiFixture,
  options: SyncOptions,
): { payload: Record<string, any>; changes: string[]; note?: string } => {
  const payload: Record<string, any> = {};
  const changes: string[] = [];
  let note: string | undefined;

  const apiStatus = fixture.fixture?.status?.short;
  const group = resolveStatusGroup(apiStatus);

  if (options.updateDate) {
    const apiTimestamp = toTimestamp(fixture.fixture?.date);
    const localTimestamp = toTimestamp(match.matchDate);

    if (apiTimestamp && (localTimestamp === null || Math.abs(apiTimestamp - localTimestamp) >= DATE_TOLERANCE_MS)) {
      const nextDate = new Date(apiTimestamp).toISOString();
      payload.match_date = nextDate;
      changes.push(`дата: ${normalizeMatchDate(match.matchDate)} → ${normalizeMatchDate(nextDate)}`);
    }
  }

  if (options.updateScore) {
    if (group === 'live' || group === 'finished') {
      const homeGoals = pickGoals(fixture, 'home');
      const awayGoals = pickGoals(fixture, 'away');

      if (homeGoals === null || awayGoals === null) {
        note = `API не повернув рахунок (статус ${apiStatus})`;
      } else {
        const nextStatus: MatchStatus = group === 'live' ? 'Live' : 'Finished';
        const currentHome = Number(match.homeScore ?? 0);
        const currentAway = Number(match.awayScore ?? 0);

        if (homeGoals !== currentHome || awayGoals !== currentAway) {
          payload.home_score = homeGoals;
          payload.away_score = awayGoals;
          changes.push(`рахунок: ${currentHome}:${currentAway} → ${homeGoals}:${awayGoals}`);
        }

        if (match.status !== nextStatus) {
          payload.status = nextStatus;
          changes.push(`статус: ${match.status} → ${nextStatus}`);
        }
      }
    } else if (group === 'postponed') {
      note = `Матч перенесено (${apiStatus}), статус і рахунок не змінено`;
    } else if (group === 'cancelled') {
      note = `Матч скасовано або перервано (${apiStatus}), статус і рахунок не змінено`;
    } else if (group === 'unknown') {
      note = `Невідомий статус API: ${apiStatus || '—'}`;
    }
  }

  return { payload, changes, note };
};

export const syncMatches = async (
  matches: IMatch[],
  options: SyncOptions,
  onProgress?: (progress: SyncProgress) => void,
): Promise<SyncSummary> => {
  const results: SyncResultItem[] = [];
  const targets: IMatch[] = [];

  const buildLabel = (match: IMatch) => `${match.homeTeam?.name || '?'} - ${match.awayTeam?.name || '?'}`;

  matches.forEach((match) => {
    if (!match.apiFixtureId) {
      results.push({
        matchId: match.id,
        label: buildLabel(match),
        status: 'skipped',
        changes: [],
        message: 'Не заповнено api_fixture_id',
      });
      return;
    }

    if (options.skipFinished && match.status === 'Finished') {
      results.push({
        matchId: match.id,
        label: buildLabel(match),
        status: 'skipped',
        changes: [],
        message: 'Матч уже завершений',
      });
      return;
    }

    targets.push(match);
  });

  if (!targets.length) {
    return { results, errors: [], usedFallback: false, quota: null };
  }

  const fixtureIds = Array.from(new Set(targets.map((match) => Number(match.apiFixtureId))));
  const { fixtures, errors, usedFallback, quota } = await fetchFixtures(fixtureIds, onProgress);

  const fixtureById = new Map<number, ApiFixture>();
  fixtures.forEach((fixture) => {
    const id = Number(fixture?.fixture?.id);
    if (Number.isInteger(id)) {
      fixtureById.set(id, fixture);
    }
  });

  let done = 0;
  onProgress?.({ phase: 'saving', done, total: targets.length });

  for (const match of targets) {
    const label = buildLabel(match);
    const fixture = fixtureById.get(Number(match.apiFixtureId));

    if (!fixture) {
      results.push({
        matchId: match.id,
        label,
        status: 'error',
        changes: [],
        message: `API не повернув дані для fixture ${match.apiFixtureId}`,
      });
      done += 1;
      onProgress?.({ phase: 'saving', done, total: targets.length });
      continue;
    }

    const { payload, changes, note } = buildMatchUpdate(match, fixture, options);

    if (!Object.keys(payload).length) {
      results.push({ matchId: match.id, label, status: 'unchanged', changes: [], message: note });
      done += 1;
      onProgress?.({ phase: 'saving', done, total: targets.length });
      continue;
    }

    const { error } = await supabase.from('matches').update(payload).eq('id', match.id);

    if (error) {
      results.push({ matchId: match.id, label, status: 'error', changes, message: error.message });
      done += 1;
      onProgress?.({ phase: 'saving', done, total: targets.length });
      continue;
    }

    let resultNote = note;

    if (options.sendPush && payload.home_score !== undefined) {
      try {
        await sendMatchUpdatePush({
          tournamentId: match.tournament?.id,
          tournamentName: match.tournament?.name,
          homeTeamName: match.homeTeam?.name || '',
          awayTeamName: match.awayTeam?.name || '',
          previousHomeScore: Number(match.homeScore ?? 0),
          previousAwayScore: Number(match.awayScore ?? 0),
          homeScore: payload.home_score,
          awayScore: payload.away_score,
          status: payload.status || match.status,
        });
      } catch {
        resultNote = [resultNote, 'push не надіслано'].filter(Boolean).join('; ');
      }
    }

    results.push({ matchId: match.id, label, status: 'updated', changes, message: resultNote });
    done += 1;
    onProgress?.({ phase: 'saving', done, total: targets.length });
  }

  return { results, errors, usedFallback, quota };
};


// --- Tournament level sync -------------------------------------------------
// One API request pulls the whole league season. That response is enough to
// fill matches.api_fixture_id automatically, so nobody types 380 ids by hand.

export const normalizeTeamName = (value: string): string =>
  (value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\b(fc|afc|cf|sc|ac|club|team)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export const saveTeamLinks = async (links: Array<{ teamId: number; apiTeamId: number }>): Promise<number> => {
  let saved = 0;

  for (const link of links) {
    const { error } = await supabase.from('teams').update({ api_team_id: link.apiTeamId }).eq('id', link.teamId);
    if (!error) {
      saved += 1;
    }
  }

  return saved;
};

const runWithConcurrency = async <T>(items: T[], limit: number, worker: (item: T) => Promise<void>) => {
  const queue = [...items];

  const run = async () => {
    while (queue.length) {
      const item = queue.shift();
      if (item === undefined) {
        return;
      }
      await worker(item);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
};

export const syncTournament = async (
  params: { leagueId: number; season: number; matches: IMatch[] },
  options: SyncOptions,
  onProgress?: (progress: SyncProgress) => void,
): Promise<TournamentSyncSummary> => {
  const { leagueId, season, matches } = params;

  onProgress?.({ phase: 'fetching', done: 0, total: 1 });
  const { fixtures, errors, quota } = await fetchLeagueFixtures(leagueId, season);
  onProgress?.({ phase: 'fetching', done: 1, total: 1 });

  const apiTeams = new Map<number, ApiTeamRef>();
  fixtures.forEach((fixture) => {
    [fixture.teams?.home, fixture.teams?.away].forEach((team) => {
      const id = Number(team?.id);
      if (Number.isInteger(id) && id > 0 && !apiTeams.has(id)) {
        apiTeams.set(id, { id, name: team?.name });
      }
    });
  });

  const localTeams = new Map<number, { id: number; name: string; apiTeamId?: number }>();
  matches.forEach((match) => {
    [match.homeTeam, match.awayTeam].forEach((team) => {
      if (team?.id && !localTeams.has(team.id)) {
        localTeams.set(team.id, { id: team.id, name: team.name, apiTeamId: team.apiTeamId });
      }
    });
  });

  // Teams named the same way on both sides link themselves. The rest are listed
  // for a one time manual pick in the dialog.
  const apiTeamIdByName = new Map<string, number>();
  apiTeams.forEach((team, id) => {
    if (team.name) {
      apiTeamIdByName.set(normalizeTeamName(team.name), id);
    }
  });

  const pendingLinks: Array<{ teamId: number; apiTeamId: number }> = [];
  localTeams.forEach((team) => {
    if (team.apiTeamId) {
      return;
    }

    const apiTeamId = apiTeamIdByName.get(normalizeTeamName(team.name));
    if (apiTeamId) {
      team.apiTeamId = apiTeamId;
      pendingLinks.push({ teamId: team.id, apiTeamId });
    }
  });

  const linkedTeams = pendingLinks.length ? await saveTeamLinks(pendingLinks) : 0;

  const fixtureById = new Map<number, ApiFixture>();
  const fixturesByPair = new Map<string, ApiFixture[]>();

  fixtures.forEach((fixture) => {
    const id = Number(fixture.fixture?.id);
    if (Number.isInteger(id)) {
      fixtureById.set(id, fixture);
    }

    const homeId = Number(fixture.teams?.home?.id);
    const awayId = Number(fixture.teams?.away?.id);
    if (homeId && awayId) {
      const key = `${homeId}-${awayId}`;
      const bucket = fixturesByPair.get(key) || [];
      bucket.push(fixture);
      fixturesByPair.set(key, bucket);
    }
  });

  const pickFixture = (match: IMatch): ApiFixture | null => {
    const linkedId = Number(match.apiFixtureId);
    if (linkedId && fixtureById.has(linkedId)) {
      return fixtureById.get(linkedId) || null;
    }

    const homeApiId = localTeams.get(match.homeTeam?.id)?.apiTeamId;
    const awayApiId = localTeams.get(match.awayTeam?.id)?.apiTeamId;

    if (!homeApiId || !awayApiId) {
      return null;
    }

    const candidates = fixturesByPair.get(`${homeApiId}-${awayApiId}`) || [];
    if (!candidates.length) {
      return null;
    }

    if (candidates.length === 1) {
      return candidates[0];
    }

    // Cups can have the same pair twice. Take the fixture closest to the stored kickoff.
    const localTimestamp = Date.parse(match.matchDate) || 0;
    return candidates.reduce((best, current) => {
      const bestDistance = Math.abs((Date.parse(best.fixture?.date || '') || 0) - localTimestamp);
      const currentDistance = Math.abs((Date.parse(current.fixture?.date || '') || 0) - localTimestamp);
      return currentDistance < bestDistance ? current : best;
    });
  };

  const results: SyncResultItem[] = [];
  let linkedMatches = 0;
  let done = 0;

  onProgress?.({ phase: 'saving', done, total: matches.length });

  await runWithConcurrency(matches, 5, async (match) => {
    const label = `${match.homeTeam?.name || '?'} - ${match.awayTeam?.name || '?'}`;
    const fixture = pickFixture(match);

    if (!fixture) {
      const missing = [match.homeTeam, match.awayTeam]
        .filter((team) => team?.id && !localTeams.get(team.id)?.apiTeamId)
        .map((team) => team?.name)
        .filter(Boolean);

      results.push({
        matchId: match.id,
        label,
        status: 'skipped',
        changes: [],
        message: missing.length
          ? `Немає api_team_id: ${missing.join(', ')}`
          : 'У календарі ліги немає такої пари команд',
      });

      done += 1;
      onProgress?.({ phase: 'saving', done, total: matches.length });
      return;
    }

    const payload: Record<string, any> = {};
    const changes: string[] = [];

    const fixtureId = Number(fixture.fixture?.id);
    if (fixtureId && Number(match.apiFixtureId) !== fixtureId) {
      payload.api_fixture_id = fixtureId;
      changes.push(`прив'язано fixture ${fixtureId}`);
    }

    const isLockedFinished = options.skipFinished && match.status === 'Finished';
    const update = buildMatchUpdate(match, fixture, {
      ...options,
      updateDate: options.updateDate && !isLockedFinished,
      updateScore: options.updateScore && !isLockedFinished,
    });

    Object.assign(payload, update.payload);
    changes.push(...update.changes);

    if (!Object.keys(payload).length) {
      results.push({ matchId: match.id, label, status: 'unchanged', changes: [], message: update.note });
      done += 1;
      onProgress?.({ phase: 'saving', done, total: matches.length });
      return;
    }

    const { error } = await supabase.from('matches').update(payload).eq('id', match.id);

    if (error) {
      results.push({ matchId: match.id, label, status: 'error', changes, message: error.message });
      done += 1;
      onProgress?.({ phase: 'saving', done, total: matches.length });
      return;
    }

    if (payload.api_fixture_id) {
      linkedMatches += 1;
    }

    let note = update.note;

    if (options.sendPush && payload.home_score !== undefined) {
      try {
        await sendMatchUpdatePush({
          tournamentId: match.tournament?.id,
          tournamentName: match.tournament?.name,
          homeTeamName: match.homeTeam?.name || '',
          awayTeamName: match.awayTeam?.name || '',
          previousHomeScore: Number(match.homeScore ?? 0),
          previousAwayScore: Number(match.awayScore ?? 0),
          homeScore: payload.home_score,
          awayScore: payload.away_score,
          status: payload.status || match.status,
        });
      } catch {
        note = [note, 'push не надіслано'].filter(Boolean).join('; ');
      }
    }

    results.push({ matchId: match.id, label, status: 'updated', changes, message: note });
    done += 1;
    onProgress?.({ phase: 'saving', done, total: matches.length });
  });

  const unlinkedTeams = Array.from(localTeams.values())
    .filter((team) => !team.apiTeamId)
    .map((team) => ({ id: team.id, name: team.name }));

  return {
    results,
    errors,
    usedFallback: false,
    quota,
    linkedMatches,
    linkedTeams,
    unlinkedTeams,
    apiTeams: Array.from(apiTeams.values()).sort((a, b) => (a.name || '').localeCompare(b.name || '')),
    fixtureCount: fixtures.length,
  };
};
