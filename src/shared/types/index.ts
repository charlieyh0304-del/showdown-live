import type { CompetitionRulesInput } from '../rules/competitionRules';
import type { MatchClock } from '../rules/timeLimit';
import type { RosterEntry, StaffEntry, TeamLineup } from '../rules/teamComposition';
import type { FlowOverride, StageFlow } from '../rules/progression';

export type { CompetitionRulesInput } from '../rules/competitionRules';
export type { RosterEntry, StaffEntry, StaffRole, TeamLineup, VisualClass } from '../rules/teamComposition';
export type { FlowGroup, FlowOverride, SourceRef, StageFlow } from '../rules/progression';
export type { DivisionEligibility, DivisionGender, DivisionInfo, DivisionKind, DivisionNode } from '../rules/divisions';
import type { DivisionNode } from '../rules/divisions';
import type { StoredScheduleConfig } from '../rules/scheduleEngine';

// ===== 대회 유형 =====
export type TournamentType = 'individual' | 'team' | 'randomTeamLeague';
export type TournamentFormat = 'full_league' | 'tournament' | 'group_league';
export type TournamentStatus = 'draft' | 'registration' | 'in_progress' | 'paused' | 'completed';
export type MatchStatus = 'pending' | 'in_progress' | 'completed';
export type MatchType = 'individual' | 'team';

// ===== 확장 대회 포맷 =====
export type BracketFormatType =
  | 'round_robin'
  | 'single_elimination'
  | 'double_elimination'
  | 'swiss'
  | 'group_knockout'
  | 'manual';

// ===== 커스텀 스코어링 규칙 =====
export interface ScoringRules {
  winScore: number;
  setsToWin: number;
  maxSets: number;
  minLead: number;
  /** 레거시: false면 2점 차 없음(minLead 1)으로 읽는다. 새로 저장하지 않는다(minLead를 쓴다). */
  deuceEnabled?: boolean;
  deuceCap?: number;
  maxScore?: number;
  /** 서브 수 (없으면 개인 2, 단체 3). shared/rules/serve.ts */
  servesPerTurn?: number;
  /** 결정 세트 사이드 체인지 점수 (없으면 ceil(winScore/2)) */
  sideChangeAt?: number;
  /** 단체전 코트 위 선수 수 (없으면 3) */
  playersOnCourt?: number;
  /** 단체전 서브 순서 토큰 (예: A1,B1,A2,B2,A3,B3) */
  serveRotation?: string[];
  /**
   * 시간 제한 (초). 설정 시 경기/세트 시작 후 이 시간이 지나면 골든골 모드 진입.
   * 골든골 모드: 어느 한 선수가 다음 골을 넣으면 즉시 승자.
   * (파울/규칙 위반은 점수에 반영되지 않음)
   */
  timeLimitSeconds?: number;
}

// ===== 경기 규칙 =====
export interface MatchRules {
  timeoutsPerPlayer: number;
  timeoutDurationSeconds: number;
  maxFaultsPerSet?: number;
  faultPenaltyType?: 'warning' | 'point';
}

// ===== 팀 규칙 =====
export interface TeamRules {
  teamSize: number;
  rotationEnabled: boolean;
  rotationInterval?: number;
  maxReserves?: number;
  genderRatio?: { male: number; female: number };
}

// ===== 브라켓 라운드 =====
export type BracketRound = '128강' | '64강' | '32강' | '16강' | '8강' | '4강' | '결승';
export type BracketSeedingMethod = 'group_cross' | 'seed_order' | 'custom' | 'manual';

// ===== 라운드별 스코어링 오버라이드 =====
export interface RoundScoringOverride {
  fromRound: number;           // 4=4강, 2=결승 (숫자 기반, Firebase 안전)
  scoringRules: ScoringRules;
}

// ===== 커스텀 대진 배정 =====
export interface BracketPairing {
  position: number;            // 대진표 위치 (1~N)
  slot1: string;               // 'A1' (A조 1위)
  slot2: string;               // 'B2' (B조 2위)
}

// ===== 스테이지 유형 =====
export type StageType = 'qualifying' | 'finals' | 'ranking_match';

