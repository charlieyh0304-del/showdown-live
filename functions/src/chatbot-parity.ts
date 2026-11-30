/**
 * 관리자 화면 동작 ↔ 챗봇 도구 동등성 목록 (M0i). 사람이 읽는 표는 docs/05 부록 10.
 *
 * 소유자 요구: "챗봇으로 대회 설정, 대회 규칙 적용 및 수정, 일정 관리, 대진 관리, 결과 입력 및 수정 등 모든 설정이 가능해야 한다."
 * chatbot-parity.test.ts가 확인한다:
 * - 모든 동작에 도구가 하나 이상 있고, 그 도구가 모델에게 보이는 TOOL_DEFINITIONS에 있다.
 * - anchor(화면 코드의 함수·문구)가 그 파일에 실제로 있다(목록이 화면과 어긋나지 않게).
 * - src/admin의 모든 handle* 함수가 어떤 동작의 anchor이거나 UI_ONLY_HANDLERS에 있다(새 화면 동작을 빠뜨리지 않게).
 * - 제외 항목(EXCLUDED_ACTIONS)은 이유가 있다.
 */

export interface AdminAction {
  id: string;
  /** 화면 코드 (src/admin 아래 상대 경로) */
  file: string;
  /** 그 파일에 있어야 하는 함수 이름 또는 코드 조각 */
  anchor: string;
  label: string;
  tools: string[];
}

const TD = "components/tournament-detail/";

