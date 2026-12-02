import { FC, useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControl,
  FormControlLabel,
  FormGroup,
  InputLabel,
  LinearProgress,
  MenuItem,
  Radio,
  RadioGroup,
  Select,
  Typography,
} from '@mui/material';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '../../../helpers/supabase';
import { notify } from '../../../helpers/notify';
import { mapMatchFromDb } from '../../../helpers/mappers';
import { IMatch } from '../../../interfaces/match';
import { ITournament } from '../../../interfaces/tournament';
import {
  ApiTeamRef,
  QuotaInfo,
  SyncOptions,
  SyncProgress,
  SyncResultItem,
  UnlinkedTeam,
  probeSyncFunction,
  saveTeamLinks,
  syncMatches,
  syncTournament,
} from '../../../helpers/footballSync';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  pageMatches: IMatch[];
  selectedIds: readonly (number | string)[];
  tournamentFilter: string;
  statusFilter: string;
  tournaments: ITournament[];
}

type SyncScope = 'tournament' | 'selected' | 'page' | 'filter';

const MATCH_SELECT = `
  id,
  stage,
  group_tour,
  status,
  result,
  group_name,
  tournament_league,
  api_fixture_id,
  home_score,
  away_score,
  match_date,
  tournament:tournaments(id, name),
  homeTeam:teams!matches_home_team_id_fkey(id, api_team_id, name, logo),
  awayTeam:teams!matches_away_team_id_fkey(id, api_team_id, name, logo)
`;

const LARGE_BATCH_WARNING = 50;
const FIXTURES_PER_REQUEST = 20;

const STATUS_LABELS: Record<SyncResultItem['status'], string> = {
  updated: 'Оновлено',
  unchanged: 'Без змін',
  skipped: 'Пропущено',
  error: 'Помилка',
};

const STATUS_COLORS: Record<SyncResultItem['status'], 'success' | 'default' | 'warning' | 'error'> = {
  updated: 'success',
  unchanged: 'default',
  skipped: 'warning',
  error: 'error',
};