// ===== 대회 스테이지 =====
export interface TournamentStage {
  id: string;
  name: string;
  order: number;
  type?: StageType;
  format: BracketFormatType;
  scoringRules?: ScoringRules;
  matchRules?: MatchRules;
  groupCount?: number;
  advanceCount?: number;
  groups?: StageGroup[];
  groupConfig?: GroupConfig;
  bracketConfig?: BracketConfig;
  advanceConfig?: StageAdvanceConfig;
  rankingMatchConfig?: RankingMatchConfig;
  seeds?: SeedEntry[];
  advancedParticipantIds?: string[];
  /** 이 스테이지만의 규칙 덮어쓰기 (shared/rules/competitionRules.ts) */
  rules?: CompetitionRulesInput;
  /** 다단계 흐름: 참가자 출처 매핑·생성 방식·정하는 순위 범위 (shared/rules/progression.ts, M1a) */
  flow?: StageFlow;
  status: 'pending' | 'in_progress' | 'completed';
}

// ===== 예선 스테이지 설정 =====
export interface QualifyingStageConfig {
  format: 'round_robin' | 'group_round_robin';
  groupCount: number;
  scoringRules?: ScoringRules;
  matchRules?: MatchRules;
}

// ===== 본선 스테이지 설정 =====
export interface FinalsStageConfig {
  format: 'single_elimination' | 'double_elimination';
  advanceCount: number;
  startingRound: number;
  seedMethod: 'ranking' | 'manual' | 'custom';
  advancePerGroup?: number;          // 조당 진출자 수 (백엔드 setup-full에서 사용)
  wildcardCount?: number;            // 와일드카드 슬롯 수
  avoidSameGroup?: boolean;          // 1라운드에서 같은 조 대결 회피
  bracketArrangement?: 'cross_group' | 'custom' | string; // 시드 배치 방식
  scoringRules?: ScoringRules;
  matchRules?: MatchRules;
  roundScoringOverride?: RoundScoringOverride;
  customBracketPairings?: BracketPairing[];
}

// ===== 순위결정전 설정 =====
export interface RankingMatchConfig {
  enabled: boolean;
  thirdPlace: boolean;                    // 3/4위 결정전
  fifthToEighth: boolean;                 // 5~8위 결정전
  fifthToEighthFormat: 'simple' | 'full' | 'round_robin';
  // simple: 2경기 (5vs8, 6vs7만)
  // full: 4경기 (교차전 → 순위전)
  // round_robin: 4명 풀리그 6경기
  classificationGroups: boolean;          // 하위 순위 그룹 결정전 (IBSA 방식)
  classificationGroupSize: number;        // 그룹 크기 (기본 4)
  rankingUpTo?: number;                   // N위까지만 순위 산출 (0이면 제한 없음)
  scoringRules?: ScoringRules;
}

// ===== 조 =====
export interface StageGroup {
  id: string;
  stageId: string;
  name: string;
  playerIds: string[];
  teamIds: string[];
  seedOrder?: string[];
}

// ===== 시드 항목 =====
export interface SeedEntry {
  /** 시드 번호 (1부터) */
  position: number;
  /** 시드 직접 배치: 1라운드 자리 번호(0부터). 없으면 표준 시드 위치 */
  slot?: number;
  playerId?: string;
  teamId?: string;
  name: string;
}

// ===== 조 편성 설정 =====
export interface GroupConfig {
  groupCount: number;
  playersPerGroup?: number;
  advanceCount: number;
  seedingEnabled: boolean;
}

// ===== 브라켓 설정 =====
export interface BracketConfig {
  format: 'single_elimination' | 'double_elimination';
  startingRound?: BracketRound;
  seedingMethod: BracketSeedingMethod;
  hasThirdPlaceMatch?: boolean;
  hasFifthPlaceMatch?: boolean;
  customBracketPairings?: BracketPairing[];
}

// ===== 스테이지 진출 설정 =====
export interface StageAdvanceConfig {
  advanceCount: number;
  advanceMethod: 'ranking' | 'manual';
  advancePerGroup?: number;
}

// ===== 대회 템플릿 =====
export interface TournamentTemplate {
  id: string;
  name: string;
  description?: string;
  type: TournamentType;
  scoringRules: ScoringRules;
  matchRules: MatchRules;
  teamRules?: TeamRules;
  formatType: BracketFormatType;
  stages?: Omit<TournamentStage, 'id' | 'status'>[];
  createdAt: number;
  updatedAt: number;
}