export const ADMIN_ACTIONS: AdminAction[] = [
  // 대회 만들기(마법사)·목록
  { id: "tournament.create_wizard", file: "pages/TournamentCreate.tsx", anchor: "handleSubmit", label: "대회 만들기 마법사(기본 정보·참가자·예선·본선·규칙·미리보기)", tools: ["create_individual_tournament", "create_team_league"] },
  { id: "tournament.wizard_custom_pairing", file: "components/tournament-create/WizardStep4Finals.tsx", anchor: "handleCustomPairingChange", label: "마법사 본선 직접 대진", tools: ["create_individual_tournament", "define_stage_flow", "set_bracket_slot"] },
  { id: "tournament.delete", file: "pages/AdminHome.tsx", anchor: "handleDelete", label: "대회 삭제(PIN 확인)", tools: ["delete_tournament"] },
  { id: "tournament.delete_confirm_pin", file: "pages/AdminHome.tsx", anchor: "handleConfirmWithPassword", label: "삭제 전 PIN 확인", tools: ["delete_tournament"] },
  { id: "tournament.simulate", file: "pages/TournamentDetail.tsx", anchor: "handleSimulate", label: "시뮬레이션", tools: ["run_full_simulation"] },
  // 요강으로 대회 만들기 (M-AI1)
  { id: "rulebook.interpret", file: "pages/RulebookImport.tsx", anchor: "handleInterpret", label: "요강 해석(파일·붙여 넣기 → 초안·확인이 필요한 점·자동으로 하지 못하는 조건·모의 실행)", tools: ["interpret_rulebook"] },
  { id: "rulebook.apply", file: "pages/RulebookImport.tsx", anchor: "handleApply", label: "요강 초안으로 대회 만들기 / 기존 초안 대회에 적용(확인 후)", tools: ["apply_rulebook_draft"] },
  { id: "rulebook.entry_create", file: "pages/TournamentCreate.tsx", anchor: "admin.rulebook.entryButton", label: "대회 만들기에서 '요강으로 대회 만들기'", tools: ["interpret_rulebook", "apply_rulebook_draft"] },
  { id: "rulebook.entry_existing", file: "pages/TournamentDetail.tsx", anchor: "admin.rulebook.applyExisting", label: "초안 대회(경기 없음)에 요강 적용", tools: ["apply_rulebook_draft"] },

  // 부(division, M1d)
  { id: "divisions.add", file: `${TD}DivisionManager.tsx`, anchor: "handleAddDivision", label: "부 추가(기존 대회는 기본 부로 지연 변환)", tools: ["add_division"] },
  { id: "divisions.edit", file: `${TD}DivisionManager.tsx`, anchor: "handleSaveDivision", label: "부 이름·종류·자격·성별 보조 순위 수정", tools: ["update_division"] },
  { id: "divisions.move", file: `${TD}DivisionManager.tsx`, anchor: "handleMoveDivision", label: "부 순서 위/아래", tools: ["update_division"] },
  { id: "divisions.remove", file: `${TD}DivisionManager.tsx`, anchor: "handleRemoveDivision", label: "부 삭제(경기가 있으면 거절)", tools: ["remove_division"] },
  { id: "divisions.entries", file: `${TD}DivisionEntries.tsx`, anchor: "handleSaveEntries", label: "부 참가자 넣기·빼기(자격 경고 후 확인)", tools: ["set_division_entries"] },
  { id: "divisions.select", file: "pages/TournamentDetail.tsx", anchor: "admin-division-select", label: "부 고르기(탭마다 그 부만)", tools: ["list_divisions"] },
  { id: "divisions.wizard", file: "components/tournament-create/WizardDivisions.tsx", anchor: "ADD_DIVISION", label: "마법사에서 부 나누기", tools: ["create_individual_tournament", "add_division"] },
  { id: "divisions.rules_layer", file: `${TD}RulesTab.tsx`, anchor: "rules-tab-layer", label: "규칙 층(대회 전체 / 이 부) 고르기", tools: ["update_rules"] },
  { id: "divisions.schedule_range", file: `${TD}ScheduleTab.tsx`, anchor: "schedule-division-range", label: "일정 범위(모든 부 / 이 부만)", tools: ["generate_schedule"] },

  // 선수·팀 탭
  { id: "players.bulk_add", file: `${TD}PlayersTab.tsx`, anchor: "handleBulkAdd", label: "선수 여러 명 추가", tools: ["add_players_bulk"] },
  { id: "players.import_global", file: `${TD}PlayersTab.tsx`, anchor: "handleImportGlobal", label: "전체 선수에서 가져오기", tools: ["import_global_players"] },
  { id: "players.delete", file: `${TD}PlayersTab.tsx`, anchor: "deleteTournamentPlayer(id)", label: "대회 선수 삭제", tools: ["delete_player"] },
  { id: "players.seeds", file: `${TD}PlayersTab.tsx`, anchor: "saveSeeds", label: "탑시드 지정", tools: ["set_top_seeds"] },
  { id: "players.groups_and_finals_setup", file: `${TD}PlayersTab.tsx`, anchor: "qualifyingConfig: {", label: "조 수·본선 진출 설정 저장", tools: ["update_tournament", "define_stage_flow"] },
  { id: "teams.add", file: `${TD}PlayersTab.tsx`, anchor: "handleAddTeamFromModal", label: "팀 추가", tools: ["add_team", "set_team_roster"] },
  { id: "teams.delete", file: `${TD}PlayersTab.tsx`, anchor: "handleDeleteTeam", label: "팀 삭제", tools: ["delete_team"] },
  { id: "teams.random_draw", file: `${TD}PlayersTab.tsx`, anchor: "generateRandomTeams", label: "랜덤 팀 추첨", tools: ["draw_random_teams"] },
  { id: "teams.roster", file: `${TD}TeamRosterEditor.tsx`, anchor: "const save", label: "팀 명단·관계자", tools: ["set_team_roster", "update_team"] },
  { id: "players.birth_year", file: `${TD}PlayerBirthYears.tsx`, anchor: "setBirthYear(p.id, year)", label: "출생 연도(비공개)", tools: ["set_player_birth_year"] },
  { id: "lineup.submit", file: `${TD}LineupSubmitDialog.tsx`, anchor: "const save", label: "출전 명단 제출", tools: ["submit_lineup"] },
  { id: "lineup.remove", file: `${TD}LineupSubmitDialog.tsx`, anchor: "const remove", label: "출전 명단 삭제", tools: ["submit_lineup"] },

  // 대진 탭
  { id: "bracket.generate", file: `${TD}BracketTab.tsx`, anchor: "const generateBracket", label: "리그 대진 생성", tools: ["generate_round_robin"] },
  { id: "bracket.auto_groups", file: `${TD}BracketTab.tsx`, anchor: "handleAutoGroupAssignment", label: "조 자동 편성", tools: ["draw_groups"] },
  { id: "bracket.move_player", file: `${TD}BracketTab.tsx`, anchor: "handleMovePlayer", label: "조 사이 선수 이동", tools: ["move_group_member"] },
  { id: "bracket.assign_group", file: `${TD}GroupAssignmentSection.tsx`, anchor: "assignGroupAriaLabel", label: "조 배정", tools: ["move_group_member"] },
  { id: "bracket.add_match", file: `${TD}BracketTab.tsx`, anchor: "handleAddMatch", label: "경기 추가", tools: ["add_match"] },
  { id: "bracket.edit_match", file: `${TD}BracketTab.tsx`, anchor: "handleEditMatch", label: "경기 선수 바꾸기", tools: ["update_match"] },
  { id: "bracket.delete_match", file: `${TD}BracketTab.tsx`, anchor: "handleDeleteMatch", label: "경기 삭제", tools: ["delete_match"] },
  { id: "bracket.swap_round", file: `${TD}BracketTab.tsx`, anchor: "handleSwapRound", label: "경기 순서 위/아래", tools: ["update_match"] },
  { id: "bracket.assign_official", file: `${TD}BracketTab.tsx`, anchor: "handleAssign", label: "심판·부심·코트 배정", tools: ["update_match", "reschedule_match"] },
  { id: "bracket.bulk_referees", file: `${TD}BracketTab.tsx`, anchor: "handleBulkAssignReferees", label: "심판 자동 배정", tools: ["bulk_assign_referees"] },
  { id: "finals.create_skeleton", file: `${TD}FinalsSection.tsx`, anchor: "setMatchesBulk(newMatches", label: "본선 대진 골격 만들기", tools: ["generate_finals"] },
  { id: "finals.seeded_arrangement", file: `${TD}FinalsSection.tsx`, anchor: "applySeededArrangement", label: "예선 순위로 시드 배치", tools: ["generate_finals", "set_bracket_slot"] },
  { id: "finals.slot_change", file: `${TD}FinalsSection.tsx`, anchor: "handleSlotChange", label: "본선 자리 바꾸기(BYE 포함)", tools: ["set_bracket_slot"] },

  // 단계 흐름 탭 (M1a/M1b)
  { id: "flow.edit", file: `${TD}flow/StageFlowEditor.tsx`, anchor: "const save", label: "단계 흐름 저장", tools: ["define_stage_flow", "get_stage_flow"] },
  { id: "flow.template", file: `${TD}flow/StageFlowEditor.tsx`, anchor: "onTemplate", label: "흐름 템플릿", tools: ["define_stage_flow"] },
  { id: "flow.reset", file: `${TD}flow/StageFlowEditor.tsx`, anchor: "const reset", label: "흐름 되돌리기", tools: ["define_stage_flow"] },
  { id: "flow.quick_build", file: `${TD}flow/QuickBuildPanel.tsx`, anchor: "const move", label: "빠른 구성", tools: ["define_stage_flow"] },
  { id: "flow.group_draw", file: `${TD}flow/GroupDrawPanel.tsx`, anchor: "const apply", label: "조 편성 추첨(제약·고정 자리·순위표)", tools: ["draw_groups"] },
  { id: "flow.generate_next", file: `${TD}flow/StageFlowRunner.tsx`, anchor: "const generate", label: "다음 단계 경기 만들기", tools: ["generate_next_stage"] },
  { id: "flow.reset_marker", file: `${TD}flow/StageFlowRunner.tsx`, anchor: "const resetMarker", label: "생성 표시 지우기", tools: ["generate_next_stage"] },
  { id: "flow.slot_override", file: `${TD}flow/StageFlowRunner.tsx`, anchor: "slot_override", label: "흐름 자리 직접 지정/되돌리기", tools: ["override_flow_slot"] },
  { id: "flow.stage_pots", file: `${TD}flow/StageExtras.tsx`, anchor: "const pots", label: "단계 추첨 포트·이월·순위 지정 등 세부", tools: ["define_stage_flow", "set_stage_seeds"] },
  { id: "flow.final_place_move", file: `${TD}flow/FinalPlacesPanel.tsx`, anchor: "const move", label: "최종 순위 이동", tools: ["set_final_place"] },
  { id: "flow.final_place_reset", file: `${TD}flow/FinalPlacesPanel.tsx`, anchor: "const reset", label: "순위 이동 되돌리기", tools: ["set_final_place"] },
  { id: "flow.dnp", file: `${TD}flow/FinalPlacesPanel.tsx`, anchor: "const setDnp", label: "불참(DNP) 표시/해제", tools: ["set_final_place"] },

  // 일정 탭
  { id: "schedule.generate", file: `${TD}ScheduleTab.tsx`, anchor: "const generateSchedule", label: "일정 자동 배정(일정 엔진: 날짜·휴식·테이블·칸 길이, 고정 유지, 미배정만, 배정 이유)", tools: ["generate_schedule"] },
  { id: "schedule.manual_edit", file: `${TD}ScheduleTab.tsx`, anchor: "handleSaveManualEdit", label: "경기 하나 날짜·시간·코트 바꾸기(같은 시각 겹침 차단)", tools: ["reschedule_match"] },
  { id: "schedule.shift", file: `${TD}ScheduleTab.tsx`, anchor: "shiftConfirm", label: "일괄 시간 이동", tools: ["shift_schedule"] },
  { id: "schedule.court_move", file: `${TD}ScheduleTab.tsx`, anchor: "courtMoveConfirm", label: "코트 경기 일괄 이동", tools: ["move_matches_to_court"] },
  { id: "schedule.reset", file: `${TD}ScheduleTab.tsx`, anchor: "handleResetSchedule", label: "일정 초기화", tools: ["reset_schedule"] },
  // 일정 엔진 (M1e): 일정 설정·표 편집·지연
  { id: "schedule.config_save", file: `${TD}ScheduleTab.tsx`, anchor: "handleSaveConfig", label: "일정 설정 저장(날짜·시작·마감·휴식·테이블·기본 칸 길이·결승 테이블·동시 진행)", tools: ["set_schedule_config"] },
  { id: "schedule.bulk_shift", file: `${TD}ScheduleTab.tsx`, anchor: "handleBulkShift", label: "일괄 이동(날짜·테이블·시각 이후, 시작한 경기 제외)", tools: ["shift_schedule"] },
  { id: "schedule.court_move_atomic", file: `${TD}ScheduleTab.tsx`, anchor: "handleCourtMove", label: "테이블 경기 일괄 이동", tools: ["move_matches_to_court"] },
  { id: "schedule.undo", file: `${TD}ScheduleTab.tsx`, anchor: "handleUndo", label: "마지막 일정 변경 되돌리기(이전 자리로 다시 옮기기)", tools: ["reschedule_match", "swap_matches", "pin_match"] },
  { id: "schedule.grid_move", file: `${TD}schedule/ScheduleGridEditor.tsx`, anchor: "handleMoveMatch", label: "일정 표에서 경기 옮기기(날짜·테이블·시각, 옮긴 뒤 고정)", tools: ["reschedule_match", "pin_match"] },
  { id: "schedule.grid_unassign", file: `${TD}schedule/ScheduleGridEditor.tsx`, anchor: "handleUnassignMatch", label: "경기 일정 비우기", tools: ["reschedule_match"] },
  { id: "schedule.grid_swap", file: `${TD}schedule/ScheduleGridEditor.tsx`, anchor: "handleSwapMatch", label: "두 경기 자리 맞바꾸기", tools: ["swap_matches"] },
  { id: "schedule.grid_pin", file: `${TD}schedule/ScheduleGridEditor.tsx`, anchor: "handleTogglePin", label: "경기 고정/해제", tools: ["pin_match"] },
  { id: "schedule.delay_recompute", file: `${TD}schedule/ScheduleGridEditor.tsx`, anchor: "handleRecompute", label: "지연 보기·남은 경기 다시 계산", tools: ["recompute_schedule", "explain_schedule"] },
  { id: "schedule.grid_undo", file: `${TD}schedule/ScheduleGridEditor.tsx`, anchor: "handleUndoChange", label: "일정 표 되돌리기 버튼", tools: ["reschedule_match", "swap_matches"] },
  { id: "schedule.conflicts", file: `${TD}schedule/ScheduleGridEditor.tsx`, anchor: "summaryTitle", label: "충돌·경고 요약·배정 이유 보기", tools: ["explain_schedule"] },

  // 진행 현황 탭
  { id: "status.start_pause_resume_complete", file: `${TD}StatusTab.tsx`, anchor: "handleStatusChange", label: "대회 시작·일시정지·재개·완료", tools: ["update_tournament"] },
  { id: "status.create_finals", file: `${TD}StatusTab.tsx`, anchor: "handleAdvanceToFinals", label: "본선 대진표 생성", tools: ["generate_finals"] },
  { id: "status.correct_score", file: `${TD}StatusTab.tsx`, anchor: "handleSaveCorrection", label: "결과 입력·점수 정정", tools: ["record_match_result"] },
  { id: "status.correct_score_cell", file: `${TD}StatusTab.tsx`, anchor: "handleCorrectionSetScore", label: "정정 창 세트 점수 입력", tools: ["record_match_result"] },
  { id: "status.walkover", file: `${TD}StatusTab.tsx`, anchor: "handleSaveWalkover", label: "부전승·경기 포기·실격", tools: ["record_match_outcome"] },
  { id: "status.double_forfeit", file: "../shared/rules/adminOps.ts", anchor: "double_forfeit", label: "쌍방 불참", tools: ["record_match_outcome"] },
  { id: "status.match_status", file: `${TD}MatchListSection.tsx`, anchor: "status", label: "경기 상태·목록", tools: ["update_match", "list_matches"] },
  { id: "tie.decide", file: `${TD}TieDecisionPanel.tsx`, anchor: "const save", label: "동률 순서 결정", tools: ["decide_tie"] },
  { id: "tie.age_sort", file: `${TD}TieDecisionPanel.tsx`, anchor: "sortByAge", label: "나이로 순서 제안", tools: ["set_player_birth_year", "decide_tie"] },
  { id: "conflicts.apply", file: `${TD}AdvancementConflictsPanel.tsx`, anchor: "const apply", label: "진출 충돌 반영", tools: ["resolve_advancement_conflict", "list_advancement_conflicts"] },
  { id: "conflicts.dismiss", file: `${TD}AdvancementConflictsPanel.tsx`, anchor: "const dismiss", label: "진출 충돌 유지", tools: ["resolve_advancement_conflict"] },
  { id: "audit.view", file: `${TD}AuditLogPanel.tsx`, anchor: "auditLog", label: "변경 기록 보기", tools: ["list_audit_log"] },

  // 순위·규칙 탭
  { id: "ranking.view_export", file: `${TD}RankingTab.tsx`, anchor: "handleExportCSV", label: "순위 보기·CSV", tools: ["get_tournament_rankings"] },
  { id: "ranking.copy", file: `${TD}RankingTab.tsx`, anchor: "handleCopyResults", label: "결과 복사", tools: ["get_tournament_rankings"] },
  { id: "rules.save", file: `${TD}RulesTab.tsx`, anchor: "handleSave", label: "경기 규칙(대회·단계·라운드·경기별) 저장", tools: ["update_rules", "update_tournament"] },

  // 전체 관리 화면
  { id: "players.global_save", file: "pages/PlayerManagement.tsx", anchor: "handleSave", label: "전체 선수 추가·수정", tools: ["add_players_bulk", "update_player"] },
  { id: "players.global_delete", file: "pages/PlayerManagement.tsx", anchor: "handleDelete", label: "전체 선수 삭제", tools: ["delete_player"] },
  { id: "courts.save", file: "pages/CourtManagement.tsx", anchor: "handleSave", label: "코트 추가·수정", tools: ["add_court", "update_court"] },
  { id: "courts.delete", file: "pages/CourtManagement.tsx", anchor: "handleDelete", label: "코트 삭제", tools: ["delete_court"] },
  { id: "referees.save", file: "pages/RefereeManagement.tsx", anchor: "handleSave", label: "심판 추가·수정(PIN 포함)", tools: ["add_referee", "update_referee"] },
  { id: "referees.delete", file: "pages/RefereeManagement.tsx", anchor: "handleDelete", label: "심판 삭제", tools: ["delete_referee"] },
  { id: "settings.sample_names", file: "pages/AdminSettings.tsx", anchor: "handleSaveSampleNames", label: "시뮬레이션 예시 이름", tools: ["set_sample_names"] },
];

