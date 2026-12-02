import { useState } from 'react';
import {
  Alert,
  Button,
  Divider,
  FormControl,
  FormControlLabel,
  Grid,
  InputLabel,
  MenuItem,
  Select,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ITournament } from '../../../interfaces/tournament';
import { notify } from '../../../helpers/notify';
import Modal from '../../../components/Modal/Modal';
import { supabase } from '../../../helpers/supabase';
import { uploadLogoFile } from '../../../helpers/storage';

interface EditTournamentModalProps {
  tournament: ITournament;
  isOpen: boolean;
  onClose: () => void;
}

// Fields that are hidden by the current switches are not in the form payload.
// Falling back to the stored value keeps a hidden section from wiping itself.
const pickNumber = (value: unknown, fallback: number): number => {
  if (value === undefined || value === null || value === '') {
    return Number(fallback || 0);
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number(fallback || 0);
};

const EditTournamentModal: React.FC<EditTournamentModalProps> = ({ tournament, isOpen, onClose }) => {
  const queryClient = useQueryClient();
  const [hasLogo, setHasLogo] = useState<boolean>(!!tournament.logo);
  const [isNationsLeague, setIsNationsLeague] = useState<boolean>(!!tournament.isNationsLeague);
  const [hasTable, setHasTable] = useState<boolean>(!!tournament.hasTable);

  const mutation = useMutation({
    mutationFn: async (formData: any) => {
      let logo: string | null = hasLogo ? tournament.logo || null : null;
      const hasLogoFile = formData.logoFile instanceof File && formData.logoFile.size > 0;

      if (hasLogoFile) {
        logo = await uploadLogoFile(formData.logoFile, 'tournaments');
      }

      const { error } = await supabase
        .from('tournaments')
        .update({
          name: formData.name,
          type: isNationsLeague ? 'national' : formData.type,
          is_nations_league: isNationsLeague,
          status: formData.status,
          has_table: hasTable,
          group_number: isNationsLeague ? 14 : pickNumber(formData.groupNumber, tournament.groupNumber),
          group_match_number: isNationsLeague ? 6 : pickNumber(formData.groupMatchNumber, tournament.groupMatchNumber),
          knockout_round: isNationsLeague ? 3 : pickNumber(formData.knockoutRound, tournament.knockoutRound),
          direct_next_round: isNationsLeague ? 1 : pickNumber(formData.directNextRound, tournament.directNextRound),
          playoff_round: isNationsLeague ? 0 : pickNumber(formData.playoffRound, tournament.playoffRound),
          champions_slots: hasTable ? pickNumber(formData.championsSlots, tournament.championsSlots) : 0,
          europa_slots: hasTable ? pickNumber(formData.europaSlots, tournament.europaSlots) : 0,
          relegation_slots: hasTable ? pickNumber(formData.relegationSlots, tournament.relegationSlots) : 0,
          third_place_match: isNationsLeague ? true : !!formData.thirdPlaceMatch,
          leagues: isNationsLeague ? 4 : pickNumber(formData.leagues, tournament.leagues || 1),
          api_league_id: formData.apiLeagueId ? Number(formData.apiLeagueId) : null,
          api_season: formData.apiSeason ? Number(formData.apiSeason) : null,
          logo,
        })
        .eq('id', tournament.id);

      if (error) {
        throw new Error(error.message);
      }

      return { message: 'Турнір успішно оновлено' };
    },
    onSuccess: (response) => {
      queryClient.invalidateQueries({ queryKey: ['tournaments'] });
      notify.success(response.message);
      onClose();
    },
    onError: (err: any) => {
      notify.error(err.message);
    },
  });

  const PaperProps = {
    component: 'form',
    onSubmit: (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const formData = new FormData(event.currentTarget);
      const formJson = Object.fromEntries((formData as any).entries());

      mutation.mutate({
        ...formJson,
        logoFile: formData.get('logoFile'),
        thirdPlaceMatch: formJson.thirdPlaceMatch === 'on',
      });
    },
  };

  const sectionTitle = (text: string) => (
    <Grid item xs={12}>
      <Typography variant="subtitle2" color="text.secondary">
        {text}
      </Typography>
      <Divider sx={{ mt: 0.5 }} />
    </Grid>
  );

  return (
    <Modal isOpen={isOpen} handleClose={onClose} title={`Редагувати ${tournament.name}`} isForm PaperProps={PaperProps}>
      <Grid container spacing={2} mt={0}>
        {sectionTitle('Основне')}

        <Grid item xs={12}>
          <TextField
            autoFocus
            required
            id="name"
            name="name"
            label="Назва турніру"
            fullWidth
            size="small"
            defaultValue={tournament.name}
          />
        </Grid>

        <Grid item xs={12} sm={6}>
          <FormControl fullWidth size="small">
            <InputLabel id="type-label">Тип турніру</InputLabel>
            <Select
              labelId="type-label"
              id="type"
              label="Тип турніру"
              name="type"
              disabled={isNationsLeague}
              defaultValue={tournament.type || 'club'}>
              <MenuItem value="club">Клубний</MenuItem>
              <MenuItem value="national">Збірні</MenuItem>
            </Select>
          </FormControl>
        </Grid>

        <Grid item xs={12} sm={6}>
          <FormControl fullWidth size="small">
            <InputLabel id="status-label">Статус турніру</InputLabel>
            <Select
              labelId="status-label"
              id="status"
              label="Статус турніру"
              name="status"
              defaultValue={tournament.status || 'scheduled'}>
              <MenuItem value="scheduled">Запланований</MenuItem>
              <MenuItem value="live">В прогресі</MenuItem>
              <MenuItem value="completed">Завершений</MenuItem>
            </Select>
          </FormControl>
        </Grid>

        {sectionTitle('Синхронізація з API-Football')}

        <Grid item xs={12} sm={6}>
          <TextField
            id="apiLeagueId"
            name="apiLeagueId"
            label="League ID"
            type="number"
            fullWidth
            size="small"
            defaultValue={tournament.apiLeagueId ?? ''}
            helperText="39 це АПЛ, 140 Ла Ліга"
          />
        </Grid>

        <Grid item xs={12} sm={6}>
          <TextField
            id="apiSeason"
            name="apiSeason"
            label="Сезон"
            type="number"
            fullWidth
            size="small"
            defaultValue={tournament.apiSeason ?? ''}
            helperText="Рік початку, наприклад 2024"
          />
        </Grid>

        {sectionTitle('Формат')}

        <Grid item xs={12}>
          <FormControlLabel
            control={
              <Switch
                id="nationsLeagueFormat"
                name="nationsLeagueFormat"
                color="primary"
                checked={isNationsLeague}
                onChange={(event) => setIsNationsLeague(event.target.checked)}
              />
            }
            label="Формат UEFA Nations League"
          />
        </Grid>

        {isNationsLeague ? (
          <Grid item xs={12}>
            <Alert severity="info">
              Пресет сам виставить: тип «збірні», 4 ліги (A/B/C/D), 14 груп, 6 матчів у групі, 3 раунди плейофу, 1
              команда напряму в наступний раунд і матч за 3 місце. Поля нижче для цього формату не потрібні.
            </Alert>
          </Grid>
        ) : (
          <>
            <Grid item xs={12} sm={6}>
              <TextField
                id="leagues"
                name="leagues"
                label="Кількість ліг"
                type="number"
                fullWidth
                size="small"
                defaultValue={tournament.leagues ?? 1}
              />
            </Grid>
            <Grid item xs={12} sm={6}>
              <TextField
                id="groupNumber"
                name="groupNumber"
                label="Кількість груп"
                type="number"
                fullWidth
                size="small"
                defaultValue={tournament.groupNumber ?? 0}
                helperText="0 для чемпіонату в один круг таблиці"
              />
            </Grid>
            <Grid item xs={12} sm={6}>
              <TextField
                id="groupMatchNumber"
                name="groupMatchNumber"
                label="Матчів у групі"
                type="number"
                fullWidth
                size="small"
                defaultValue={tournament.groupMatchNumber ?? 0}
              />
            </Grid>
            <Grid item xs={12} sm={6}>
              <TextField
                id="knockoutRound"
                name="knockoutRound"
                label="Раундів плейофу"
                type="number"
                fullWidth
                size="small"
                defaultValue={tournament.knockoutRound ?? 0}
              />
            </Grid>
            <Grid item xs={12} sm={6}>
              <TextField
                id="directNextRound"
                name="directNextRound"
                label="Виходять напряму"
                type="number"
                fullWidth
                size="small"
                defaultValue={tournament.directNextRound ?? 0}
                helperText="З групи в наступний раунд"
              />
            </Grid>
            <Grid item xs={12} sm={6}>
              <TextField
                id="playoffRound"
                name="playoffRound"
                label="Йдуть у стикові матчі"
                type="number"
                fullWidth
                size="small"
                defaultValue={tournament.playoffRound ?? 0}
              />
            </Grid>
            <Grid item xs={12}>
              <FormControlLabel
                control={
                  <Switch
                    id="thirdPlaceMatch"
                    name="thirdPlaceMatch"
                    color="primary"
                    defaultChecked={!!tournament.thirdPlaceMatch}
                  />
                }
                label="Матч за 3 місце"
              />
            </Grid>
          </>
        )}

        {sectionTitle('Турнірна таблиця')}

        <Grid item xs={12}>
          <FormControlLabel
            control={
              <Switch
                id="hasTable"
                name="hasTable"
                color="primary"
                checked={hasTable}
                onChange={(event) => setHasTable(event.target.checked)}
              />
            }
            label="Показувати таблицю"
          />
        </Grid>

        {hasTable && (
          <>
            <Grid item xs={12} sm={4}>
              <TextField
                id="championsSlots"
                name="championsSlots"
                label="Слоти Champions League"
                type="number"
                fullWidth
                size="small"
                defaultValue={tournament.championsSlots ?? 0}
              />
            </Grid>
            <Grid item xs={12} sm={4}>
              <TextField
                id="europaSlots"
                name="europaSlots"
                label="Слоти Europa League"
                type="number"
                fullWidth
                size="small"
                defaultValue={tournament.europaSlots ?? 0}
              />
            </Grid>
            <Grid item xs={12} sm={4}>
              <TextField
                id="relegationSlots"
                name="relegationSlots"
                label="Команд на виліт"
                type="number"
                fullWidth
                size="small"
                defaultValue={tournament.relegationSlots ?? 0}
              />
            </Grid>
          </>
        )}

        {sectionTitle('Лого')}

        <Grid item xs={12}>
          {hasLogo && (
            <Grid container alignItems="center" spacing={1} mb={1}>
              <Grid item>
                <img src={tournament.logo} width={32} height={32} alt={tournament.name} />
              </Grid>
              <Grid item>
                <Button size="small" color="error" onClick={() => setHasLogo(false)}>
                  Видалити поточне лого
                </Button>
              </Grid>
            </Grid>
          )}
          <TextField
            id="logoFile"
            name="logoFile"
            label={hasLogo ? 'Замінити лого' : 'Завантажити лого'}
            type="file"
            fullWidth
            size="small"
            InputLabelProps={{ shrink: true }}
            inputProps={{ accept: 'image/*' }}
          />
        </Grid>
      </Grid>
    </Modal>
  );
};

export default EditTournamentModal;
