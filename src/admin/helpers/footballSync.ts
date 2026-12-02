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

export interface ApiFixture {
  fixture?: {
    id?: number;
    date?: string;
    status?: { short?: string; long?: string; elapsed?: number | null };
  };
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

export interface SyncSummary {
  results: SyncResultItem[];
  errors: string[];
  usedFallback: boolean;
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
): Promise<{ fixtures: ApiFixture[]; errors: string[] }> => {
  const accessToken = await getAccessToken();
  const fixtures: ApiFixture[] = [];
  const errors: string[] = [];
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

    done += ids.length;
    onProgress?.({ phase: 'fetching', done, total: fixtureIds.length });
  }

  return { fixtures, errors };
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
): Promise<{ fixtures: ApiFixture[]; errors: string[]; usedFallback: boolean }> => {
  try {
    const { fixtures, errors } = await fetchViaSyncFunction(fixtureIds, onProgress);
    return { fixtures, errors, usedFallback: false };
  } catch (error: any) {
    const status = error?.status ?? null;
    const isMissingFunction = status === 404 || error?.name === 'FunctionsFetchError';

    if (!isMissingFunction) {
      throw error;
    }
  }

  const { fixtures, errors } = await fetchViaDetailsFunction(fixtureIds, onProgress);
  return { fixtures, errors, usedFallback: true };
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
    return { results, errors: [], usedFallback: false };
  }

  const fixtureIds = Array.from(new Set(targets.map((match) => Number(match.apiFixtureId))));
  const { fixtures, errors, usedFallback } = await fetchFixtures(fixtureIds, onProgress);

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

  return { results, errors, usedFallback };
};
