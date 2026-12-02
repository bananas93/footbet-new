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
  FormControlLabel,
  FormGroup,
  LinearProgress,
  Radio,
  RadioGroup,
  Typography,
} from '@mui/material';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '../../../helpers/supabase';
import { notify } from '../../../helpers/notify';
import { mapMatchFromDb } from '../../../helpers/mappers';
import { IMatch } from '../../../interfaces/match';
import { SyncOptions, SyncProgress, SyncResultItem, syncMatches } from '../../../helpers/footballSync';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  pageMatches: IMatch[];
  selectedIds: readonly (number | string)[];
  tournamentFilter: string;
  statusFilter: string;
}

type SyncScope = 'selected' | 'page' | 'filter';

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
}) => {
  const queryClient = useQueryClient();

  const selectedMatches = useMemo(
    () => pageMatches.filter((match) => selectedIds.includes(match.id)),
    [pageMatches, selectedIds],
  );

  const [scope, setScope] = useState<SyncScope>(selectedMatches.length ? 'selected' : 'page');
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

  const toggleOption = (key: keyof SyncOptions) => {
    setOptions((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const loadFilteredMatches = async (): Promise<IMatch[]> => {
    let query = supabase
      .from('matches')
      .select(MATCH_SELECT)
      .not('api_fixture_id', 'is', null)
      .order('match_date', { ascending: true });

    if (tournamentFilter !== 'all') {
      query = query.eq('tournament_id', Number(tournamentFilter));
    }

    if (statusFilter !== 'all') {
      query = query.eq('status', statusFilter);
    }

    if (options.skipFinished) {
      query = query.neq('status', 'Finished');
    }

    const { data, error } = await query;

    if (error) {
      throw new Error(error.message);
    }

    return (data || []).map(mapMatchFromDb) as IMatch[];
  };

  const scopeMatches = scope === 'selected' ? selectedMatches : pageMatches;

  const previewCount = useMemo(() => {
    if (scope === 'filter') {
      return null;
    }

    return scopeMatches.filter((match) => {
      if (!match.apiFixtureId) return false;
      if (options.skipFinished && match.status === 'Finished') return false;
      return true;
    }).length;
  }, [options.skipFinished, scope, scopeMatches]);

  const handleRun = async () => {
    if (!options.updateDate && !options.updateScore) {
      notify.warning('Обери хоча б одне: дату або рахунок');
      return;
    }

    setIsRunning(true);
    setResults(null);
    setErrors([]);
    setUsedFallback(false);
    setProgress({ phase: 'fetching', done: 0, total: 0 });

    try {
      const matches = scope === 'filter' ? await loadFilteredMatches() : scopeMatches;

      if (!matches.length) {
        notify.warning('Немає матчів для синхронізації');
        setIsRunning(false);
        setProgress(null);
        return;
      }

      const summary = await syncMatches(matches, options, setProgress);

      setResults(summary.results);
      setErrors(summary.errors);
      setUsedFallback(summary.usedFallback);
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

  return (
    <Dialog open={isOpen} onClose={isRunning ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>Синхронізація матчів з API-Football</DialogTitle>
      <DialogContent dividers>
        <Typography variant="body2" color="text.secondary" mb={1.5}>
          Дані беруться по api_fixture_id. Матчі без цього ID пропускаються — заповни його в картці матчу або через
          імпорт CSV.
        </Typography>

        <Typography variant="subtitle2" mt={1}>
          Які матчі синхронізувати
        </Typography>
        <RadioGroup value={scope} onChange={(event) => setScope(event.target.value as SyncScope)}>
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

        {previewCount !== null && (
          <Typography variant="body2" color="text.secondary">
            Буде запитано в API: {previewCount}
          </Typography>
        )}
        {previewCount !== null && previewCount > LARGE_BATCH_WARNING && (
          <Alert severity="info" sx={{ mt: 1 }}>
            Це {previewCount} матчів за один раз. Врахуй денний ліміт запитів твого тарифу API-Football.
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
            label="Пропускати матчі, які вже завершені в базі"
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

        {!!errors.length && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {errors.slice(0, 3).join('; ')}
            {errors.length > 3 ? ` (+${errors.length - 3})` : ''}
          </Alert>
        )}

        {summaryCounts && (
          <Box mt={2}>
            <Typography variant="subtitle2" mb={1}>
              Оновлено: {summaryCounts.updated} · Без змін: {summaryCounts.unchanged} · Пропущено:{' '}
              {summaryCounts.skipped} · Помилок: {summaryCounts.error}
            </Typography>
            <Box maxHeight={260} overflow="auto" display="grid" gap={0.75}>
              {(results || []).map((item) => (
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
