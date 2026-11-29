import { useState, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { Player, Team, SeedEntry, Tournament, RandomTeamDraw } from '@shared/types';
import { drawTeams } from '@shared/rules/teamDraw';
import { makeSeed } from '@shared/rules/rng';
import { showWarning } from '@shared/utils/toast';
import { showConfirm } from '@shared/utils/confirm';
import { notifyTournamentWrite } from '@shared/utils/dataWrites';
import { resolveCompetitionRules } from '@shared/rules/competitionRules';
import { primaryCoachName, rosterOf, teamRosterWrite, type RosterEntry, type StaffEntry } from '@shared/rules/teamComposition';
import TeamRosterEditor, { type TeamRosterDraft } from './TeamRosterEditor';
import PlayerBirthYears from './PlayerBirthYears';
import { usesAgeTiebreak } from '@shared/rules/competitionRules';

/** 팀 노드에 새 명단(roster/staff)과 옛 필드(memberIds/memberNames/coachName)를 함께 넣는다 */
function withRoster(tm: Team, roster: RosterEntry[], staff: StaffEntry[]): Team {
  const w = teamRosterWrite(roster, staff);
  const { coachName: _c, coachId: _ci, ...rest } = tm;
  void _c; void _ci;
  return {
    ...rest,
    roster: w.roster,
    staff: w.staff,
    memberIds: w.memberIds,
    memberNames: w.memberNames,
    ...(w.coachName ? { coachName: w.coachName } : {}),
    ...(w.coachId ? { coachId: w.coachId } : {}),
  };
}

// Firebase can return arrays as objects with numeric keys; ensure we always get an array
function toArray<T>(val: T[] | Record<string, T> | undefined | null): T[] {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  if (typeof val === 'object') return Object.values(val);
  return [];
}

// ========================
// 한글 IME 안전 입력 컴포넌트
// React DOM 트리 완전 우회 - 순수 native DOM으로 input 생성
// React의 이벤트 위임/값 추적이 input에 전혀 개입하지 않음
// ========================
function KoreanNameInput({ onSubmit, placeholder, ariaLabel }: {
  onSubmit: (name: string, gender: string) => void;
  placeholder?: string;
  ariaLabel?: string;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const composingRef = useRef(false);

  const submit = useCallback(() => {
    const input = inputRef.current;
    const select = selectRef.current;
    if (!input) return;
    const trimmed = input.value.trim();
    if (!trimmed) return;
    onSubmit(trimmed, select?.value || '');
    input.value = '';
    if (select) select.value = '';
    input.focus();
  }, [onSubmit]);

  return (
    <div style={{ display: 'flex', gap: '4px' }}>
      <input
        ref={inputRef}
        className="input"
        style={{ flex: 1, fontSize: '0.875rem' }}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
        onKeyDown={e => {
          if (e.key === 'Enter' && !composingRef.current) {
            e.preventDefault();
            submit();
          }
        }}
        placeholder={placeholder || t('admin.tournamentDetail.koreanInput.playerNamePlaceholder')}
        aria-label={ariaLabel}
      />
      <select
        ref={selectRef}
        className="input"
        style={{ width: '64px', fontSize: '0.875rem' }}
        aria-label={t('admin.tournamentDetail.koreanInput.genderAriaLabel')}
      >
        <option value="">{t('admin.tournamentDetail.koreanInput.genderLabel')}</option>
        <option value="male">{t('admin.tournamentDetail.koreanInput.genderMale')}</option>
        <option value="female">{t('admin.tournamentDetail.koreanInput.genderFemale')}</option>
      </select>
      <button
        type="button"
        className="btn btn-success"
        style={{ fontSize: '0.875rem', padding: '0.5rem 0.75rem' }}
        onClick={submit}
        aria-label={t('admin.tournamentDetail.koreanInput.addPlayerAriaLabel')}
      >
        +
      </button>
    </div>
  );
}

// ========================
// Players Tab
// ========================
export interface PlayersTabProps {
  tournament: Tournament;
  tournamentPlayers: Player[];
  globalPlayers: Player[];
  addTournamentPlayer: (player: Omit<Player, 'id' | 'createdAt'>) => Promise<string | null>;
  deleteTournamentPlayer: (id: string) => Promise<void>;
  addPlayersFromGlobal: (players: Player[]) => Promise<void>;
  updateTournament: (data: Record<string, unknown>) => Promise<boolean | void>;
  isTeamType: boolean;
  teams: Team[];
  setTeamsBulk: (teams: Team[]) => Promise<void>;
}

function PlayersTab({ tournament, tournamentPlayers, globalPlayers, addTournamentPlayer, deleteTournamentPlayer, addPlayersFromGlobal, updateTournament, isTeamType, teams, setTeamsBulk }: PlayersTabProps) {
  const { t } = useTranslation();
  const [generating, setGenerating] = useState(false);
  const [showGlobalModal, setShowGlobalModal] = useState(false);
  const [bulkNames, setBulkNames] = useState('');
  const [selectedGlobalIds, setSelectedGlobalIds] = useState<string[]>([]);
  const [selectedPlayerIds, setSelectedPlayerIds] = useState<Set<string>>(new Set());
  const [seeds, setSeeds] = useState<SeedEntry[]>(toArray(tournament.seeds));
  const [editingTeamId, setEditingTeamId] = useState<string | null>(null);
  // 팀별 설정 편집용 로컬 state (Firebase 즉시 쓰기 대신 로컬에서 편집 후 저장)
  const [editMaxReserves, setEditMaxReserves] = useState<string>('');
  const [editGenderMale, setEditGenderMale] = useState<string>('');
  const [editGenderFemale, setEditGenderFemale] = useState<string>('');

  // 편집 모드 진입 시 현재 값 로드
  const startEditing = useCallback((teamId: string) => {
    const team = teams.find(t => t.id === teamId);
    if (!team) return;
    setEditMaxReserves(team.maxReserves != null ? String(team.maxReserves) : '');
    setEditGenderMale(team.genderRatio?.male != null ? String(team.genderRatio.male) : '');
    setEditGenderFemale(team.genderRatio?.female != null ? String(team.genderRatio.female) : '');
    setEditingTeamId(teamId);
  }, [teams]);

  // 편집 중인 팀 명단의 저장하지 않은 변경 (TeamRosterEditor가 알려 준다)
  const rosterDraftRef = useRef<{ teamId: string; draft: TeamRosterDraft } | null>(null);

  /** 명단 편집기에서 새로 등록했지만 명단에 남지 않은 대회 선수를 지운다 (고아 선수 방지) */
  const removeUnusedAdded = useCallback(async (addedIds: string[], keep: RosterEntry[]) => {
    for (const id of addedIds) {
      if (!keep.some(r => r.playerId === id)) await deleteTournamentPlayer(id);
    }
  }, [deleteTournamentPlayer]);

  /**
   * 편집을 닫거나 다른 팀으로 옮기기 전: 저장하지 않은 명단 변경이 있으면 확인을 받는다.
   * 버리면 이번 편집에서 새로 등록한 선수도 지운다.
   */
  const confirmLeaveEditing = useCallback(async (): Promise<boolean> => {
    const pending = rosterDraftRef.current;
    if (!pending || pending.teamId !== editingTeamId) return true;
    const team = teams.find(tm => tm.id === pending.teamId);
    if (!await showConfirm({ message: t('admin.teamRoster.unsavedConfirm', { team: team?.name ?? '' }) })) return false;
    rosterDraftRef.current = null;
    await removeUnusedAdded(pending.draft.addedIds, team ? rosterOf(team) : []);
    return true;
  }, [editingTeamId, teams, removeUnusedAdded, t]);

  // 편집 저장: 팀 설정과 함께 저장하지 않은 명단 변경도 저장한다 (한 번의 저장으로 아무것도 잃지 않게)
  const saveTeamSettings = useCallback(async () => {
    if (!editingTeamId) return;
    const male = editGenderMale === '' ? undefined : Number(editGenderMale);
    const female = editGenderFemale === '' ? undefined : Number(editGenderFemale);
    const newRatio = (male == null && female == null) ? undefined : { male: male ?? 0, female: female ?? 0 };
    const pending = rosterDraftRef.current?.teamId === editingTeamId ? rosterDraftRef.current.draft : null;
    const updated = teams.map(t => t.id !== editingTeamId ? t : {
      ...(pending ? withRoster(t, pending.roster, pending.staff) : t),
      maxReserves: editMaxReserves === '' ? undefined : Number(editMaxReserves),
      genderRatio: newRatio,
    });
    await setTeamsBulk(updated);
    if (pending) {
      rosterDraftRef.current = null;
      await removeUnusedAdded(pending.addedIds, pending.roster);
    }
    setEditingTeamId(null);
  }, [editingTeamId, editMaxReserves, editGenderMale, editGenderFemale, teams, setTeamsBulk, removeUnusedAdded]);
  const teamRules = resolveCompetitionRules(tournament).teamComposition;

  /** 팀 명단 저장 (M0h): 새 필드(roster/staff)와 옛 필드(memberIds/memberNames/coachName)를 함께 쓴다 */
  const saveTeamRoster = useCallback(async (teamId: string, roster: RosterEntry[], staff: StaffEntry[], addedIds: string[] = []) => {
    const updated = teams.map(tm => (tm.id !== teamId ? tm : withRoster(tm, roster, staff)));
    await setTeamsBulk(updated);
    if (rosterDraftRef.current?.teamId === teamId) rosterDraftRef.current = null;
    await removeUnusedAdded(addedIds, roster);
  }, [teams, setTeamsBulk, removeUnusedAdded]);
  const [showAddTeamModal, setShowAddTeamModal] = useState(false);
  const [newTeamName, setNewTeamName] = useState('');
  const [newTeamCoach, setNewTeamCoach] = useState('');
  const [newTeamMembers, setNewTeamMembers] = useState<{ name: string; gender: '' | 'male' | 'female' }[]>([]);
  const composingRef = useRef(false);
  const isManualTeam = tournament.type === 'team';

  const openAddTeamModal = useCallback(() => {
    setNewTeamName('');
    setNewTeamCoach('');
    setNewTeamMembers([]);
    setShowAddTeamModal(true);
  }, []);

  const handleAddTeamFromModal = useCallback(async () => {
    const nextIdx = teams.length + 1;
    const name = newTeamName.trim() || t('admin.tournamentDetail.playersTabInline.defaultTeamName', { idx: nextIdx });
    // 모달에서 입력한 멤버들을 선수로 등록하면서 팀에 추가
    const roster: RosterEntry[] = [];
    for (const m of newTeamMembers) {
      const id = await addTournamentPlayer({ name: m.name, gender: m.gender || undefined });
      if (id) roster.push({ playerId: id, name: m.name, gender: m.gender });
    }
    const w = teamRosterWrite(roster, newTeamCoach.trim() ? [{ role: 'coach', name: newTeamCoach.trim() }] : []);
    const newTeam: Team = {
      id: `team_${Date.now()}`,
      name,
      roster: w.roster,
      staff: w.staff,
      memberIds: w.memberIds,
      memberNames: w.memberNames,
      ...(w.coachName ? { coachName: w.coachName } : {}),
    };
    await setTeamsBulk([...teams, newTeam]);
    setShowAddTeamModal(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [teams, newTeamName, newTeamCoach, newTeamMembers, addTournamentPlayer, setTeamsBulk, t]);

  const handleDeleteTeam = useCallback(async (teamId: string) => {
    if (!await showConfirm({ message: t('admin.tournamentDetail.playersTabInline.deleteTeamConfirm'), destructive: true })) return;
    await setTeamsBulk(teams.filter(t => t.id !== teamId));
  }, [teams, setTeamsBulk]);


  const toggleSeed = (playerId: string, name: string) => {
    const existing = seeds.findIndex(s => s.playerId === playerId);
    if (existing >= 0) {
      setSeeds(seeds.filter((_, i) => i !== existing));
    } else {
      setSeeds([...seeds, { position: seeds.length + 1, playerId, name }]);
    }
  };

  const saveSeeds = async () => {
    notifyTournamentWrite(await updateTournament({ seeds }), t);
  };

  const handleBulkAdd = useCallback(async () => {
    const names = bulkNames.split('\n').map(n => n.trim()).filter(n => n);
    for (const name of names) {
      await addTournamentPlayer({ name });
    }
    setBulkNames('');
  }, [bulkNames, addTournamentPlayer]);

  const handleImportGlobal = useCallback(async () => {
    const toImport = globalPlayers.filter(p => selectedGlobalIds.includes(p.id));
    if (toImport.length === 0) return;
    await addPlayersFromGlobal(toImport);
    setSelectedGlobalIds([]);
    setShowGlobalModal(false);
  }, [globalPlayers, selectedGlobalIds, addPlayersFromGlobal]);

  const toggleGlobalSelect = useCallback((playerId: string) => {
    setSelectedGlobalIds(prev =>
      prev.includes(playerId) ? prev.filter(id => id !== playerId) : [...prev, playerId]
    );
  }, []);

  const generateRandomTeams = useCallback(async () => {
    if (tournamentPlayers.length < 3) return;
    setGenerating(true);
    try {
      const teamSize = tournament.teamRules?.teamSize || 3;
      const genderRatio = tournament.teamRules?.genderRatio;
      const configuredRatio = genderRatio && (genderRatio.male > 0 || genderRatio.female > 0) ? genderRatio : null;

      const males = tournamentPlayers.filter(p => p.gender === 'male');
      const females = tournamentPlayers.filter(p => p.gender === 'female');
      if (configuredRatio && males.length > 0 && females.length > 0) {
        const teamCount = Math.floor(tournamentPlayers.length / teamSize);
        const requiredMales = configuredRatio.male * teamCount;
        const requiredFemales = configuredRatio.female * teamCount;
        if (males.length < requiredMales || females.length < requiredFemales) {
          showWarning(t('admin.tournamentDetail.playersTabInline.genderShortageAlert', { requiredMale: requiredMales, requiredFemale: requiredFemales, currentMale: males.length, currentFemale: females.length }));
          return;
        }
      }

      // 재현 가능한 추첨(shared/rules/teamDraw): seed와 결과를 대회에 기록한다.
      // 성별 비율 설정이 없으면 여자 선수를 팀에 고르게 나눈다. 팀에 못 들어간 선수는 알려 준다(조용히 빠뜨리지 않음).
      const seed = makeSeed(Date.now(), Math.random());
      const draw = drawTeams({
        players: tournamentPlayers.map(p => ({ id: p.id, gender: p.gender })),
        teamSize,
        seed,
        genderRatio: configuredRatio,
      });
      const byId = new Map(tournamentPlayers.map(p => [p.id, p]));
      const newTeams: Team[] = draw.teams.map((ids, i) => ({
        id: `team_${i + 1}`,
        name: t('admin.tournamentDetail.playersTabInline.defaultTeamName', { idx: i + 1 }),
        memberIds: ids,
        memberNames: ids.map(id => byId.get(id)?.name || id),
      }));
      await setTeamsBulk(newTeams);
      const record: RandomTeamDraw = {
        seed,
        drawnAt: Date.now(),
        teamSize,
        playerIds: tournamentPlayers.map(p => p.id),
        teams: newTeams.map(tm => ({ id: tm.id, memberIds: tm.memberIds })),
        ...(draw.unassigned.length > 0 ? { unassignedIds: draw.unassigned } : {}),
      };
      notifyTournamentWrite(await updateTournament({ randomTeamDraw: record }), t);
      if (draw.unassigned.length > 0) {
        showWarning(t('common.competitionRules.draw.unassigned', {
          count: draw.unassigned.length,
          names: draw.unassigned.map(id => byId.get(id)?.name || id).join(', '),
        }));
      }
    } finally {
      setGenerating(false);
    }
  }, [tournamentPlayers, tournament.teamRules, setTeamsBulk, updateTournament, t]);

  return (
    <div className="space-y-6">
      {/* 개인전 또는 랜덤 팀리그: 전역 선수 등록 */}
      {!isManualTeam && (
      <div className="card space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-4">
          <h2 className="text-xl font-bold text-center">{t('admin.tournamentDetail.playersTab.tournamentPlayers')} ({tournamentPlayers.length}{t('common.units.person')})</h2>
          <button
            className="btn btn-secondary"
            onClick={() => setShowGlobalModal(true)}
            aria-label={t('admin.tournamentDetail.playersTab.importFromGlobal')}
          >
            {t('admin.tournamentDetail.playersTab.importFromGlobal')}
          </button>
        </div>

        {/* 선수 추가 */}
        <div className="card space-y-4">
          <h3 className="text-lg font-bold">{t('admin.tournamentDetail.playersTab.addPlayerTitle')}</h3>

          {/* 개별 추가 - 비제어 컴포넌트 (한글 IME 호환) */}
          <KoreanNameInput
            placeholder={t('admin.tournamentDetail.playersTabInline.playerNamePlaceholder')}
            ariaLabel={t('admin.tournamentDetail.playersTabInline.playerNameAriaLabel')}
            onSubmit={async (name, gender) => {
              await addTournamentPlayer({ name, gender: (gender as 'male' | 'female') || undefined });
            }}
          />

          {/* 일괄 추가 */}
          <details>
            <summary className="text-sm text-blue-400 cursor-pointer">{t('admin.tournamentDetail.playersTabInline.bulkAddSummary')}</summary>
            <div className="mt-2 space-y-2">
              <textarea
                className="input w-full h-32"
                value={bulkNames}
                onChange={e => setBulkNames(e.target.value)}
                placeholder={t('admin.tournamentDetail.playersTabInline.bulkAddPlaceholder')}
                aria-label={t('admin.tournamentDetail.playersTabInline.bulkAddAriaLabel')}
              />
              <button
                className="btn btn-success w-full"
                onClick={handleBulkAdd}
                disabled={!bulkNames.trim()}
              >
                {t('admin.tournamentDetail.playersTabInline.bulkAddButton', { count: bulkNames.trim() ? bulkNames.trim().split('\n').filter(n => n.trim()).length : 0 })}
              </button>
            </div>
          </details>
        </div>

        {tournamentPlayers.length === 0 ? (
          <p className="text-gray-400 text-center">{t('admin.tournamentDetail.playersTab.noPlayers')}</p>
        ) : (
          <>
            <div className="flex justify-between items-center flex-wrap gap-2 mb-2">
              <label className="flex items-center gap-2 cursor-pointer" style={{ minHeight: '44px' }}>
                <input
                  type="checkbox"
                  checked={selectedPlayerIds.size === tournamentPlayers.length && tournamentPlayers.length > 0}
                  ref={el => { if (el) el.indeterminate = selectedPlayerIds.size > 0 && selectedPlayerIds.size < tournamentPlayers.length; }}
                  onChange={() => {
                    if (selectedPlayerIds.size === tournamentPlayers.length) setSelectedPlayerIds(new Set());
                    else setSelectedPlayerIds(new Set(tournamentPlayers.map(p => p.id)));
                  }}
                  aria-label={t('common.selectAll')}
                  style={{ width: '20px', height: '20px' }}
                />
                <span className="text-sm text-gray-300">{t('common.selectAll')} ({selectedPlayerIds.size}/{tournamentPlayers.length})</span>
              </label>
              {selectedPlayerIds.size > 0 && (
                <button
                  className="btn btn-danger text-sm"
                  style={{ minHeight: '44px' }}
                  onClick={async () => {
                    if (!await showConfirm({ message: t('admin.tournamentDetail.playersTabInline.bulkDeleteConfirm', { count: selectedPlayerIds.size }), destructive: true })) return;
                    for (const id of selectedPlayerIds) await deleteTournamentPlayer(id);
                    setSelectedPlayerIds(new Set());
                  }}
                  aria-label={t('admin.tournamentDetail.playersTabInline.bulkDelete', { count: selectedPlayerIds.size })}
                >
                  {t('admin.tournamentDetail.playersTabInline.bulkDelete', { count: selectedPlayerIds.size })}
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
              {tournamentPlayers.map(p => (
                <div key={p.id} className={`flex items-center justify-between bg-gray-800 rounded-lg px-4 py-3 border ${selectedPlayerIds.has(p.id) ? 'border-yellow-500' : 'border-gray-600'}`}>
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selectedPlayerIds.has(p.id)}
                      onChange={() => setSelectedPlayerIds(prev => {
                        const next = new Set(prev);
                        if (next.has(p.id)) next.delete(p.id); else next.add(p.id);
                        return next;
                      })}
                      aria-label={t('common.select', { name: p.name })}
                      style={{ width: '18px', height: '18px', flexShrink: 0 }}
                    />
                    <span className="font-bold">{p.name}</span>
                    {isTeamType && p.gender === 'male' && <span className="ml-1 text-xs text-blue-400">{t('common.gender.male')}</span>}
                    {isTeamType && p.gender === 'female' && <span className="ml-1 text-xs text-pink-400">{t('common.gender.female')}</span>}
                    {p.club && <span className="ml-2 text-sm opacity-75">({p.club})</span>}
                    {p.class && <span className="ml-2 text-sm opacity-75">[{p.class}]</span>}
                  </div>
                  <button
                    className="text-red-400 hover:text-red-300 font-bold text-lg"
                    onClick={() => deleteTournamentPlayer(p.id)}
                    aria-label={t('admin.tournamentDetail.playersTabInline.deletePlayerAriaLabel', { name: p.name })}
                  >
                    x
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
      )}

      {/* 출생 연도 (비공개, 동률 기준 '나이'를 쓸 때만, M1c) */}
      {!isTeamType && usesAgeTiebreak(tournament) && <PlayerBirthYears tournamentId={tournament.id} players={tournamentPlayers} />}

      {isTeamType && (
        <div className="card space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-4">
            <h2 className="text-xl font-bold text-center">{t('admin.tournamentDetail.playersTabInline.teamCompositionTitle', { count: teams.length })}</h2>
            <div className="flex gap-2">
              {tournament.type === 'randomTeamLeague' && (
                <button
                  className="btn btn-accent"
                  onClick={generateRandomTeams}
                  disabled={generating || tournamentPlayers.length < 3}
                  aria-label={t('admin.tournamentDetail.playersTabInline.randomTeamAriaLabel')}
                >
                  {generating ? t('admin.tournamentDetail.playersTabInline.generating') : t('admin.tournamentDetail.playersTabInline.randomTeamGenerate')}
                </button>
              )}
              <button className="btn btn-success" onClick={openAddTeamModal} aria-label={t('admin.tournamentDetail.playersTabInline.addNewTeamAriaLabel')}>
                {t('admin.tournamentDetail.playersTabInline.addNewTeam')}
              </button>
            </div>
          </div>

          {tournament.type === 'randomTeamLeague' && tournament.randomTeamDraw?.seed && (
            <p className="text-sm text-gray-400">{t('common.competitionRules.draw.seed', { seed: tournament.randomTeamDraw.seed })}</p>
          )}

          {/* 팀 카드 목록 */}
          {teams.length === 0 ? (
            <p className="text-gray-400 text-center">{t('admin.tournamentDetail.playersTabInline.noTeams')}</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {teams.map(team => {
                const isEditing = editingTeamId === team.id;
                const globalMaxReserves = tournament.teamRules?.maxReserves;
                const globalGenderRatio = tournament.teamRules?.genderRatio;
                const teamRoster = rosterOf(team, tournamentPlayers);
                const memberCount = teamRoster.length;
                const coachName = primaryCoachName(team);
                return (
                  <div key={team.id} className="bg-gray-800 rounded-lg p-4 border border-gray-600">
                    <div className="flex items-center justify-between">
                      <h3 className="text-lg font-bold text-cyan-400">{coachName ? t('admin.tournamentDetail.playersTabInline.teamHeaderWithCoach', { name: team.name, count: memberCount, coach: coachName }) : t('admin.tournamentDetail.playersTabInline.teamHeader', { name: team.name, count: memberCount })}</h3>
                      <div className="flex items-center gap-2">
                        <button
                          className="text-sm text-blue-400 hover:text-blue-300"
                          onClick={async () => {
                            // 저장하지 않은 명단 변경이 있으면 확인 (편집을 닫거나 다른 팀을 열 때)
                            if (!await confirmLeaveEditing()) return;
                            if (isEditing) setEditingTeamId(null); else startEditing(team.id);
                          }}
                          aria-label={isEditing ? t('admin.tournamentDetail.playersTabInline.foldAriaLabel', { name: team.name }) : t('admin.tournamentDetail.playersTabInline.editAriaLabel', { name: team.name })}
                        >
                          {isEditing ? t('admin.tournamentDetail.playersTabInline.foldButton') : t('admin.tournamentDetail.playersTabInline.editButton')}
                        </button>
                        <button
                          className="text-sm text-red-400 hover:text-red-300"
                          onClick={() => handleDeleteTeam(team.id)}
                          aria-label={t('admin.tournamentDetail.playersTabInline.deleteAriaLabel', { name: team.name })}
                        >
                          {t('admin.tournamentDetail.playersTabInline.deleteButton')}
                        </button>
                      </div>
                    </div>
                    {/* 팀 멤버 목록 (편집 중이 아닐 때): 성별·시각 등급·소속 */}
                    {!isEditing && (
                    <ul className="mt-2 space-y-1">
                      {teamRoster.map(m => (
                        <li key={m.playerId} className="bg-gray-700 rounded px-3 py-1.5 text-gray-200">
                          {m.name}
                          {m.gender === 'male' && <span className="ml-1 text-xs text-blue-400">{t('common.gender.male')}</span>}
                          {m.gender === 'female' && <span className="ml-1 text-xs text-pink-400">{t('common.gender.female')}</span>}
                          {m.visualClass && m.visualClass !== 'unknown' && <span className="ml-1 text-xs text-gray-300">[{t(`common.teamComposition.visualClass.${m.visualClass}`)}]</span>}
                          {m.affiliation && <span className="ml-1 text-xs text-gray-400">({m.affiliation})</span>}
                        </li>
                      ))}
                    </ul>
                    )}
                    {memberCount === 0 && (
                      <p className="text-gray-400 text-sm mt-2">{t('admin.tournamentDetail.playersTabInline.addMemberPlaceholder')}</p>
                    )}
                    {/* 편집 모드에서만 추가/설정 표시 */}
                    {isEditing && <>
                    {/* 팀 명단 편집: 선수·관계자 (M0h) */}
                    <TeamRosterEditor
                      team={team}
                      players={tournamentPlayers}
                      rules={teamRules}
                      onAddPlayer={(name, gender) => addTournamentPlayer({ name, gender: gender || undefined })}
                      onSave={(roster, staff, addedIds) => saveTeamRoster(team.id, roster, staff, addedIds)}
                      onDraftChange={draft => {
                        if (draft) rosterDraftRef.current = { teamId: team.id, draft };
                        else if (rosterDraftRef.current?.teamId === team.id) rosterDraftRef.current = null;
                      }}
                    />
                    {/* Per-team settings editor (로컬 state로 편집, 저장 버튼으로 한번에 반영) */}
                      <div className="mt-3 pt-3 border-t border-gray-700 space-y-3">
                        <p className="text-xs text-gray-400">
                          {t('admin.tournamentDetail.playersTabInline.teamSettingsHint')}{globalMaxReserves != null || globalGenderRatio ? t('admin.tournamentDetail.playersTabInline.teamSettingsHintDefaults', { reserves: globalMaxReserves ?? '-', male: globalGenderRatio?.male ?? '-', female: globalGenderRatio?.female ?? '-' }) : ''})
                        </p>
                        <div>
                          <label className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.playersTabInline.reserveCountLabel')}</label>
                          <input
                            type="number"
                            className="input w-full"
                            min={0}
                            max={20}
                            value={editMaxReserves}
                            placeholder={globalMaxReserves != null ? t('admin.tournamentDetail.playersTabInline.reservePlaceholderDefault', { value: globalMaxReserves }) : t('admin.tournamentDetail.playersTabInline.reservePlaceholderNone')}
                            onChange={e => setEditMaxReserves(e.target.value)}
                            aria-label={t('admin.tournamentDetail.playersTabInline.reserveAriaLabel', { team: team.name })}
                          />
                        </div>
                        <div>
                          <label className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.playersTabInline.genderRatioLabel')}</label>
                          <div className="flex gap-2">
                            <div className="flex-1">
                              <label className="block text-xs text-gray-300 mb-0.5">{t('admin.tournamentDetail.playersTabInline.maleLabel')}</label>
                              <input
                                type="number"
                                className="input w-full"
                                min={0}
                                max={20}
                                value={editGenderMale}
                                placeholder={globalGenderRatio ? t('admin.tournamentDetail.playersTabInline.genderPlaceholderDefault', { value: globalGenderRatio.male }) : t('admin.tournamentDetail.playersTabInline.genderPlaceholderNone')}
                                onChange={e => setEditGenderMale(e.target.value)}
                                aria-label={t('admin.tournamentDetail.playersTabInline.maleAriaLabel', { team: team.name })}
                              />
                            </div>
                            <div className="flex-1">
                              <label className="block text-xs text-gray-300 mb-0.5">{t('admin.tournamentDetail.playersTabInline.femaleLabel')}</label>
                              <input
                                type="number"
                                className="input w-full"
                                min={0}
                                max={20}
                                value={editGenderFemale}
                                placeholder={globalGenderRatio ? t('admin.tournamentDetail.playersTabInline.genderPlaceholderDefault', { value: globalGenderRatio.female }) : t('admin.tournamentDetail.playersTabInline.genderPlaceholderNone')}
                                onChange={e => setEditGenderFemale(e.target.value)}
                                aria-label={t('admin.tournamentDetail.playersTabInline.femaleAriaLabel', { team: team.name })}
                              />
                            </div>
                          </div>
                        </div>
                        <button
                          className="btn btn-primary w-full"
                          onClick={saveTeamSettings}
                          aria-label={t('admin.tournamentDetail.playersTabInline.saveSettingsAriaLabel')}
                        >
                          {t('admin.tournamentDetail.playersTabInline.saveSettingsButton')}
                        </button>
                      </div>
                    </>}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 수동 모드: 탑시드 지정 → 시드 수만큼 조 자동 생성 */}
      {tournament.formatType === 'manual' && tournamentPlayers.length >= 4 && (() => {
        const seedLabel = (idx: number) => String.fromCharCode(65 + idx);
        const maxSeeds = Math.min(16, Math.floor(tournamentPlayers.length / 2));
        const currentGroupCount = tournament.qualifyingConfig?.groupCount || 0;
        return (
          <div className="card space-y-4">
            <h3 className="text-lg font-bold text-yellow-400">{t('admin.tournamentDetail.topSeedSection.title')}</h3>
            <p className="text-gray-400 text-sm">
              {t('admin.tournamentDetail.topSeedSection.descriptionManual')}
            </p>
            <div className="space-y-2">
              {tournamentPlayers.map((player) => {
                const seedIdx = seeds.findIndex(s => s.playerId === player.id);
                const hasSeed = seedIdx >= 0;
                const label = hasSeed ? seedLabel(seedIdx) : '-';
                return (
                  <div key={player.id} className="flex items-center gap-3 bg-gray-800 rounded p-2">
                    <button
                      className={`w-8 h-8 rounded-full text-sm font-bold ${
                        hasSeed ? 'bg-yellow-500 text-black' : 'bg-gray-700 text-gray-400'
                      }`}
                      aria-label={hasSeed ? t('admin.tournamentDetail.topSeedSection.seedRemoveAriaLabel', { name: player.name, label }) : t('admin.tournamentDetail.topSeedSection.seedAssignAriaLabel', { name: player.name })}
                      onClick={() => {
                        if (hasSeed) {
                          toggleSeed(player.id, player.name);
                        } else if (seeds.length < maxSeeds) {
                          toggleSeed(player.id, player.name);
                        }
                      }}
                      disabled={!hasSeed && seeds.length >= maxSeeds}
                    >
                      {label}
                    </button>
                    <span className="text-white flex-1">{player.name}</span>
                    {hasSeed && (
                      <span className="text-yellow-400 text-xs font-bold">{t('admin.tournamentDetail.topSeedSection.seedBadge', { label })}</span>
                    )}
                  </div>
                );
              })}
            </div>
            {seeds.length >= 2 && (
              <div className="bg-cyan-900/20 rounded-lg p-3">
                <p className="text-cyan-300 text-sm font-semibold">
                  {t('admin.tournamentDetail.topSeedSection.seedInfoText', { count: seeds.length, perGroup: Math.ceil(tournamentPlayers.length / seeds.length) })}
                </p>
              </div>
            )}
            <button
              className="btn btn-primary w-full"
              disabled={seeds.length < 2}
              onClick={async () => {
                const groupCount = seeds.length;
                await saveSeeds();

                const now = Date.now();
                const existingStages = toArray(tournament.stages);
                const existingQualifying = existingStages.find(s => s.type === 'qualifying');
                const qualifyingStage = existingQualifying || {
                  id: `stage_qualifying_${now}`,
                  name: t('admin.tournamentDetail.bracketTab.qualifyingStageName'),
                  order: 0,
                  type: 'qualifying' as const,
                  format: 'group_knockout' as const,
                  groupCount,
                  status: 'pending' as const,
                };
                const updatedStage = { ...qualifyingStage, groupCount };
                const stages = existingQualifying
                  ? existingStages.map(s => s.id === existingQualifying.id ? updatedStage : s)
                  : [updatedStage, ...existingStages];
                notifyTournamentWrite(await updateTournament({
                  seeds,
                  stages,
                  qualifyingConfig: {
                    ...(tournament.qualifyingConfig || {}),
                    groupCount,
                    format: 'group_round_robin',
                  },
                }), t);
              }}
              aria-label={t('admin.tournamentDetail.topSeedSection.saveAndCreateGroupsAriaLabel')}
            >
              {seeds.length < 2 ? t('admin.tournamentDetail.topSeedSection.minSeedRequired') : t('admin.tournamentDetail.topSeedSection.saveAndCreateGroups', { count: seeds.length })}
            </button>
            {currentGroupCount > 0 && (
              <p className="text-green-400 text-sm">{t('admin.tournamentDetail.topSeedSection.currentGroupCount', { count: currentGroupCount })}</p>
            )}
          </div>
        );
      })()}

      {/* 수동 모드: 본선 설정 (조가 있을 때) */}
      {tournament.formatType === 'manual' && tournament.qualifyingConfig?.groupCount && tournament.qualifyingConfig.groupCount > 1 && (
        <div className="card space-y-3">
          <h4 className="text-md font-bold text-cyan-400">{t('admin.tournamentDetail.finalsSetup.title')}</h4>
          <p className="text-gray-400 text-sm">{t('admin.tournamentDetail.finalsSetup.description')}</p>
          <div className="flex items-center gap-4">
            <label className="text-gray-300">{t('admin.tournamentDetail.finalsSetup.advancePerGroup')}</label>
            <input
              type="number"
              className="input w-24"
              min={1}
              max={Math.ceil(tournamentPlayers.length / (tournament.qualifyingConfig.groupCount || 2))}
              value={(() => {
                const fc = tournament.finalsConfig as Record<string, unknown> | undefined;
                const apc = fc?.advancePerGroup;
                return typeof apc === 'number' ? apc : 2;
              })()}
              onChange={async (e) => {
                const advancePerGroup = Math.max(1, Number(e.target.value) || 1);
                const groupCount = tournament.qualifyingConfig?.groupCount || 2;
                const totalAdvance = advancePerGroup * groupCount;
                let startRound = 4;
                while (startRound < totalAdvance) startRound *= 2;

                const existingStages = toArray(tournament.stages);
                const existingFinals = existingStages.find(s => s.type === 'finals');
                const now = Date.now();
                const finalsStage = existingFinals || {
                  id: `stage_finals_${now}`,
                  name: t('admin.tournamentDetail.bracketTab.finalsStageName'),
                  order: 1,
                  type: 'finals' as const,
                  format: 'single_elimination' as const,
                  status: 'pending' as const,
                };
                const updatedFinals = { ...finalsStage, advanceCount: totalAdvance };
                const stages = existingFinals
                  ? existingStages.map(s => s.id === existingFinals.id ? updatedFinals : s)
                  : [...existingStages, updatedFinals];

                notifyTournamentWrite(await updateTournament({
                  stages,
                  finalsConfig: {
                    ...(typeof tournament.finalsConfig === 'object' && tournament.finalsConfig ? tournament.finalsConfig : {}),
                    advancePerGroup,
                    advanceCount: totalAdvance,
                    format: 'single_elimination',
                    startingRound: startRound,
                    seedMethod: 'manual',
                  },
                }), t);
              }}
              aria-label={t('admin.tournamentDetail.finalsSetupInline.advancePerGroupAriaLabel')}
            />
            <span className="text-gray-400 text-sm">
              {t('admin.tournamentDetail.finalsSetupInline.totalAdvance', { count: (() => {
                const fc = tournament.finalsConfig as Record<string, unknown> | undefined;
                const apc = fc?.advancePerGroup;
                const adv = typeof apc === 'number' ? apc : 2;
                return adv * (tournament.qualifyingConfig?.groupCount || 2);
              })() })}
            </span>
          </div>
          {toArray(tournament.stages).find(s => s.type === 'finals') && (
            <p className="text-green-400 text-sm">{t('admin.tournamentDetail.finalsSetupInline.finalsReady')}</p>
          )}
        </div>
      )}

      {/* 자동 모드: 탑시드 지정 */}
      {tournament.formatType !== 'manual' && tournament.qualifyingConfig?.groupCount && tournament.qualifyingConfig.groupCount > 1 && tournamentPlayers.length > 0 && (() => {
        const groupCount = tournament.qualifyingConfig!.groupCount;
        const seedLabel = (idx: number) => String.fromCharCode(65 + idx);
        const maxSeeds = groupCount;
        return (
          <div className="card space-y-4">
            <h3 className="text-lg font-bold text-yellow-400">{t('admin.tournamentDetail.topSeedSection.title')}</h3>
            <p className="text-gray-400 text-sm">
              {t('admin.tournamentDetail.topSeedSection.descriptionAuto', { max: maxSeeds })}
            </p>
            <div className="space-y-2">
              {tournamentPlayers.map((player) => {
                const seedIdx = seeds.findIndex(s => s.playerId === player.id);
                const hasSeed = seedIdx >= 0;
                const label = hasSeed ? seedLabel(seedIdx) : '-';
                return (
                  <div key={player.id} className="flex items-center gap-3 bg-gray-800 rounded p-2">
                    <button
                      className={`w-8 h-8 rounded-full text-sm font-bold ${
                        hasSeed ? 'bg-yellow-500 text-black' : 'bg-gray-700 text-gray-400'
                      }`}
                      aria-label={hasSeed ? t('admin.tournamentDetail.topSeedSection.seedRemoveAutoAriaLabel', { name: player.name, label }) : t('admin.tournamentDetail.topSeedSection.seedAssignAriaLabel', { name: player.name })}
                      onClick={() => {
                        if (hasSeed) {
                          toggleSeed(player.id, player.name);
                        } else if (seeds.length < maxSeeds) {
                          toggleSeed(player.id, player.name);
                        }
                      }}
                      disabled={!hasSeed && seeds.length >= maxSeeds}
                    >
                      {label}
                    </button>
                    <span className="text-white flex-1">{player.name}</span>
                    {hasSeed && (
                      <span className="text-yellow-400 text-xs font-bold">{t('admin.tournamentDetail.topSeedSection.seedBadge', { label })}</span>
                    )}
                  </div>
                );
              })}
            </div>
            {seeds.length >= maxSeeds && (
              <p className="text-gray-400 text-xs">{t('admin.tournamentDetail.topSeedSection.seedsFull', { current: seeds.length, max: maxSeeds })}</p>
            )}
            <button className="btn btn-primary w-full" onClick={saveSeeds} aria-label={t('admin.tournamentDetail.topSeedSection.saveSeedsAriaLabel')}>{t('admin.tournamentDetail.topSeedSection.saveSeedsButton')}</button>
          </div>
        );
      })()}

      {/* 새 팀 추가 모달 */}
      {showAddTeamModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4" onClick={() => setShowAddTeamModal(false)} onKeyDown={e => { if (e.key === 'Escape') setShowAddTeamModal(false); }}>
          <div
            className="bg-gray-900 rounded-xl p-6 w-full max-w-md space-y-4 border border-gray-700 max-h-[80vh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="add-team-modal-title"
          >
            <h3 id="add-team-modal-title" className="text-xl font-bold text-yellow-400 text-center">{t('admin.tournamentDetail.addTeamModal.title')}</h3>

            <div>
              <label htmlFor="new-team-name" className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.addTeamModal.teamNameLabel')}</label>
              <input
                id="new-team-name"
                className="input w-full"
                value={newTeamName}
                onChange={e => setNewTeamName(e.target.value)}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={() => { composingRef.current = false; }}
                placeholder={t('admin.tournamentDetail.playersTabInline.defaultTeamName', { idx: teams.length + 1 })}
                autoFocus
              />
            </div>

            <div>
              <label htmlFor="new-team-coach" className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.addTeamModal.coachNameLabel')}</label>
              <input
                id="new-team-coach"
                className="input w-full"
                value={newTeamCoach}
                onChange={e => setNewTeamCoach(e.target.value)}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={() => { composingRef.current = false; }}
                placeholder={t('admin.tournamentDetail.addTeamModal.coachPlaceholder')}
              />
            </div>

            <div>
              <label className="block text-sm text-gray-300 mb-2">{t('admin.tournamentDetail.addTeamModal.playerRegistration')}</label>
              <div className="mb-3">
                <KoreanNameInput
                  placeholder={t('admin.tournamentDetail.addTeamModal.playerNamePlaceholder')}
                  ariaLabel={t('admin.tournamentDetail.addTeamModal.playerNameAriaLabel')}
                  onSubmit={(name, gender) => {
                    setNewTeamMembers(prev => [...prev, { name, gender: gender as '' | 'male' | 'female' }]);
                  }}
                />
              </div>

              {newTeamMembers.length > 0 && (
                <ul className="space-y-1">
                  {newTeamMembers.map((m, i) => (
                    <li key={i} className="flex items-center justify-between bg-gray-800 rounded px-3 py-2">
                      <span className="text-gray-200">
                        {m.name}
                        {m.gender === 'male' && <span className="ml-1 text-xs text-blue-400">{t('common.gender.male')}</span>}
                        {m.gender === 'female' && <span className="ml-1 text-xs text-pink-400">{t('common.gender.female')}</span>}
                      </span>
                      <button
                        className="text-red-400 hover:text-red-300 font-bold text-sm"
                        onClick={() => setNewTeamMembers(prev => prev.filter((_, j) => j !== i))}
                        aria-label={t('admin.tournamentDetail.addTeamModal.removePlayerAriaLabel', { name: m.name })}
                      >
                        x
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {newTeamMembers.length === 0 && (
                <p className="text-gray-400 text-sm">{t('admin.tournamentDetail.addTeamModal.addPlayersPrompt')}</p>
              )}
            </div>

            <div className="flex gap-3 pt-2">
              <button
                className="btn btn-success flex-1"
                onClick={handleAddTeamFromModal}
                aria-label={t('admin.tournamentDetail.addTeamModal.createTeamAriaLabel')}
              >
                {t('admin.tournamentDetail.addTeamModal.createTeamButton', { count: newTeamMembers.length })}
              </button>
              <button
                className="btn btn-secondary flex-1"
                onClick={() => setShowAddTeamModal(false)}
                aria-label={t('common.cancel')}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 전역 선수 가져오기 모달 */}
      {showGlobalModal && (
        <div className="modal-backdrop" onClick={() => setShowGlobalModal(false)} onKeyDown={e => { if (e.key === 'Escape') setShowGlobalModal(false); }}>
          <div className="card max-w-lg w-full max-h-[80vh] overflow-y-auto" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="global-player-modal-title">
            <div className="flex items-center justify-between mb-4">
              <h2 id="global-player-modal-title" className="text-xl font-bold text-center">{t('admin.tournamentDetail.playersTab.importFromGlobal')}</h2>
              <button
                className="text-gray-400 hover:text-white font-bold text-xl"
                onClick={() => setShowGlobalModal(false)}
                aria-label={t('common.close')}
              >
                x
              </button>
            </div>
            {globalPlayers.length === 0 ? (
              <p className="text-gray-400 text-center">{t('admin.tournamentDetail.globalPlayerModal.noGlobalPlayers')}</p>
            ) : (
              <div className="space-y-2 mb-4">
                <label className="flex items-center gap-2 cursor-pointer py-2" style={{ minHeight: '44px' }}>
                  <input
                    type="checkbox"
                    checked={selectedGlobalIds.length === globalPlayers.length && globalPlayers.length > 0}
                    ref={el => { if (el) el.indeterminate = selectedGlobalIds.length > 0 && selectedGlobalIds.length < globalPlayers.length; }}
                    onChange={() => {
                      if (selectedGlobalIds.length === globalPlayers.length) setSelectedGlobalIds([]);
                      else setSelectedGlobalIds(globalPlayers.map(p => p.id));
                    }}
                    aria-label={t('common.selectAll')}
                    style={{ width: '20px', height: '20px' }}
                  />
                  <span className="text-sm text-gray-300">{t('common.selectAll')} ({selectedGlobalIds.length}/{globalPlayers.length})</span>
                </label>
                {globalPlayers.map(p => {
                  const selected = selectedGlobalIds.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      className={`btn text-left w-full ${selected ? 'btn-primary' : 'bg-gray-700 text-white hover:bg-gray-600'}`}
                      onClick={() => toggleGlobalSelect(p.id)}
                      aria-pressed={selected}
                      aria-label={selected ? t('admin.tournamentDetail.globalPlayerModal.selectedAriaLabel', { name: p.name }) : t('admin.tournamentDetail.globalPlayerModal.unselectedAriaLabel', { name: p.name })}
                    >
                      <span className="font-bold">{p.name}</span>
                      {p.club && <span className="ml-2 text-sm opacity-75">({p.club})</span>}
                      {p.class && <span className="ml-2 text-sm opacity-75">[{p.class}]</span>}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="flex gap-2">
              <button
                className="btn btn-accent flex-1"
                onClick={handleImportGlobal}
                disabled={selectedGlobalIds.length === 0}
                aria-label={t('admin.tournamentDetail.globalPlayerModal.importAriaLabel')}
              >
                {t('admin.tournamentDetail.globalPlayerModal.importButton', { count: selectedGlobalIds.length })}
              </button>
              <button
                className="btn bg-gray-700 text-white hover:bg-gray-600 flex-1"
                onClick={() => setShowGlobalModal(false)}
                aria-label={t('common.cancel')}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default PlayersTab;