const SyncMatchesModal: FC<Props> = ({
  isOpen,
  onClose,
  pageMatches,
  selectedIds,
  tournamentFilter,
  statusFilter,
  tournaments,
}) => {
  const queryClient = useQueryClient();

  const selectedMatches = useMemo(
    () => pageMatches.filter((match) => selectedIds.includes(match.id)),
    [pageMatches, selectedIds],
  );

  const activeTournament = useMemo(
    () => (tournamentFilter === 'all' ? null : tournaments.find((item) => item.id === Number(tournamentFilter)) || null),
    [tournamentFilter, tournaments],
  );

  const canSyncTournament = !!activeTournament?.apiLeagueId && !!activeTournament?.apiSeason;

  const [scope, setScope] = useState<SyncScope>(
    canSyncTournament ? 'tournament' : selectedMatches.length ? 'selected' : 'page',
  );
  const [options, setOptions] = useState<SyncOptions>({
    updateDate: true,
    updateScore: true,
    skipFinished: true,
    sendPush: false,
  });

  const [isRunning, setIsRunning] = useState(false);
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [results, setResults] = useState<SyncResultItem[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [usedFallback, setUsedFallback] = useState(false);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [linkSummary, setLinkSummary] = useState<{ matches: number; teams: number; fixtures: number } | null>(null);
  const [apiTeams, setApiTeams] = useState<ApiTeamRef[]>([]);
  const [unlinkedTeams, setUnlinkedTeams] = useState<UnlinkedTeam[]>([]);
  const [teamChoices, setTeamChoices] = useState<Record<number, number>>({});
  const [isSavingLinks, setIsSavingLinks] = useState(false);
  const [isProbing, setIsProbing] = useState(false);
  const [probeMessage, setProbeMessage] = useState<{ severity: 'success' | 'error'; text: string } | null>(null);

  const toggleOption = (key: keyof SyncOptions) => {
    setOptions((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const loadMatches = async (onlyTournamentId?: number): Promise<IMatch[]> => {
    // Typed as any: the long select string blows up supabase-js generic inference (TS2589).
    let query: any = supabase.from('matches').select(MATCH_SELECT).order('match_date', { ascending: true });

    if (onlyTournamentId) {
      query = query.eq('tournament_id', onlyTournamentId);
    } else {
      query = query.not('api_fixture_id', 'is', null);

      if (tournamentFilter !== 'all') {
        query = query.eq('tournament_id', Number(tournamentFilter));
      }

      if (statusFilter !== 'all') {
        query = query.eq('status', statusFilter);
      }

      if (options.skipFinished) {
        query = query.neq('status', 'Finished');
      }
    }

    const { data, error } = await query;

    if (error) {
      throw new Error(error.message);
    }

    return (data || []).map(mapMatchFromDb) as IMatch[];
  };

  const scopeMatches = scope === 'selected' ? selectedMatches : pageMatches;

  const previewCount = useMemo(() => {
    if (scope === 'filter' || scope === 'tournament') {
      return null;
    }

    return scopeMatches.filter((match) => {
      if (!match.apiFixtureId) return false;
      if (options.skipFinished && match.status === 'Finished') return false;
      return true;
    }).length;
  }, [options.skipFinished, scope, scopeMatches]);

  const resetRunState = () => {
    setResults(null);
    setErrors([]);
    setUsedFallback(false);
    setLinkSummary(null);
    setUnlinkedTeams([]);
    setTeamChoices({});
  };

  const handleRun = async () => {
    if (!options.updateDate && !options.updateScore && scope !== 'tournament') {
      notify.warning('Обери хоча б одне: дату або рахунок');
      return;
    }

    setIsRunning(true);
    resetRunState();
    setProgress({ phase: 'fetching', done: 0, total: 0 });

    try {
      if (scope === 'tournament') {
        if (!activeTournament?.apiLeagueId || !activeTournament?.apiSeason) {
          throw new Error('У турніру не заповнені API League ID і сезон');
        }

        const matches = await loadMatches(activeTournament.id);

        if (!matches.length) {
          notify.warning('У цього турніру немає матчів');
          return;
        }

        const summary = await syncTournament(
          { leagueId: activeTournament.apiLeagueId, season: activeTournament.apiSeason, matches },
          options,
          setProgress,
        );

        setResults(summary.results);
        setErrors(summary.errors);
        setQuota(summary.quota || null);
        setApiTeams(summary.apiTeams);
        setUnlinkedTeams(summary.unlinkedTeams);
        setLinkSummary({
          matches: summary.linkedMatches,
          teams: summary.linkedTeams,
          fixtures: summary.fixtureCount,
        });
        queryClient.invalidateQueries({ queryKey: ['matches'] });

        notify.success(
          `Турнір синхронізовано. Прив'язано матчів: ${summary.linkedMatches}, команд: ${summary.linkedTeams}`,
        );
        return;
      }

      const matches = scope === 'filter' ? await loadMatches() : scopeMatches;

      if (!matches.length) {
        notify.warning('Немає матчів для синхронізації');
        return;
      }

      const summary = await syncMatches(matches, options, setProgress);

      setResults(summary.results);
      setErrors(summary.errors);
      setUsedFallback(summary.usedFallback);
      setQuota(summary.quota || null);
      queryClient.invalidateQueries({ queryKey: ['matches'] });

      const updated = summary.results.filter((item) => item.status === 'updated').length;
      const failed = summary.results.filter((item) => item.status === 'error').length;

      if (failed) {
        notify.warning(`Синхронізація завершена. Оновлено: ${updated}, з помилкою: ${failed}`);
      } else {
        notify.success(`Синхронізація завершена. Оновлено: ${updated}`);
      }
    } catch (error: any) {
      notify.error(error?.message || 'Не вдалося синхронізувати матчі');
    } finally {
      setIsRunning(false);
      setProgress(null);
    }
  };

  const handleSaveTeamLinks = async () => {
    const links = Object.entries(teamChoices)
      .map(([teamId, apiTeamId]) => ({ teamId: Number(teamId), apiTeamId: Number(apiTeamId) }))
      .filter((link) => link.apiTeamId > 0);

    if (!links.length) {
      notify.warning('Обери хоча б одну команду');
      return;
    }

    setIsSavingLinks(true);

    try {
      const saved = await saveTeamLinks(links);
      notify.success(`Збережено прив'язок команд: ${saved}. Запусти синхронізацію ще раз`);
      setUnlinkedTeams((prev) => prev.filter((team) => !teamChoices[team.id]));
      setTeamChoices({});
      queryClient.invalidateQueries({ queryKey: ['teams'] });
    } catch (error: any) {
      notify.error(error?.message || 'Не вдалося зберегти прив’язки');
    } finally {
      setIsSavingLinks(false);
    }
  };

  const handleProbe = async () => {
    setIsProbing(true);
    setProbeMessage(null);

    try {
      const probe = await probeSyncFunction();

      if (probe.ok) {
        const base = probe.hasApiKey
          ? `Доступ є, роль "${probe.role}", ключ API заданий`
          : `Доступ є, роль "${probe.role}", але ключ API-Football не заданий у секретах функції`;

        setProbeMessage({
          severity: probe.hasApiKey ? 'success' : 'error',
          text: probe.warning ? `${base}. ${probe.warning}` : base,
        });
        return;
      }

      setProbeMessage({
        severity: 'error',
        text: `${probe.status ? `${probe.status}: ` : ''}${probe.message || 'Невідома помилка'}`,
      });
    } catch (error: any) {
      setProbeMessage({ severity: 'error', text: error?.message || 'Не вдалося перевірити доступ' });
    } finally {
      setIsProbing(false);
    }
  };

  const progressValue = progress && progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  const summaryCounts = useMemo(() => {
    if (!results) {
      return null;
    }

    return results.reduce(
      (acc, item) => ({ ...acc, [item.status]: (acc as any)[item.status] + 1 }),
      { updated: 0, unchanged: 0, skipped: 0, error: 0 } as Record<SyncResultItem['status'], number>,
    );
  }, [results]);

  const estimatedRequests =
    scope === 'tournament' ? 1 : previewCount === null ? null : Math.ceil(previewCount / FIXTURES_PER_REQUEST);

  return (
    <Dialog open={isOpen} onClose={isRunning ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>Синхронізація матчів з API-Football</DialogTitle>
      <DialogContent dividers>
        <Typography variant="body2" color="text.secondary" mb={1.5}>
          Синхронізація турніру тягне весь календар ліги одним запитом і сама проставляє api_fixture_id. Інші режими
          працюють тільки по матчах, де цей ID уже заповнений.
        </Typography>

        <Typography variant="subtitle2" mt={1}>
          Які матчі синхронізувати
        </Typography>
        <RadioGroup value={scope} onChange={(event) => setScope(event.target.value as SyncScope)}>
          <FormControlLabel
            value="tournament"
            control={<Radio size="small" />}
            disabled={!canSyncTournament || isRunning}
            label={
              canSyncTournament
                ? `Весь турнір: ${activeTournament?.name} (league ${activeTournament?.apiLeagueId}, сезон ${activeTournament?.apiSeason})`
                : 'Весь турнір (обери турнір у фільтрі і заповни League ID + сезон у картці турніру)'
            }
          />
          <FormControlLabel
            value="selected"
            control={<Radio size="small" />}
            disabled={!selectedMatches.length || isRunning}
            label={`Вибрані в таблиці (${selectedMatches.length})`}
          />
          <FormControlLabel
            value="page"
            control={<Radio size="small" />}
            disabled={isRunning}
            label={`Поточна сторінка (${pageMatches.length})`}
          />
          <FormControlLabel
            value="filter"
            control={<Radio size="small" />}
            disabled={isRunning}
            label="Усі матчі за поточним фільтром"
          />
        </RadioGroup>

        {estimatedRequests !== null && (
          <Typography variant="body2" color="text.secondary">
            Орієнтовна вартість: {estimatedRequests} запит(ів) до API
            {previewCount !== null ? `, матчів: ${previewCount}` : ''}
          </Typography>
        )}
        {previewCount !== null && previewCount > LARGE_BATCH_WARNING && (
          <Alert severity="info" sx={{ mt: 1 }}>
            Безкоштовний тариф API-Football це 100 запитів на добу, лічильник обнуляється о 00:00 UTC.
          </Alert>
        )}

        <Box mt={1}>
          <Button size="small" variant="text" onClick={handleProbe} disabled={isProbing || isRunning}>
            {isProbing ? 'Перевірка...' : 'Перевірити доступ до функції'}
          </Button>
          <Typography variant="caption" color="text.secondary" display="block">
            Не витрачає запити до API-Football
          </Typography>
        </Box>

        {probeMessage && (
          <Alert severity={probeMessage.severity} sx={{ mt: 1 }}>
            {probeMessage.text}
          </Alert>
        )}

        <Divider sx={{ my: 2 }} />

        <Typography variant="subtitle2">Що оновлювати</Typography>
        <FormGroup>
          <FormControlLabel
            control={
              <Checkbox size="small" checked={options.updateDate} onChange={() => toggleOption('updateDate')} />
            }
            disabled={isRunning}
            label="Дату і час початку"
          />
          <FormControlLabel
            control={
              <Checkbox size="small" checked={options.updateScore} onChange={() => toggleOption('updateScore')} />
            }
            disabled={isRunning}
            label="Рахунок і статус (Live / Завершений)"
          />
          <FormControlLabel
            control={
              <Checkbox size="small" checked={options.skipFinished} onChange={() => toggleOption('skipFinished')} />
            }
            disabled={isRunning}
            label="Не чіпати матчі, які вже завершені в базі"
          />
          <FormControlLabel
            control={<Checkbox size="small" checked={options.sendPush} onChange={() => toggleOption('sendPush')} />}
            disabled={isRunning}
            label="Надсилати push при зміні рахунку"
          />
        </FormGroup>

        {isRunning && (
          <Box mt={2}>
            <LinearProgress variant={progress?.total ? 'determinate' : 'indeterminate'} value={progressValue} />
            <Typography variant="body2" color="text.secondary" mt={0.5}>
              {progress?.phase === 'saving' ? 'Збереження' : 'Отримання даних з API'}
              {progress?.total ? `: ${progress.done} / ${progress.total}` : '...'}
            </Typography>
          </Box>
        )}

        {usedFallback && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            Edge function football-sync не розгорнута, тому дані бралися по одному матчу через football-details. Це
            повільніше і витрачає більше запитів до API.
          </Alert>
        )}

        {quota && (quota.dayRemaining !== null || quota.dayLimit !== null) && (
          <Alert severity={quota.dayRemaining !== null && quota.dayRemaining < 10 ? 'warning' : 'info'} sx={{ mt: 2 }}>
            Залишилось запитів до API сьогодні: {quota.dayRemaining ?? '?'} з {quota.dayLimit ?? '?'}
          </Alert>
        )}

        {!!errors.length && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {errors.slice(0, 3).join('; ')}
            {errors.length > 3 ? ` (+${errors.length - 3})` : ''}
          </Alert>
        )}

        {linkSummary && (
          <Alert severity="success" sx={{ mt: 2 }}>
            У календарі ліги {linkSummary.fixtures} матчів. Прив'язано матчів: {linkSummary.matches}, команд:{' '}
            {linkSummary.teams}.
          </Alert>
        )}

        {!!unlinkedTeams.length && (
          <Box mt={2}>
            <Typography variant="subtitle2" mb={1}>
              Команди без api_team_id ({unlinkedTeams.length}). Вибери відповідник з календаря ліги, це разова дія.
            </Typography>
            <Box display="grid" gap={1} maxHeight={240} overflow="auto">
              {unlinkedTeams.map((team) => (
                <FormControl key={team.id} fullWidth size="small">
                  <InputLabel id={`team-${team.id}-label`}>{team.name}</InputLabel>
                  <Select
                    labelId={`team-${team.id}-label`}
                    label={team.name}
                    value={teamChoices[team.id] ? String(teamChoices[team.id]) : ''}
                    onChange={(event) =>
                      setTeamChoices((prev) => ({ ...prev, [team.id]: Number(event.target.value) }))
                    }>
                    {apiTeams.map((apiTeam) => (
                      <MenuItem key={apiTeam.id} value={String(apiTeam.id)}>
                        {apiTeam.name} (id {apiTeam.id})
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
              ))}
            </Box>
            <Button
              sx={{ mt: 1 }}
              size="small"
              variant="outlined"
              onClick={handleSaveTeamLinks}
              disabled={isSavingLinks || isRunning}>
              {isSavingLinks ? 'Збереження...' : "Зберегти прив'язки команд"}
            </Button>
          </Box>
        )}

        {summaryCounts && (
          <Box mt={2}>
            <Typography variant="subtitle2" mb={1}>
              Оновлено: {summaryCounts.updated} · Без змін: {summaryCounts.unchanged} · Пропущено:{' '}
              {summaryCounts.skipped} · Помилок: {summaryCounts.error}
            </Typography>
            <Box maxHeight={260} overflow="auto" display="grid" gap={0.75}>
              {(results || []).slice(0, 200).map((item) => (
                <Box key={item.matchId} display="flex" alignItems="flex-start" gap={1}>
                  <Chip size="small" color={STATUS_COLORS[item.status]} label={STATUS_LABELS[item.status]} />
                  <Box>
                    <Typography variant="body2">{item.label}</Typography>
                    {!!item.changes.length && (
                      <Typography variant="caption" color="text.secondary">
                        {item.changes.join(' · ')}
                      </Typography>
                    )}
                    {!!item.message && (
                      <Typography variant="caption" color="text.secondary" display="block">
                        {item.message}
                      </Typography>
                    )}
                  </Box>
                </Box>
              ))}
            </Box>
            {(results || []).length > 200 && (
              <Typography variant="caption" color="text.secondary">
                Показано перші 200 рядків із {(results || []).length}
              </Typography>
            )}
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={onClose} disabled={isRunning}>
          Закрити
        </Button>
        <Button variant="contained" onClick={handleRun} disabled={isRunning}>
          {isRunning ? 'Синхронізація...' : 'Синхронізувати'}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default SyncMatchesModal;