// ===== 대회 =====
export interface Tournament {
  id: string;
  /** 공개 테스트(T1): 만든 사람 uid와 테스터가 만든 것 표시 (rules/testMode.ts) */
  ownerUid?: string;
  isTest?: boolean;
  name: string;
  date: string;
  endDate?: string;
  scheduleDates?: string[];
  /** 일정 설정 (M1e, shared/rules/scheduleEngine StoredScheduleConfig): 날짜·시작·마감·휴식·테이블·기본 칸 길이 */
  scheduleConfig?: StoredScheduleConfig;
  groupId?: string;
  groupName?: string;
  type: TournamentType;
  format: TournamentFormat;
  status: TournamentStatus;
  gameConfig: GameConfig;
  teamMatchSettings?: TeamMatchSettings;
  // 확장 필드 (커스텀 대회 설정)
  formatType?: BracketFormatType;
  scoringRules?: ScoringRules;
  matchRules?: MatchRules;
  teamRules?: TeamRules;
  stages?: TournamentStage[];
  currentStageId?: string;
  templateId?: string;
  qualifyingConfig?: QualifyingStageConfig;
  finalsConfig?: FinalsStageConfig;
  rankingMatchConfig?: RankingMatchConfig;
  seeds?: SeedEntry[];
  /** 대회 규칙 단일 설정원 (shared/rules/competitionRules.ts resolveCompetitionRules로 읽는다) */
  rules?: CompetitionRulesInput;
  /** 레거시 동률 규칙 (위저드/챗봇). rules.tiebreak가 있으면 그것이 우선한다. */
  tiebreakerRules?: TiebreakerRule[];
  /** 랜덤 팀 추첨 기록: 같은 seed와 같은 선수 목록이면 같은 결과가 나온다 */
  randomTeamDraw?: RandomTeamDraw;
  /** false면 서버 진출 트리거를 쓰지 않는다 */
  autoAdvance?: boolean;
  /** 흐름 자리 관리자 수정: [stageId][slotKey] (다시 풀어도 유지, shared/rules/progression.ts) */
  flowOverrides?: Record<string, Record<string, FlowOverride>>;
  /** 흐름 목적지(조/토너먼트) 경기 생성 표시: [stageId][destKey] = 시각 (중복 생성 방지) */
  flowGenerated?: Record<string, Record<string, number>>;
  /** 시드 추첨 seed (흐름 단계의 추첨 재현용) */
  drawSeed?: string;
  /** 관리자 순위 이동·불참 (shared/rules/finalRanking.ts) */
  placeOverrides?: Record<string, { place: number; at: number; note?: string }>;
  dnp?: Record<string, boolean>;
  /**
   * 부(division, M1d): 남자부·여자부·혼성 단체 … (shared/rules/divisions.ts). 없으면 기존 대회 = 기본 부 하나.
   * 부가 있으면 stages·seeds 등 부 범위 필드는 부 노드에 있다(divisionView로 읽는다).
   */
  divisions?: Record<string, DivisionNode>;
  /** 부 보기(divisionView)가 붙인다. DB에는 저장하지 않는다. */
  activeDivisionId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface RandomTeamDraw {
  seed: string;
  drawnAt: number;
  teamSize: number;
  /** 추첨에 쓴 선수 ID 순서 (재현용) */
  playerIds: string[];
  teams: { id: string; memberIds: string[] }[];
  /** 팀에 들어가지 못한 선수 (인원이 팀 크기로 나누어떨어지지 않을 때) */
  unassignedIds?: string[];
}

// ===== 게임 설정 =====
export interface GameConfig {
  winScore: number;
  setsToWin: number;
}

export interface TeamMatchSettings {
  setsToWin: number;
  winScore: number;
  minLead: number;
}

// ===== 선수 =====
export interface Player {
  id: string;
  name: string;
  club?: string;
  class?: string; // B1, B2, B3
  gender?: 'male' | 'female' | '';
  createdAt: number;
}

// ===== 심판 =====
export interface Referee {
  id: string;
  /** 공개 테스트(T1): 만든 사람 uid와 테스터가 만든 것 표시 (rules/testMode.ts) */
  ownerUid?: string;
  isTest?: boolean;
  name: string;
  role: 'main' | 'assistant';
  pin?: string; // SHA-256 해시
  assignedMatchIds?: string[];
  createdAt: number;
}

// ===== 경기장 =====
export interface Court {
  id: string;
  /** 공개 테스트(T1): 만든 사람 uid와 테스터가 만든 것 표시 (rules/testMode.ts) */
  ownerUid?: string;
  isTest?: boolean;
  name: string;
  location?: string;
  assignedReferees: string[];
  createdAt: number;
}

// ===== 세트 점수 =====
export interface SetScore {
  player1Score: number;
  player2Score: number;
  player1Faults: number;
  player2Faults: number;
  player1Violations: number;
  player2Violations: number;
  winnerId?: string | null;
  /** 시간 제한으로 끝난 세트 (shared/rules/timeLimit.ts): 시간 만료 시 앞선 쪽 / 골든골 */
  decidedBy?: 'time_limit' | 'golden_goal';
  /** 시간 제한 세트의 승자 쪽 (골만 인정 골든골은 점수로 정해지지 않을 수 있다) */
  decidedWinner?: 1 | 2;
  /** 경기 전체 시간 제한(per_match)이 이 세트에서 끝났다 → 경기 종료 */
  matchTimeUp?: boolean;
}

// ===== IBSA 득점 액션 타입 =====
export type ScoreActionType =
  | 'goal'              // 골 (+2점, 득점한 선수에게)
  | 'foul'              // 파울 일반 (+1점, 상대에게) - 미분류
  | 'irregular_serve'   // 부정 서브 (+1점, 상대에게)
  | 'centerboard'       // 센터보드 (+1점, 상대에게)
  | 'body_touch'        // 바디터치 (+1점, 상대에게)
  | 'illegal_defense'   // 일리걸 디펜스 (+1점, 상대에게)
  | 'out'               // 아웃 (+1점, 상대에게)
  | 'ball_holding'      // 볼홀딩/2초룰 (+1점, 상대에게)
  | 'mask_touch'        // 마스크/고글 터치 (+2점, 상대에게)
  | 'penalty'           // 기타 벌점 (+2점, 상대에게) - 하위호환용
  | 'penalty_table_pushing'  // 테이블 푸싱 (+2점, 상대에게)
  | 'penalty_electronic'     // 전자기기 소리 (+2점, 상대에게)
  | 'penalty_talking'        // 경기 중 말하기 (경고 후 +1점, 상대에게)
  | 'manual'            // 수동 득점/감점
  | 'timeout'           // 타임아웃 - 하위호환용
  | 'timeout_player'    // 선수 타임아웃 (1분)
  | 'timeout_medical'   // 메디컬 타임아웃 (5분)
  | 'timeout_referee'   // 레프리 타임아웃 (제한 없음)
  | 'pause'             // 일시정지
  | 'resume'            // 재개
  | 'substitution'      // 선수 교체
  | 'correction'        // 점수 수정 (관리자)
  | 'walkover'          // 부전승
  | 'retired'           // 경기 포기(기권): 얻은 점수 유지
  | 'dead_ball'         // 데드볼 (재서브)
  | 'serve_miss'        // 서브 미스 (점수 없이 서브 넘김)
  | 'coin_toss'         // 동전던지기
  | 'warmup_start'      // 워밍업 시작
  | 'match_start'       // 경기 시작
  | 'player_rotation'   // 선수 교체/로테이션
  | 'side_change'       // 사이드 체인지
  | 'time_expired'      // 시간 제한 만료 (M0f)
  | 'serve'             // 서브 진행 (메타)
  | 'lineup';           // 팀 라인업 공개

export interface ScoreAction {
  type: ScoreActionType;
  points: number;         // 부여되는 점수
  toOpponent: boolean;    // true면 상대에게 점수 부여 (파울/아웃)
  label: string;          // UI 표시 라벨
}

export const IBSA_SCORE_ACTIONS: ScoreAction[] = [
  { type: 'goal', points: 2, toOpponent: false, label: '골 +2' },
  { type: 'irregular_serve', points: 1, toOpponent: true, label: '부정서브' },
  { type: 'centerboard', points: 1, toOpponent: true, label: '센터보드' },
  { type: 'body_touch', points: 1, toOpponent: true, label: '바디터치' },
  { type: 'illegal_defense', points: 1, toOpponent: true, label: '일리걸디펜스' },
  { type: 'out', points: 1, toOpponent: true, label: '아웃' },
  { type: 'ball_holding', points: 1, toOpponent: true, label: '볼홀딩(2초)' },
  { type: 'mask_touch', points: 2, toOpponent: true, label: '마스크터치 +2' },
  { type: 'penalty_table_pushing', points: 2, toOpponent: true, label: '테이블 푸싱' },
  { type: 'penalty_electronic', points: 2, toOpponent: true, label: '전자기기 소리' },
  { type: 'penalty_talking', points: 1, toOpponent: true, label: '경기 중 말하기' },
];

// ===== 득점 히스토리 항목 =====
export interface ScoreHistoryEntry {
  time: string;
  scoringPlayer: string;     // 점수를 받는 선수/팀 이름
  actionPlayer: string;      // 액션한 선수 이름 (파울한 선수 등)
  actionType: ScoreActionType;
  actionLabel: string;
  points: number;
  set: number;
  server: string;            // 서브권 가진 선수 이름
  serveNumber: number;       // 몇 번째 서브
  scoreBefore: { player1: number; player2: number };
  scoreAfter: { player1: number; player2: number };
  serverSide?: 'player1' | 'player2';  // 서브권 가진 쪽 (player1/player2)
  penaltyWarning?: boolean;  // 이 엔트리가 경고인지 (true=경고, false/undefined=실점)
}

// ===== 경기 (개인전/팀전 통합) =====
export interface Match {
  id: string;
  tournamentId: string;
  type: MatchType;
  status: MatchStatus;
  round: number;
  courtId?: string;
  refereeId?: string;
  assistantRefereeId?: string;
  scheduledTime?: string;
  scheduledDate?: string;
  actualStartTime?: string;
  // 비정규화 필드 (관람 모드 경량 구독용)
  courtName?: string;
  refereeName?: string;
  assistantRefereeName?: string;
  // 개인전 필드
  player1Id?: string;
  player2Id?: string;
  player1Name?: string;
  player2Name?: string;
  player1Coach?: string;
  player2Coach?: string;
  winnerId?: string | null;
  sets?: SetScore[];
  currentSet?: number;
  player1Timeouts?: number;
  player2Timeouts?: number;
  activeTimeout?: { playerId: string; startTime: number; type?: 'player' | 'medical' | 'referee' } | null;
  // 서브 추적 (IBSA 규칙)
  currentServe?: 'player1' | 'player2';  // 현재 서브권
  serveCount?: number;                     // 현재 서브 카운트 (0부터)
  serveSelected?: boolean;                 // 서브 선택 완료 여부
  // 사이드 체인지
  sideChangeUsed?: boolean;                // 현재 세트 사이드체인지 사용 여부
  // 득점 히스토리
  scoreHistory?: ScoreHistoryEntry[];
  // 일시정지
  isPaused?: boolean;
  pauseReason?: string;
  pauseStartTime?: number;
  // 일시정지 이력
  pauseHistory?: { time: string; reason: string; set: number; duration?: number }[];
  // 워밍업
  warmupUsed?: boolean;
  warmupStartTime?: number | null;  // 워밍업 시작 시각 (null = Firebase에서 삭제)
  // 시간 제한 + 골든골
  matchStartedAt?: number;          // 경기 실제 시작 시각 (timeLimit 카운트다운 기준)
  goldenGoalActive?: boolean;       // 시간 만료 후 골든골 모드 활성화 여부
  /** 경기 시계 (시간 제한 경기, shared/rules/timeLimit.ts MatchClock). 새로고침·다른 기기에서도 이어진다. */
  clock?: MatchClock | null;
  /** 경기를 끝낸 방식: 시간 만료 / 골든골 (표시·기록용) */
  decidedBy?: 'time_limit' | 'golden_goal' | null;
  // 사이드체인지 타이머 동기화
  sideChangeStartTime?: number | null;    // 사이드체인지 시작 시각 (null = Firebase에서 삭제)
  // 선수 교체 사용 여부 (레거시: 교체 기록이 없으면 true = 1회 사용)
  team1SubUsed?: boolean;
  team2SubUsed?: boolean;
  /** 교체 기록 (M0h): 횟수 제한·빠진 선수 재투입 금지에 쓴다 */
  team1Substitutions?: SubstitutionRecord[];
  team2Substitutions?: SubstitutionRecord[];
  /**
   * 동전 던지기에서 공개한 출전 명단 사본 (M0h). 공개 전 명단은 비공개 경로 lineups/{tid}/{mid}에 있다
   * (관리자·심판만 읽음, database.rules.json). 관중 화면은 lineupRevealedAt이 있을 때만 이 사본을 보여 준다.
   */
  team1Lineup?: TeamLineup | null;
  team2Lineup?: TeamLineup | null;
  lineupRevealedAt?: number | null;
  // 현재 출전 선수 (교체 반영)
  team1ActivePlayerIds?: string[];
  team1ActivePlayerNames?: string[];
  team2ActivePlayerIds?: string[];
  team2ActivePlayerNames?: string[];
  // 팀전 서브 순서 및 로테이션
  team1PlayerOrder?: string[];        // 팀1 선수 출전 순서 (ID)
  team2PlayerOrder?: string[];        // 팀2 선수 출전 순서 (ID)
  team1CurrentPlayerIndex?: number;   // 팀1 현재 서브 선수 인덱스
  team2CurrentPlayerIndex?: number;   // 팀2 현재 서브 선수 인덱스
  coinTossWinner?: 'team1' | 'team2' | 'player1' | 'player2'; // 동전던지기 승자
  coinTossChoice?: 'serve' | 'receive'; // 승자의 선택
  courtChangeByLoser?: boolean; // 패자의 코트 체인지 선택
  // 팀전 필드
  team1Id?: string;
  team2Id?: string;
  team1Name?: string;
  team2Name?: string;
  team1?: Team;
  team2?: Team;
  // @deprecated - 이전 NxN 방식 호환용. 새 팀전은 sets[] 사용
  individualMatches?: IndividualMatch[];
  // 확장 필드 (커스텀 대회)
  stageId?: string;
  groupId?: string;
  bracketPosition?: number;
  bracketRound?: BracketRound;
  roundLabel?: string;
  player1Seed?: number;
  player2Seed?: number;
  /** 흐름 단계 토너먼트 경기 키 (R1-M1, P3): 다음 단계가 승자/패자를 참조한다 */
  matchKey?: string;
  /** 부(division, M1d): 이 경기가 속한 부 (shared/rules/divisions.ts). 없으면 단계로 찾고, 그래도 없으면 기본(첫) 부 */
  divisionId?: string;
  /** @deprecated 구 클라이언트 BYE 표시. 읽기만 한다(새 코드는 isBye를 쓴다). */
  bye?: boolean;
  /** 부전승(기권승·BYE). 점수는 규칙의 부전승 점수(기본 11:0 × 이겨야 하는 세트 수)로 기록된다. */
  walkover?: boolean;
  /** 부전승 사유. BYE는 'bye', 기권은 사람이 쓴 사유 */
  walkoverReason?: string;
  /** 경기 포기(기권, IBSA giving up)로 끝난 경기. 세트는 shared/rules/walkover buildRetirementSets로 기록한다. */
  retired?: boolean;
  /** 경기 포기 사유 */
  retiredReason?: string;
  /** 실격(규정 위반·지각 몰수 등, M1c): 부전승으로 집계하고 세트는 목표 점수:0 (shared/rules/walkover buildDisqualificationSets) */
  disqualified?: boolean;
  disqualifiedReason?: string;
  /** 쌍방 불참: 승자 없음, 둘 다 부전패 (승점 standingsPoints.doubleForfeit) */
  doubleForfeit?: boolean;
  /** 불참(DNP) 처리로 기록한 부전승/쌍방 불참 (불참을 풀면 되돌린다, shared/rules/dnp.ts) */
  dnpForfeit?: boolean;
  /** 무효 경기 (조에서 뺀 불참 선수의 경기): 순위·통계에서 뺀다 */
  voided?: boolean;
  voidedReason?: string;
  /** 무효로 하기 전 상태 (무효를 풀 때 되돌린다) */
  voidedFromStatus?: string;
  // 진출 링크 (서버·클라이언트 공통 표준): 이 경기의 1/2번 슬롯을 채울 상위 경기 ID.
  // sourceType은 두 슬롯 모두에 적용된다: 'winner'(기본) = 승자, 'loser' = 패자(3/4위전).
  sourceMatch1?: string;
  sourceMatch2?: string;
  sourceType?: 'winner' | 'loser';
  /** @deprecated 구 클라이언트 필드. 읽기 호환용으로만 남긴다 (새 코드는 sourceMatch1/2 사용) */
  sourceMatch1Id?: string;
  /** @deprecated 구 클라이언트 필드. 읽기 호환용으로만 남긴다 (새 코드는 sourceMatch1/2 사용) */
  sourceMatch2Id?: string;
  /** 서버 생성 BYE 경기 표시 (클라이언트의 bye와 같은 의미) */
  isBye?: boolean;
  /** 진출 트리거가 채운 슬롯의 출처 기록. 관리자 수동 편집과 구분하는 데 쓴다. */
  player1Source?: AdvancementSlotSource;
  player2Source?: AdvancementSlotSource;
  /** 진출 트리거가 만든 자동 부전승(한쪽이 BYE로 영구히 빈 경기) */
  autoWalkover?: boolean;
  appliedScoringRules?: ScoringRules;
  /** 일정 고정 (M1e): 자동 배정·지연 재조정이 옮기지 않는다 (null = Firebase에서 지움) */
  schedulePinned?: boolean | null;
  /** 이 경기 한 칸 길이(분, M1e). 없으면 규칙 schedule.* → 일정 설정 기본값 */
  expectedMinutes?: number;
  /** 끝난 시각(ms). 없으면 끝난 경기의 updatedAt으로 지연을 계산한다 */
  completedAt?: number;
  createdAt: number;
  updatedAt?: number;
}

/** 진출 트리거(functions/src/lib/advancement.ts)가 하위 경기 슬롯에 남기는 출처 기록 */
export interface AdvancementSlotSource {
  matchId: string;
  outcome: 'winner' | 'loser';
  id: string;
  name: string;
  /** 처음 채우기 전 슬롯의 표시 이름. 결과가 취소되면 복원된다. */
  prevName: string;
}

/**
 * 경기 부분 업데이트 데이터.
 * - undefined: 해당 필드를 건드리지 않음 (쓰기 전에 제거됨)
 * - null: 해당 필드를 Firebase에서 삭제 (값 지우기)
 */
export type MatchUpdate = { [K in keyof Match]?: Match[K] | null };

// ===== 팀 =====
export interface Team {
  id: string;
  name: string;
  memberIds: string[];
  memberNames?: string[];
  coachName?: string;
  coachId?: string;
  maxReserves?: number;
  genderRatio?: { male: number; female: number };
  /**
   * 선수 명단 (M0h): 성별·시각 등급·소속. 쓸 때는 memberIds/memberNames도 같이 맞춘다
   * (shared/rules/teamComposition teamRosterWrite). 읽을 때는 rosterOf(team)로 새·옛 필드를 모두 읽는다.
   */
  roster?: RosterEntry[];
  /** 관계자: 코치(여러 명), 가이드·보호자, 매니저. 첫 코치가 coachName으로도 저장된다. staffOf(team)로 읽는다. */
  staff?: StaffEntry[];
}

/** 경기 중 선수 교체 기록 (M0h) */
export interface SubstitutionRecord {
  outId: string;
  outName: string;
  inId: string;
  inName: string;
  /** 서브 순서 자리 (0부터) */
  slot: number;
  /** technical | medical | tactical */
  reason: string;
  set: number;
  time: number;
}

// ===== 팀전 내 개별 경기 (레거시 호환용) =====
export interface IndividualMatch {
  id: string;
  player1Id: string;
  player2Id: string;
  player1Name?: string;
  player2Name?: string;
  player1Score: number;
  player2Score: number;
  winnerId?: string;
  status: MatchStatus;
}

// ===== 스케줄 =====
export interface ScheduleSlot {
  id: string;
  matchId: string;
  courtId: string;
  courtName?: string;
  scheduledTime: string;
  scheduledDate?: string;
  label: string; // "홍길동 vs 김철수" 또는 "1팀 vs 2팀"
  status: MatchStatus;
}

// ===== 심판 권한 =====
export interface RefereeAssignment {
  refereeId: string;
  refereeName: string;
  matchIds: string[];
}

// ===== 즐겨찾기 =====
export interface FavoritePlayer {
  playerId: string;
  playerName: string;
}

// ===== 알림 =====
export interface Notification {
  id: string;
  type: 'match_start' | 'match_end' | 'score_update';
  tournamentId: string;
  matchId: string;
  playerIds: string[];
  message: string;
  courtName?: string;
  timestamp: number;
}

// ===== 순위 =====
export interface PlayerRanking {
  playerId: string;
  playerName: string;
  played: number;
  wins: number;
  losses: number;
  setsWon: number;
  setsLost: number;
  pointsFor: number;
  pointsAgainst: number;
  rank: number;
  /** 승점 (규칙의 standingsPoints) */
  points?: number;
  /** 동률 규칙으로 풀리지 않은 공동 순위 */
  tied?: boolean;
  /** 순위를 정한 기준 (예: 'head_to_head') */
  decidedBy?: string | null;
}

export interface TeamRanking {
  teamId: string;
  teamName: string;
  played: number;
  wins: number;
  losses: number;
  pointsFor: number;
  pointsAgainst: number;
  rank: number;
  points?: number;
  tied?: boolean;
  decidedBy?: string | null;
}

// ===== 앱 설정 =====
export interface AppConfig {
  adminPin: string; // SHA-256 해시 (레거시, 단일 관리자용)
}

// ===== 관리자 =====
export interface Admin {
  id: string;
  name: string;
  pin: string; // SHA-256 해시
  createdAt: number;
}

// ===== 인증 세션 =====
export interface AuthSession {
  mode: 'admin' | 'referee';
  /** 공개 테스트 테스터(T1): 관리자 화면을 쓰되 자기 대회만 (PIN 없음, DB 규칙이 막는다) */
  tester?: boolean;
  /** 테스터의 Firebase uid (내 대회 판별) */
  testerUid?: string;
  adminId?: string;
  adminName?: string;
  refereeId?: string;
  refereeName?: string;
  tournamentId?: string;
  authenticatedAt: number;
}

// ===== 심판 연습 모드 =====
export interface PracticeMatch {
  id: string;
  type: MatchType;
  player1Name: string;
  player2Name: string;
  sets: SetScore[];
  currentSet: number;
  status: MatchStatus;
  winnerId: string | null;
  player1Timeouts: number;
  player2Timeouts: number;
  activeTimeout: { playerId: string; startTime: number; type?: 'player' | 'medical' | 'referee' } | null;
  gameConfig: {
    SETS_TO_WIN: number;
    MAX_SETS: number;
    POINTS_TO_WIN: number;
    MIN_POINT_DIFF: number;
  };
  // 서브 추적
  currentServe: 'player1' | 'player2';
  serveCount: number;
  serveSelected: boolean;
  // 사이드 체인지
  sideChangeUsed: boolean;
  // 득점 히스토리
  scoreHistory: ScoreHistoryEntry[];
  // 일시정지
  isPaused: boolean;
  // 워밍업
  warmupUsed: boolean;
  pauseHistory: { time: string; reason: string; set: number; duration?: number }[];
  actionLog: PracticeAction[];
  startedAt: number;
  completedAt?: number;
  // Team-specific fields (for team practice)
  team1Name?: string;
  team2Name?: string;
  team1Members?: string[];       // team1 member names
  team2Members?: string[];       // team2 member names
  team1PlayerOrder?: string[];   // serve rotation order
  team2PlayerOrder?: string[];
  team1CurrentPlayerIndex?: number;
  team2CurrentPlayerIndex?: number;
  team1SubUsed?: boolean;
  team2SubUsed?: boolean;
  coinTossWinner?: 'team1' | 'team2';
  coinTossChoice?: 'serve' | 'receive';
  courtChangeByLoser?: boolean;
  // 코치 정보
  player1Coach?: string;
  player2Coach?: string;
}

export interface PracticeAction {
  timestamp: number;
  type: 'score' | 'fault' | 'violation' | 'timeout' | 'timeout_end' | 'start';
  player: 1 | 2;
  detail?: string;
}

// ===== 연습 세션 =====
export type PracticeSessionType = 'free' | 'scenario' | 'tutorial';

export interface PracticeSession {
  id: string;
  date: number;
  matchType: MatchType;
  sessionType: PracticeSessionType;
  scenarioId?: string;
  scenarioName?: string;
  duration: number;
  accuracy?: number;
  totalActions: number;
  correctActions?: number;
  finalScore: string;
}

// ===== 위자드용 프리셋 (확장) =====
export interface WizardPreset {
  id: string;
  name: string;
  description: string;
  type: TournamentType;
  scoringRules: ScoringRules;
  matchRules: MatchRules;
  teamRules?: TeamRules;
  formatType: BracketFormatType;
  hasQualifying?: boolean;
  qualifyingConfig?: Partial<QualifyingStageConfig>;
  hasFinalsStage?: boolean;
  finalsConfig?: Partial<FinalsStageConfig>;
  rankingMatch?: Partial<RankingMatchConfig>;
}

// ===== 타이브레이커 =====
export type TiebreakerRule =
  | 'head_to_head'
  | 'set_difference'
  | 'point_difference'
  | 'points_for';