/** 일부러 챗봇에 두지 않은 화면 동작: 관리자 계정·PIN은 대화(로그·모델 입력)에 비밀이 남고 프롬프트 주입으로 권한이 바뀔 수 있다 */
export const EXCLUDED_ACTIONS: Array<{ id: string; file: string; anchor: string; label: string; reason: string }> = [
  { id: "settings.change_pin", file: "pages/AdminSettings.tsx", anchor: "handleChangePin", label: "관리자 PIN 변경", reason: "비밀번호가 대화 기록·서버 로그·모델 입력에 남는다. 화면에서만 바꾼다." },
  { id: "settings.add_admin", file: "pages/AdminSettings.tsx", anchor: "handleAddAdmin", label: "관리자 추가", reason: "권한 부여: 프롬프트 주입으로 관리자가 생기면 안 된다. 화면에서만 한다." },
  { id: "settings.delete_admin", file: "pages/AdminSettings.tsx", anchor: "handleDeleteAdmin", label: "관리자 삭제", reason: "권한 회수·계정 잠금 위험. 화면에서만 한다." },
];

/** 쓰기가 없는 화면 전용 함수(키보드·입력 보조·로그인 폼) */
export const UI_ONLY_HANDLERS: Array<{ file: string; name: string }> = [
  { file: "components/AdminLayout.tsx", name: "handleKeyDown" },
  { file: "components/AdminLayout.tsx", name: "handleSubmit" },
  // 공개 테스트 시작(T1): 로그인 전 단계라 챗봇이 아직 없다 (서버 startTesterSession)
  { file: "components/AdminLayout.tsx", name: "handleStart" },
  { file: "components/tournament-create/NumberStepper.tsx", name: "handleCommit" },
  { file: "components/tournament-create/NumberStepper.tsx", name: "handleKeyDown" },
  { file: "pages/AdminHome.tsx", name: "handleKeyDown" },
  { file: "pages/CourtManagement.tsx", name: "handleKeyDown" },
  { file: "pages/PlayerManagement.tsx", name: "handleKeyDown" },
  { file: "pages/RefereeManagement.tsx", name: "handleKeyDown" },
];
