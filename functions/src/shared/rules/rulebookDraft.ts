// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 요강 해석기 초안 (M-AI1, docs/05 부록 4·15): AI가 요강을 읽어 만든 대회 설정 초안을 **기존 기본 연산**(부 M1d, 단계 흐름
 * M1a/M1b, 경기 규칙 M1c, 팀 구성 M0h, 일정 설정 M1e)으로 옮긴다. 순수 모듈 — 화면·서버·챗봇이 같은 함수를 쓴다.
 *
 * - parseDraft: 모델(또는 화면)이 준 JSON을 초안 모양으로 읽는다(모르는 값은 버리지 않고 문제로 알린다).
 * - materializeDivision: 부 하나의 형식(빠른 구성·리그·토너먼트·템플릿·직접 단계)을 흐름 단계로 만든다.
 *   검증·모의 실행은 자리 채움 참가자(placeholder)로, 저장은 빈 조·빈 자리로(참가자를 등록하고 조 추첨·시드로 채운다).
 * - validateDraft: 형식·흐름(validateFlow)·규칙 층(applyRulesLayer가 그대로 받아들이는지)·부·일정 설정·출처·모호점 검사.
 * - draftToTournamentDoc / draftApplyUpdates: 새 대회 문서 또는 기존 초안 대회(결과 없음)에 쓸 다중 경로 쓰기.
 * - applyAmbiguityChoices: 모호점에서 관리자가 고른 선택지를 원래 초안에 덧씌운다(항상 원래 초안에서 다시 계산).
 * - draftCorrections: 원래 초안 → 확정 초안의 바뀐 경로 목록 (규칙 라이브러리 학습 자료, M-AI2 준비).
 *
 * AI는 경기 결과를 정하지 않는다. 초안은 설정일 뿐이고, 판정은 승인된 규칙으로 엔진이 결정적으로 한다.
 * functions/src/shared/rules/rulebookDraft.ts는 이 파일의 사본이다(scripts/sync-shared-rules.mjs).
 */
import {
  applyRulesLayer,
  DEFAULT_COMPETITION_RULES,
  isObject,
  resolveCompetitionRules,
  type CompetitionRulesInput,
} from './competitionRules';
import {
  CROSS_VARIANTS,
  flowStagesOf,
  parseFlow,
  seededDrawSlots,
  validateFlow,
  type CrossVariant,
  type FlowIssue,
  type SourceRef,
  type FlowStage,
  type StageFlow,
} from './progression';
import {
  allPlacesStages,
  buildFlowTemplate,
  fifthToEighthStage,
  flowStageToStored,
  quickBuild,
  RANGE_FORMATS,
  type RangeFormat,
} from './flowTemplates';
import { evenGroupSizes, groupLetter, snakeGroupIndex } from './flowDraw';
import { DIVISION_GENDERS, DIVISION_KINDS, type DivisionGender, type DivisionKind } from './divisions';
import { scheduleConfigOf, type StoredScheduleConfig } from './scheduleEngine';
import { parseCriteria, type RecordCriterion } from './recordOrder';
import { nextPowerOfTwo } from './seeding';

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const int = (v: unknown, min = 0): number | null => (typeof v === 'number' && Number.isFinite(v) && Math.floor(v) >= min ? Math.floor(v) : null);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
const minutesOf = (hhmm: string): number => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

// ===================== 타입 =====================

/** 출처: 요강의 원문 문장과 위치(쪽·조항·표). confidence 0~1 */
export interface DraftCitation { path: string; quote: string; location: string; confidence: number }

export interface DraftAmbiguityOption {
  id: string;
  label: string;
  /** 이 선택지를 고르면 초안에 쓰는 값 (경로 → 값). 기본 선택지는 이미 초안에 반영되어 있다 */
  set: Array<{ path: string; value: unknown }>;
}
export interface DraftAmbiguity {
  id: string;
  question: string;
  options: DraftAmbiguityOption[];
  defaultOptionId: string;
  quote: string;
  location: string;
}

/** 기존 기본 연산으로 표현할 수 없는 조건 (원문 그대로 — 버리지 않는다. M-AI2 규칙 생성의 입력) */
export interface DraftUnsupported { quote: string; location: string; why: string; workaround: string }

export type QuickFormat = {
  kind: 'quick';
  groupCount: number;
  groupSizes?: number[];
  advancePerGroup: number;
  wildcards?: { rank: number; count: number; minGroupSize?: number; criteria?: RecordCriterion[]; vsTopN?: number };
  mainFormat: 'knockout' | 'all_places' | 'league';
  mainSeeding?: CrossVariant | 'record_seed';
  thirdPlace: boolean;
  fifthToEighth?: 'league' | 'mini_ko' | 'pairs';
  rest?: Array<{ size: number; format: RangeFormat }>;
};
export type LeagueFormat = { kind: 'league'; legs?: number };
export type KnockoutFormat = { kind: 'knockout'; thirdPlace: boolean; allPlaces?: boolean; fifthToEighth?: 'league' | 'mini_ko' | 'pairs' };
export type TemplateFormat = { kind: 'template'; template: 'european' | 'placementTiers' | 'runnerUpPlayoff'; groupCount: number; groupSizes?: number[]; perGroup?: number; playoffRank?: number; directBest?: number };
/** 직접 단계: 첫 조별 예선(groupCount, 단계 키 'q', 조 'A'·'B'…)과 그 뒤 단계들(define_stage_flow와 같은 흐름 모양, 참조의 stageId는 단계 키) */
export type StagesFormat = { kind: 'stages'; groupCount?: number; groupSizes?: number[]; stages: DraftStage[] };
export type DraftFormat = QuickFormat | LeagueFormat | KnockoutFormat | TemplateFormat | StagesFormat;
export const DRAFT_FORMAT_KINDS = ['quick', 'league', 'knockout', 'template', 'stages'] as const;

export interface DraftStage { key: string; name: string; flow: Data }

export interface DraftDivision {
  key: string;
  name: string;
  kind: DivisionKind;
  eligibility: { gender: DivisionGender; classes: string[]; minAge: number; maxAge: number; note: string };
  /** 요강에 적힌(또는 예상) 참가 인원·팀 수 */
  expectedEntrants: number;
  format: DraftFormat;
  /** 부 규칙 한 겹 (대회 규칙 위) */
  rules: CompetitionRulesInput;
  /** 단계 키('q', 'main', 'r1', 'f58', 직접 단계 키) → 단계 규칙 한 겹 */
  stageRules: Record<string, CompetitionRulesInput>;
  /** 혼성 부 성별 보조 순위 */
  genderSubRanking: boolean;
}

export interface DraftSchedule {
  days: Array<{ date: string; start: string; end: string; breaks: Array<{ start: string; end: string; label?: string }> }>;
  /** 쓰는 테이블(코트) 수 (모의 실행·안내용. 테이블 등록은 관리자가 한다) */
  tables: number;
  defaultMinutes: { individual: number; team: number };
  bufferMinutes: number;
  finalsSimultaneous: boolean;
  finalsLast: boolean;
  maxDayMinutes: number;
}

export interface TournamentDraft {
  tournament: { name: string; date: string; endDate: string; venue: string };
  /** 대회 전체 규칙 한 겹 */
  rules: CompetitionRulesInput;
  divisions: DraftDivision[];
  schedule: DraftSchedule | null;
  citations: DraftCitation[];
  ambiguities: DraftAmbiguity[];
  unsupported: DraftUnsupported[];
}

export type DraftIssueCode =
  | 'not_object' | 'name_missing' | 'date_invalid' | 'no_divisions' | 'division_name_missing' | 'division_name_duplicate'
  | 'division_key_duplicate' | 'entrants_unknown' | 'group_sizes_mismatch' | 'format_invalid' | 'stage_unknown' | 'stage_rules_unknown'
  | 'flow' | 'rules_section' | 'rules_value' | 'schedule_invalid' | 'schedule_tables_missing' | 'citation_missing'
  | 'low_confidence' | 'ambiguity_invalid' | 'unsupported_invalid' | 'team_kind_mismatch';

export interface DraftIssue {
  severity: 'error' | 'warning';
  code: DraftIssueCode;
  /** 초안 경로 ("divisions.0.format.groupCount") */
  path: string;
  /** 모델 자가 수정·서버 응답용 문장 (화면은 code + params를 현지화한다) */
  message: string;
  params?: Record<string, string | number>;
  /** code가 'flow'일 때 원래 흐름 문제 */
  flowIssue?: FlowIssue;
}

/** 규칙 한 겹에서 쓸 수 있는 최상위 항목 (챗봇 update_rules와 같다) */
export const DRAFT_RULES_SECTIONS = [
  'scoring', 'roundScoring', 'placementScoring', 'matchScoring', 'standingsPoints', 'walkover', 'tiebreak', 'finalRanking',
  'qualification', 'retirement', 'dnp', 'schedule', 'teamComposition', 'ibsaSanctioned',
] as const;

// ===================== 읽기 =====================

const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const cleanKey = (v: unknown, fallback: string): string => {
  const k = str(v).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
  return k || fallback;
};

function readRules(v: unknown): CompetitionRulesInput {
  return isObject(v) ? (JSON.parse(JSON.stringify(v)) as CompetitionRulesInput) : {};
}

function readSizes(v: unknown): number[] | undefined {
  const list = asArr(v).map(x => int(x, 1)).filter((x): x is number => x !== null);
  return list.length > 0 ? list : undefined;
}

function readFormat(v: unknown): DraftFormat | null {
  if (!isObject(v)) return null;
  switch (v.kind) {
    case 'quick': {
      const wc = isObject(v.wildcards) && int(v.wildcards.rank, 1) !== null && int(v.wildcards.count, 1) !== null ? v.wildcards : null;
      const seeding = str(v.mainSeeding);
      const f: QuickFormat = {
        kind: 'quick',
        groupCount: int(v.groupCount, 1) ?? 0,
        advancePerGroup: int(v.advancePerGroup, 1) ?? 0,
        mainFormat: v.mainFormat === 'all_places' || v.mainFormat === 'league' ? v.mainFormat : 'knockout',
        thirdPlace: v.thirdPlace !== false,
      };
      const sizes = readSizes(v.groupSizes);
      if (sizes) f.groupSizes = sizes;
      if (wc) {
        f.wildcards = { rank: int(wc.rank, 1)!, count: int(wc.count, 1)! };
        if (int(wc.minGroupSize, 1)) f.wildcards.minGroupSize = int(wc.minGroupSize, 1)!;
        const c = parseCriteria(wc.criteria);
        if (c) f.wildcards.criteria = c;
        if (int(wc.vsTopN, 1)) f.wildcards.vsTopN = int(wc.vsTopN, 1)!;
      }
      if (seeding === 'record_seed' || (CROSS_VARIANTS as readonly string[]).includes(seeding)) f.mainSeeding = seeding as QuickFormat['mainSeeding'];
      if (v.fifthToEighth === 'league' || v.fifthToEighth === 'mini_ko' || v.fifthToEighth === 'pairs') f.fifthToEighth = v.fifthToEighth;
      const rest = asArr(v.rest).filter(isObject).map(r => ({ size: int(r.size, 0) ?? 0, format: ((RANGE_FORMATS as readonly string[]).includes(str(r.format)) ? str(r.format) : 'league') as RangeFormat }));
      if (rest.length > 0) f.rest = rest;
      return f;
    }
    case 'league': {
      const legs = int(v.legs, 1);
      return { kind: 'league', ...(legs && legs > 1 ? { legs } : {}) };
    }
    case 'knockout': {
      const f: KnockoutFormat = { kind: 'knockout', thirdPlace: v.thirdPlace !== false };
      if (v.allPlaces === true) f.allPlaces = true;
      if (v.fifthToEighth === 'league' || v.fifthToEighth === 'mini_ko' || v.fifthToEighth === 'pairs') f.fifthToEighth = v.fifthToEighth;
      return f;
    }
    case 'template': {
      const tpl = str(v.template);
      if (tpl !== 'european' && tpl !== 'placementTiers' && tpl !== 'runnerUpPlayoff') return null;
      const f: TemplateFormat = { kind: 'template', template: tpl, groupCount: int(v.groupCount, 1) ?? 0 };
      const sizes = readSizes(v.groupSizes);
      if (sizes) f.groupSizes = sizes;
      for (const k of ['perGroup', 'playoffRank', 'directBest'] as const) { const n = int(v[k], 0); if (n !== null) f[k] = n; }
      return f;
    }
    case 'stages': {
      const f: StagesFormat = {
        kind: 'stages',
        stages: asArr(v.stages).filter(isObject).map((s, i) => ({
          key: cleanKey(s.key, `s${i + 1}`),
          name: str(s.name) || `단계 ${i + 1}`,
          flow: isObject(s.flow) ? JSON.parse(JSON.stringify(s.flow)) as Data : {},
        })),
      };
      const gc = int(v.groupCount, 1);
      if (gc) f.groupCount = gc;
      const sizes = readSizes(v.groupSizes);
      if (sizes) f.groupSizes = sizes;
      return f;
    }
    default:
      return null;
  }
}

function readSchedule(v: unknown): DraftSchedule | null {
  if (!isObject(v)) return null;
  const dm = isObject(v.defaultMinutes) ? v.defaultMinutes : {};
  return {
    days: asArr(v.days).filter(isObject).map(d => ({
      date: str(d.date), start: str(d.start) || '09:00', end: str(d.end) || '19:00',
      breaks: asArr(d.breaks).filter(isObject).map(b => ({ start: str(b.start), end: str(b.end), ...(str(b.label) ? { label: str(b.label) } : {}) })),
    })),
    tables: int(v.tables, 0) ?? 0,
    defaultMinutes: { individual: int(dm.individual, 1) ?? 30, team: int(dm.team, 1) ?? int(dm.individual, 1) ?? 30 },
    bufferMinutes: int(v.bufferMinutes, 0) ?? 0,
    finalsSimultaneous: v.finalsSimultaneous === true,
    finalsLast: v.finalsLast !== false,
    maxDayMinutes: int(v.maxDayMinutes, 0) ?? 0,
  };
}

/**
 * 모델 출력(또는 저장된 초안) → 초안. 모양이 틀린 값은 기본값으로 바꾸지 않고 issues로 알린다(자가 수정·검토 화면).
 */
export function parseDraft(raw: unknown): { draft: TournamentDraft; issues: DraftIssue[] } {
  const issues: DraftIssue[] = [];
  const v = isObject(raw) ? raw : {};
  if (!isObject(raw)) issues.push({ severity: 'error', code: 'not_object', path: '', message: '초안은 JSON 객체여야 합니다.' });
  const t = isObject(v.tournament) ? v.tournament : {};
  const divisions: DraftDivision[] = asArr(v.divisions).filter(isObject).map((d, i) => {
    const fmt = readFormat(d.format);
    if (!fmt) issues.push({ severity: 'error', code: 'format_invalid', path: `divisions.${i}.format`, message: `부 ${i + 1}의 형식(format.kind)은 ${DRAFT_FORMAT_KINDS.join(', ')} 중 하나이고 필요한 값이 있어야 합니다.` });
    const el = isObject(d.eligibility) ? d.eligibility : {};
    const stageRules: Record<string, CompetitionRulesInput> = {};
    if (isObject(d.stageRules)) for (const [k, r] of Object.entries(d.stageRules)) if (isObject(r)) stageRules[k] = readRules(r);
    return {
      key: cleanKey(d.key, `d${i + 1}`),
      name: str(d.name),
      kind: (DIVISION_KINDS as readonly string[]).includes(str(d.kind)) ? (str(d.kind) as DivisionKind) : 'individual',
      eligibility: {
        gender: (DIVISION_GENDERS as readonly string[]).includes(str(el.gender)) ? (str(el.gender) as DivisionGender) : 'any',
        classes: asArr(el.classes).map(str).filter(Boolean),
        minAge: int(el.minAge, 0) ?? 0,
        maxAge: int(el.maxAge, 0) ?? 0,
        note: str(el.note),
      },
      expectedEntrants: int(d.expectedEntrants, 0) ?? 0,
      format: fmt ?? { kind: 'league' },
      rules: readRules(d.rules),
      stageRules,
      genderSubRanking: d.genderSubRanking === true,
    };
  });
  const draft: TournamentDraft = {
    tournament: { name: str(t.name), date: str(t.date), endDate: str(t.endDate), venue: str(t.venue) },
    rules: readRules(v.rules),
    divisions,
    schedule: readSchedule(v.schedule),
    citations: asArr(v.citations).filter(isObject).map(c => ({
      path: str(c.path), quote: str(c.quote).slice(0, 1000), location: str(c.location).slice(0, 200),
      confidence: typeof c.confidence === 'number' && Number.isFinite(c.confidence) ? Math.max(0, Math.min(1, c.confidence)) : 0.5,
    })).filter(c => c.path),
    ambiguities: asArr(v.ambiguities).filter(isObject).map((a, i) => ({
      id: cleanKey(a.id, `a${i + 1}`),
      question: str(a.question),
      options: asArr(a.options).filter(isObject).map((o, oi) => ({
        id: cleanKey(o.id, `o${oi + 1}`),
        label: str(o.label),
        // 값이 없으면 null (DB는 undefined를 쓸 수 없고, null 값은 저장하면 빠져 다시 읽으면 undefined가 된다)
        set: asArr(o.set).filter(isObject).map(s => ({ path: str(s.path), value: s.value === undefined ? null : s.value })).filter(s => s.path),
      })),
      defaultOptionId: cleanKey(a.defaultOptionId, ''),
      quote: str(a.quote).slice(0, 1000),
      location: str(a.location).slice(0, 200),
    })),
    unsupported: asArr(v.unsupported).filter(isObject).map(u => ({ quote: str(u.quote).slice(0, 2000), location: str(u.location).slice(0, 200), why: str(u.why), workaround: str(u.workaround) })),
  };
  return { draft, issues };
}

// ===================== 경로 =====================

const segs = (path: string): string[] => path.split('.').filter(Boolean);
const SAFE_SEG = /^[A-Za-z0-9_:-]{1,60}$/;
const ROOTS = new Set(['tournament', 'rules', 'divisions', 'schedule']);

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const k of segs(path)) {
    if (Array.isArray(cur)) cur = cur[Number(k)];
    else if (isObject(cur)) cur = cur[k];
    else return undefined;
  }
  return cur;
}

/** 초안 경로에 값을 쓴 새 객체 (원본 불변). 경로가 올바르지 않으면 null */
export function setDraftPath<T>(obj: T, path: string, value: unknown): T | null {
  const ks = segs(path);
  if (ks.length === 0 || !ROOTS.has(ks[0]) || ks.some(k => !SAFE_SEG.test(k) || k === '__proto__' || k === 'constructor' || k === 'prototype')) return null;
  const root = JSON.parse(JSON.stringify(obj)) as unknown;
  let cur = root as Data | unknown[];
  for (let i = 0; i < ks.length - 1; i++) {
    const k = ks[i];
    const nextIsIndex = /^\d+$/.test(ks[i + 1]);
    const child = Array.isArray(cur) ? cur[Number(k)] : (cur as Data)[k];
    if (!isObject(child) && !Array.isArray(child)) {
      const made = nextIsIndex ? [] : {};
      if (Array.isArray(cur)) cur[Number(k)] = made; else (cur as Data)[k] = made;
      cur = made;
    } else cur = child as Data | unknown[];
  }
  const last = ks[ks.length - 1];
  if (Array.isArray(cur)) cur[Number(last)] = value; else (cur as Data)[last] = value;
  return root as T;
}

/** 모호점 선택 → 초안 (항상 원래 초안에서 다시 계산한다). 고르지 않은 모호점은 기본 선택지 */
export function applyAmbiguityChoices(original: TournamentDraft, choices: Readonly<Record<string, string>>): { draft: TournamentDraft; issues: DraftIssue[] } {
  let raw: unknown = JSON.parse(JSON.stringify(original));
  const issues: DraftIssue[] = [];
  original.ambiguities.forEach((a, ai) => {
    const chosen = a.options.find(o => o.id === (choices[a.id] ?? a.defaultOptionId)) ?? a.options.find(o => o.id === a.defaultOptionId);
    for (const s of chosen?.set ?? []) {
      const next = setDraftPath(raw, s.path, s.value);
      if (next === null) issues.push({ severity: 'error', code: 'ambiguity_invalid', path: `ambiguities.${ai}`, message: `모호점 "${a.question}"의 선택지 경로 ${s.path}를 쓸 수 없습니다.`, params: { path: s.path } });
      else raw = next;
    }
  });
  const parsed = parseDraft(raw);
  return { draft: parsed.draft, issues: [...issues, ...parsed.issues] };
}

/** 출처 찾기: 경로가 같거나 가장 가까운 상위 경로의 출처 */
export function citationFor(draft: Pick<TournamentDraft, 'citations'>, path: string): DraftCitation | null {
  const ks = segs(path);
  for (let n = ks.length; n > 0; n--) {
    const p = ks.slice(0, n).join('.');
    const c = draft.citations.find(x => x.path === p);
    if (c) return c;
  }
  return null;
}

// ===================== 부 → 흐름 단계 =====================

export interface MaterializeOptions {
  /** 자리 채움 참가자로 조·첫 토너먼트 자리를 채운다 (검증·모의 실행) */
  placeholders?: boolean;
  /** 자리 채움 추첨 seed */
  lotSeed?: string;
  /** 대회 규칙 층 (순위 산출 범위 등을 부 규칙과 함께 읽는다) */
  tournamentRules?: CompetitionRulesInput;
}

export interface MaterializedDivision {
  key: string;
  prefix: string;
  stages: FlowStage[];
  /** DB에 저장할 단계 (조는 비어 있고 첫 토너먼트 자리는 시드 추첨으로 채운다) */
  stored: Data[];
  qualifyingId: string | null;
  groupSizes: number[];
  entrants: number;
  /** 자리 채움 참가자 (placeholders일 때) */
  people: Array<{ id: string; name: string }>;
  /** 단계 키 → 단계 ID */
  stageKeys: Record<string, string>;
  issues: DraftIssue[];
}

export function divisionPrefix(key: string): string {
  return `${key}_`;
}

/** 조 이름/ID/글자 → 예선 조 ID (group_A) */
function qualGroupId(v: unknown, count: number): string {
  const s = str(v);
  const m = /^(?:group_)?([A-Za-z]{1,2})(?:조)?$/.exec(s);
  if (m) return `group_${m[1].toUpperCase()}`;
  const n = /^(\d{1,2})(?:조)?$/.exec(s);
  if (n && Number(n[1]) >= 1 && Number(n[1]) <= Math.max(count, 1)) return `group_${groupLetter(Number(n[1]) - 1)}`;
  return s;
}

function groupSizesOf(f: { groupCount?: number; groupSizes?: number[] }, entrants: number): number[] {
  if (f.groupSizes && f.groupSizes.length > 0) return [...f.groupSizes];
  const gc = f.groupCount ?? 0;
  return gc > 0 && entrants > 0 ? evenGroupSizes(entrants, gc) : [];
}

function qualifyingStage(id: string, sizes: number[], flow: StageFlow = { generator: 'round_robin' }): FlowStage {
  return { id, name: sizes.length > 1 ? '조별 예선' : '예선 리그', order: 0, type: 'qualifying', groups: sizes.map((_, i) => ({ id: `group_${groupLetter(i)}`, name: `${groupLetter(i)}조`, memberIds: [] })), flow };
}

/** 직접 단계 흐름의 참조·조 키를 실제 ID로 바꾼다 */
function mapStageFlow(flow: Data, stageKeys: Record<string, string>, groupMap: (stageId: string, g: unknown) => string, path: string, issues: DraftIssue[]): Data {
  const stageOf = (v: unknown): string => {
    const s = str(v);
    if (stageKeys[s]) return stageKeys[s];
    if (Object.values(stageKeys).includes(s)) return s;
    issues.push({ severity: 'error', code: 'stage_unknown', path, message: `${path}: 단계 키 "${s}"가 없습니다. 'q'(첫 조별 예선) 또는 앞 단계의 key를 쓰세요.`, params: { stage: s } });
    return s;
  };
  const mapRef = (r: unknown): unknown => {
    if (!isObject(r)) return typeof r === 'string' && /^(bye|부전승)$/i.test(r.trim()) ? { kind: 'bye' } : r;
    const out: Data = { ...r };
    if (r.kind === 'rank' || r.kind === 'bestOfRank' || r.kind === 'seed' || r.kind === 'match') out.stageId = stageOf(r.stageId ?? r.stage);
    if (r.kind === 'rank') out.groupId = groupMap(str(out.stageId), r.groupId ?? r.group);
    if ((r.kind === 'bestOfRank' || r.kind === 'seed') && Array.isArray(r.groupIds)) out.groupIds = r.groupIds.map(g => groupMap(str(out.stageId), g));
    return out;
  };
  const out: Data = { ...flow };
  if (Array.isArray(flow.slots)) out.slots = flow.slots.map(mapRef);
  if (Array.isArray(flow.groups)) {
    out.groups = flow.groups.filter(isObject).map((g, gi) => ({ ...g, id: str(g.id) || `g${gi + 1}`, name: str(g.name) || `${gi + 1}조`, entrants: asArr(g.entrants).map(mapRef) }));
  }
  if (Array.isArray(flow.pots)) out.pots = flow.pots.filter(isObject).map((p, pi) => ({ ...p, id: str(p.id) || `p${pi + 1}`, members: asArr(p.members).map(mapRef) }));
  return out;
}

/**
 * 부 하나 → 흐름 단계. 단계 ID는 '{부 키}_…'(대회 전체에서 하나뿐, M1d), 예선 조 ID는 조 추첨(draw_groups)이 쓰는 group_A….
 */
export function materializeDivision(d: DraftDivision, path: string, opts: MaterializeOptions = {}): MaterializedDivision {
  const issues: DraftIssue[] = [];
  const p = divisionPrefix(d.key);
  const f = d.format;
  const sizesFrom = f.kind === 'quick' || f.kind === 'template' || f.kind === 'stages' ? groupSizesOf(f, d.expectedEntrants) : [];
  const entrants = sizesFrom.length > 0 ? sizesFrom.reduce((a, b) => a + b, 0) : d.expectedEntrants;
  const out: MaterializedDivision = { key: d.key, prefix: p, stages: [], stored: [], qualifyingId: null, groupSizes: sizesFrom, entrants, people: [], stageKeys: {}, issues };
  if (entrants < 2) {
    issues.push({ severity: 'error', code: 'entrants_unknown', path: `${path}.expectedEntrants`, message: `${d.name || path}: 참가 인원(expectedEntrants, 2 이상) 또는 조 인원(groupSizes)이 필요합니다. 요강에 없으면 모호점으로 묻고 기본값을 정하세요.` });
    return out;
  }
  if (sizesFrom.length > 0 && d.expectedEntrants > 0 && sizesFrom.reduce((a, b) => a + b, 0) !== d.expectedEntrants) {
    issues.push({ severity: 'warning', code: 'group_sizes_mismatch', path: `${path}.format.groupSizes`, message: `${d.name}: 조 인원 합(${sizesFrom.reduce((a, b) => a + b, 0)})이 참가 인원(${d.expectedEntrants})과 다릅니다.`, params: { sum: sizesFrom.reduce((a, b) => a + b, 0), entrants: d.expectedEntrants } });
  }
  const qid = `${p}q`;
  let stages: FlowStage[] = [];
  const fifthName = '5-8위 결정전';
  const upTo = rankingUpToOf(d, opts.tournamentRules);
  switch (f.kind) {
    case 'quick': {
      if (f.groupCount < 1 || f.advancePerGroup < 1) issues.push({ severity: 'error', code: 'format_invalid', path: `${path}.format`, message: `${d.name}: 빠른 구성에는 groupCount(1 이상)와 advancePerGroup(1 이상)이 필요합니다.` });
      const q = qualifyingStage(qid, sizesFrom);
      const built = quickBuild({
        qualifying: { id: qid, name: q.name, groups: q.groups.map(g => ({ id: g.id, name: g.name })) },
        groupSizes: sizesFrom, idPrefix: p, advancePerGroup: Math.max(1, f.advancePerGroup), mainFormat: f.mainFormat,
        thirdPlace: f.thirdPlace, rankingUpTo: upTo, ...(f.wildcards ? { wildcards: f.wildcards } : {}),
        ...(f.mainSeeding ? { mainSeeding: f.mainSeeding } : {}), ...(f.rest ? { rest: f.rest } : {}),
      });
      stages = built.map(s => (s.id === qid ? { ...q, order: 0 } : s));
      const main = stages.find(s => s.id === `${p}main`);
      if (f.fifthToEighth) {
        if (!main || main.flow?.generator !== 'knockout') issues.push({ severity: 'error', code: 'format_invalid', path: `${path}.format.fifthToEighth`, message: `${d.name}: 5-8위 결정전은 본선이 토너먼트일 때만 씁니다.` });
        else stages = withFifthToEighth(stages, main, f.fifthToEighth, `${p}f58`, fifthName);
      }
      break;
    }
    case 'league': {
      stages = [{ ...qualifyingStage(qid, [entrants]), name: '풀리그', flow: { generator: 'round_robin', role: 'main', places: { from: 1, to: entrants }, ...(f.legs ? { legs: f.legs } : {}) } }];
      out.groupSizes = [entrants];
      break;
    }
    case 'knockout': {
      const ko: FlowStage = { id: `${p}ko`, name: '토너먼트', order: 0, type: '', groups: [], flow: { generator: 'knockout', role: 'main', preset: 'seeded', slots: [], ...(f.thirdPlace ? { thirdPlace: true } : {}), places: { from: 1, to: entrants } } };
      // 크기를 알아야 아래 순위 단계의 경기 키가 맞는다: 자리 채움(또는 BYE 자리)으로 크기를 정한다
      const size = nextPowerOfTwo(Math.max(2, entrants));
      ko.flow!.slots = Array.from({ length: size }, () => ({ kind: 'bye' as const }));
      stages = [ko];
      if (f.allPlaces) stages = allPlacesStages(ko, { idPrefix: `${p}a`, upTo });
      else if (f.fifthToEighth) stages = withFifthToEighth(stages, ko, f.fifthToEighth, `${p}f58`, fifthName);
      break;
    }
    case 'template': {
      if (f.groupCount < 1) issues.push({ severity: 'error', code: 'format_invalid', path: `${path}.format.groupCount`, message: `${d.name}: 템플릿에는 groupCount가 필요합니다.` });
      const q = qualifyingStage(qid, sizesFrom);
      const built = buildFlowTemplate(f.template, {
        qualifying: { id: qid, name: q.name, groups: q.groups.map(g => ({ id: g.id, name: g.name })) },
        groupSize: Math.max(2, ...sizesFrom), idPrefix: p, perGroup: f.perGroup, playoffRank: f.playoffRank, directBest: f.directBest,
      });
      stages = built.map(s => (s.id === qid ? { ...q, order: 0 } : s));
      break;
    }
    case 'stages': {
      const hasQ = sizesFrom.length > 0;
      const stageKeys: Record<string, string> = hasQ ? { q: qid } : {};
      for (const s of f.stages) stageKeys[s.key] = `${p}${s.key}`;
      const known: FlowStage[] = hasQ ? [qualifyingStage(qid, sizesFrom)] : [];
      // 흐름 조 ID: 단계 안에서 키 그대로, 대회 전체에서 겹치지 않게 '{단계 ID}_{키}'
      const groupKey = (stageId: string, g: unknown): string => {
        if (stageId === qid) return qualGroupId(g, sizesFrom.length);
        const s = str(g);
        return s.startsWith(`${stageId}_`) ? s : `${stageId}_${cleanKey(s, 'g')}`;
      };
      f.stages.forEach((s, si) => {
        const id = stageKeys[s.key];
        const mapped = mapStageFlow(s.flow, stageKeys, groupKey, `${path}.format.stages.${si}.flow`, issues);
        if (Array.isArray(mapped.groups)) mapped.groups = (mapped.groups as Data[]).map(g => ({ ...g, id: groupKey(id, g.id) }));
        if (Array.isArray(mapped.rankPlaces)) mapped.rankPlaces = (mapped.rankPlaces as unknown[]).filter(isObject).map(r => (r.groupId !== undefined ? { ...r, groupId: groupKey(id, r.groupId) } : r));
        const flow = parseFlow(mapped);
        if (!flow) issues.push({ severity: 'error', code: 'format_invalid', path: `${path}.format.stages.${si}.flow`, message: `${d.name} 단계 ${s.name}: flow.generator는 round_robin 또는 knockout입니다.` });
        known.push({ id, name: s.name, order: known.length, type: '', groups: flow?.generator === 'round_robin' ? (flow.groups ?? []).map(g => ({ id: g.id, name: g.name, memberIds: [] })) : [], flow: flow ? { ...flow, preset: flow.preset ?? 'custom' } : null });
      });
      stages = known;
      out.stageKeys = stageKeys;
      break;
    }
  }
  stages = stages.map((s, i) => ({ ...s, order: i }));
  if (f.kind !== 'stages') {
    for (const s of stages) {
      const key = s.id.startsWith(p) ? s.id.slice(p.length) : s.id;
      out.stageKeys[key] = s.id;
    }
  }
  if (stages.some(s => s.type === 'qualifying')) out.qualifyingId = qid;

  // 자리 채움 참가자 (검증·모의 실행). 강한 순서 p01, p02 …를 스네이크로 조에 나눈다.
  const people = Array.from({ length: entrants }, (_, i) => ({ id: `${p}p${String(i + 1).padStart(2, '0')}`, name: `${d.name || d.key} ${i + 1}` }));
  out.people = people;
  const filled = stages.map(s => {
    if (s.type === 'qualifying') {
      const sizes = out.groupSizes;
      const members: string[][] = sizes.map(() => []);
      if (opts.placeholders) {
        let k = 0;
        for (const person of people) {
          // 정원이 찬 조는 건너뛴다 (조 크기가 다를 때)
          let gi = snakeGroupIndex(k++, sizes.length);
          let guard = 0;
          while (members[gi].length >= sizes[gi] && guard++ < sizes.length * 2) gi = snakeGroupIndex(k++, sizes.length);
          members[gi].push(person.id);
        }
      }
      return { ...s, groups: s.groups.map((g, i) => ({ ...g, memberIds: members[i] ?? [] })) };
    }
    if (f.kind === 'knockout' && s.id === `${p}ko` && s.flow) {
      const size = nextPowerOfTwo(Math.max(2, entrants));
      const slots = opts.placeholders ? seededDrawSlots(people, [], { mode: 'standard', lotSeed: opts.lotSeed ?? 'draft', size }).slots : [];
      return { ...s, flow: { ...s.flow, slots } };
    }
    return s;
  });
  out.stages = filled;
  out.stored = filled.map(s => storedStage(s, d, out, opts.placeholders === true));
  // 단계 규칙 층: 단계 키 → 그 단계 rules
  for (const k of Object.keys(d.stageRules)) {
    if (!out.stageKeys[k]) issues.push({ severity: 'error', code: 'stage_rules_unknown', path: `${path}.stageRules.${k}`, message: `${d.name}: 단계 규칙 키 "${k}"에 맞는 단계가 없습니다 (가능: ${Object.keys(out.stageKeys).join(', ')}).`, params: { key: k } });
  }
  return out;
}

/**
 * 8강 패자 5~8위 결정전을 붙인다: 토너먼트 단계는 1~4위(결승·3/4위전)만 정하고, 8강 패자는 결정전이 5~8위를 정한다.
 * 그보다 앞 라운드 패자(16강 패자 등)는 흐름에서 순위를 받지 않는다 → 순위 산출 범위 밖이면 '순위 없음',
 * 범위가 전원이면 모든 단계가 끝난 뒤 기록순(finalRanking, M1b).
 */
function withFifthToEighth(stages: FlowStage[], ko: FlowStage, format: 'league' | 'mini_ko' | 'pairs', id: string, name: string): FlowStage[] {
  const from = ko.flow?.places?.from ?? 1;
  const top = { ...ko, flow: { ...ko.flow!, thirdPlace: true, places: { from, to: from + 3 } } };
  const out = stages.map(s => (s.id === ko.id ? top : s));
  const idx = out.findIndex(s => s.id === ko.id);
  const extra: FlowStage[] = [{ ...fifthToEighthStage(top, format, { id, name, from: from + 4 }), order: 0 }];
  // 8강 전 라운드 패자(16강·32강 …)는 자기 순위 결정 단계로 보낸다: 토너먼트 단계에 남으면 1~4위 범위를 넘쳐 순위가 겹친다.
  // 순위 산출 범위 밖이면(예: 1~8위만) 경기를 만들지 않고 '순위 없음'(stageBeyondRange).
  const size = nextPowerOfTwo(Math.max(2, (ko.flow?.slots ?? []).length));
  const qfRound = Math.max(1, Math.log2(size) - 2);
  let placeFrom = from + 8;
  for (let r = qfRound - 1; r >= 1; r--) {
    const matches = size / Math.pow(2, r);
    const slots: SourceRef[] = Array.from({ length: matches }, (_, k) => ({ kind: 'match', stageId: ko.id, matchKey: `R${r}-M${k + 1}`, outcome: 'loser' }));
    const to = placeFrom + matches - 1;
    extra.push({ id: `${id}l${r}`, name: `${placeFrom}~${to}위 결정전`, order: 0, type: '', groups: [], flow: { generator: 'knockout', role: 'classification', preset: 'all_places', slots, ...(matches >= 4 ? { thirdPlace: true } : {}), places: { from: placeFrom, to } } });
    placeFrom = to + 1;
  }
  out.splice(idx + 1, 0, ...extra);
  return out.map((s, i) => ({ ...s, order: i }));
}

function storedStage(s: FlowStage, d: DraftDivision, m: MaterializedDivision, withMembers: boolean): Data {
  const base = flowStageToStored(s);
  const key = s.id.startsWith(m.prefix) ? s.id.slice(m.prefix.length) : s.id;
  const stageRules = d.stageRules[key] ?? Object.entries(d.stageRules).find(([k]) => m.stageKeys[k] === s.id)?.[1];
  if (stageRules && Object.keys(stageRules).length > 0) base.rules = JSON.parse(JSON.stringify(stageRules));
  if (s.type === 'qualifying') {
    const team = d.kind === 'team';
    base.type = 'qualifying';
    base.format = s.groups.length > 1 ? 'group_knockout' : 'round_robin';
    base.groupCount = s.groups.length;
    base.groups = s.groups.map(g => ({ id: g.id, stageId: s.id, name: g.name, playerIds: withMembers && !team ? [...g.memberIds] : [], teamIds: withMembers && team ? [...g.memberIds] : [] }));
  }
  return base;
}

/** 부의 순위 산출 범위 (대회 규칙 → 부 규칙 순) */
function rankingUpToOf(d: DraftDivision, tournamentRules?: CompetitionRulesInput): number {
  const v = d.rules.finalRanking?.rankingUpTo ?? tournamentRules?.finalRanking?.rankingUpTo;
  return typeof v === 'number' && v > 0 ? Math.floor(v) : 0;
}

// ===================== 규칙 층 =====================

function leaves(v: unknown, path: string[], out: Array<[string[], unknown]>): void {
  if (isObject(v) && Object.keys(v).length > 0) {
    for (const [k, x] of Object.entries(v)) leaves(x, [...path, k], out);
  } else out.push([path, v]);
}

/** 규칙 한 겹이 해석기(applyRulesLayer)에 그대로 받아들여지는가 (챗봇 update_rules와 같은 판정) */
export function rulesLayerIssues(layer: CompetitionRulesInput, path: string): DraftIssue[] {
  const issues: DraftIssue[] = [];
  if (!isObject(layer)) return issues;
  for (const k of Object.keys(layer)) {
    if (!(DRAFT_RULES_SECTIONS as readonly string[]).includes(k)) {
      issues.push({ severity: 'error', code: 'rules_section', path: `${path}.${k}`, message: `${path}: 규칙 항목 "${k}"는 없습니다 (가능: ${DRAFT_RULES_SECTIONS.join(', ')}).`, params: { key: k } });
    }
  }
  if (issues.length > 0) return issues;
  const probe = applyRulesLayer(DEFAULT_COMPETITION_RULES, layer);
  const list: Array<[string[], unknown]> = [];
  leaves(layer, [], list);
  for (const [p, v] of list) {
    const clearing = v === null || v === 0 || v === '';
    if (clearing || p.length === 0) continue;
    if (JSON.stringify(getPath(probe, p.join('.'))) !== JSON.stringify(v)) {
      issues.push({ severity: 'error', code: 'rules_value', path: `${path}.${p.join('.')}`, message: `${path}.${p.join('.')} = ${JSON.stringify(v)}을(를) 규칙 해석기가 받아들이지 않습니다. 이름과 값의 형식을 확인하세요.`, params: { key: p.join('.') } });
    }
  }
  return issues;
}

/** 규칙 두 겹을 하나로 (뒤가 앞을 덮는다. 배열은 통째로) */
export function mergeRulesLayers(a: CompetitionRulesInput, b: CompetitionRulesInput): CompetitionRulesInput {
  const merge = (x: unknown, y: unknown): unknown => {
    if (isObject(x) && isObject(y)) {
      const out: Data = { ...x };
      for (const [k, v] of Object.entries(y)) out[k] = merge(x[k], v);
      return out;
    }
    return y === undefined ? x : JSON.parse(JSON.stringify(y));
  };
  return merge(a ?? {}, b ?? {}) as CompetitionRulesInput;
}

// ===================== 검증 =====================

/** 일정 설정 → 저장 모양 (테이블 수는 저장하지 않는다) */
export function draftScheduleConfig(s: DraftSchedule): StoredScheduleConfig {
  return {
    days: s.days.map(d => ({ date: d.date, start: d.start, end: d.end, breaks: d.breaks.map(b => ({ start: b.start, end: b.end, ...(b.label ? { label: b.label } : {}) })), courtIds: [] })),
    defaultMinutes: { ...s.defaultMinutes },
    bufferMinutes: s.bufferMinutes,
    finalsSimultaneous: s.finalsSimultaneous,
    finalsLast: s.finalsLast,
    ...(s.maxDayMinutes > 0 ? { maxDayMinutes: s.maxDayMinutes } : {}),
  };
}

/** 출처가 있어야 하는 주요 항목 */
function keyFields(draft: TournamentDraft): string[] {
  const out = ['tournament.name'];
  if (draft.tournament.date) out.push('tournament.date');
  draft.divisions.forEach((d, i) => {
    out.push(`divisions.${i}.format`, `divisions.${i}.expectedEntrants`);
    const list: Array<[string[], unknown]> = [];
    leaves(d.rules, [], list);
    for (const [p] of list) if (p.length > 0) out.push(`divisions.${i}.rules.${p.join('.')}`);
  });
  const list: Array<[string[], unknown]> = [];
  leaves(draft.rules, [], list);
  for (const [p] of list) if (p.length > 0) out.push(`rules.${p.join('.')}`);
  if (draft.schedule) out.push('schedule');
  return out;
}

export interface DraftValidation {
  issues: DraftIssue[];
  divisions: MaterializedDivision[];
}

/**
 * 초안 검증. 오류(error)가 있으면 적용하지 않는다(서버는 모델에 한 번 고치게 하고, 그래도 남으면 화면에 보인다).
 * 흐름은 자리 채움 참가자로 만든 단계로 validateFlow를 돌린다(실제 조 편성·시드 전에도 구조 오류를 찾는다).
 */
export function validateDraft(draft: TournamentDraft, opts: { lotSeed?: string } = {}): DraftValidation {
  const issues: DraftIssue[] = [];
  if (!draft.tournament.name) issues.push({ severity: 'error', code: 'name_missing', path: 'tournament.name', message: '대회 이름(tournament.name)이 필요합니다.' });
  for (const k of ['date', 'endDate'] as const) {
    const v = draft.tournament[k];
    if (v && !DATE_RE.test(v)) issues.push({ severity: 'error', code: 'date_invalid', path: `tournament.${k}`, message: `tournament.${k}는 YYYY-MM-DD 형식입니다 (지금 "${v}").`, params: { value: v } });
  }
  if (draft.divisions.length === 0) issues.push({ severity: 'error', code: 'no_divisions', path: 'divisions', message: '부(divisions)가 하나 이상 필요합니다. 부가 하나뿐인 대회도 부 하나로 적습니다.' });
  issues.push(...rulesLayerIssues(draft.rules, 'rules'));
  const names = new Map<string, number>();
  const keys = new Map<string, number>();
  const materialized: MaterializedDivision[] = [];
  draft.divisions.forEach((d, i) => {
    const path = `divisions.${i}`;
    if (!d.name) issues.push({ severity: 'error', code: 'division_name_missing', path: `${path}.name`, message: `부 ${i + 1}의 이름이 필요합니다.` });
    else if (names.has(d.name)) issues.push({ severity: 'error', code: 'division_name_duplicate', path: `${path}.name`, message: `부 이름 "${d.name}"이 겹칩니다.`, params: { name: d.name } });
    names.set(d.name, i);
    if (keys.has(d.key)) issues.push({ severity: 'error', code: 'division_key_duplicate', path: `${path}.key`, message: `부 키 "${d.key}"가 겹칩니다 (단계 ID 접두사라 대회 전체에서 하나뿐이어야 합니다).`, params: { key: d.key } });
    keys.set(d.key, i);
    issues.push(...rulesLayerIssues(d.rules, `${path}.rules`));
    for (const [k, r] of Object.entries(d.stageRules)) issues.push(...rulesLayerIssues(r, `${path}.stageRules.${k}`));
    const tc = mergeRulesLayers(draft.rules, d.rules).teamComposition;
    if (tc && Object.keys(tc).length > 0 && d.kind !== 'team') {
      issues.push({ severity: 'warning', code: 'team_kind_mismatch', path: `${path}.rules.teamComposition`, message: `${d.name}: 팀 구성 규칙은 단체전 부(kind: team)에서만 쓰입니다.` });
    }
    const m = materializeDivision(d, path, { placeholders: true, lotSeed: opts.lotSeed, tournamentRules: draft.rules });
    issues.push(...m.issues);
    if (m.stages.length > 0 && m.issues.every(x => x.severity !== 'error' || x.code === 'stage_rules_unknown')) {
      const upTo = rankingUpToOf(d, draft.rules);
      for (const fi of validateFlow(m.stages, { rankingUpTo: upTo })) {
        issues.push({
          severity: fi.severity, code: 'flow', path: `${path}.format`, flowIssue: fi,
          message: `${d.name} 흐름 ${fi.stageId}${fi.slotKey ? `/${fi.slotKey}` : ''}: ${fi.code}${fi.params ? ` ${JSON.stringify(fi.params)}` : ''}`,
          params: { stageId: fi.stageId, code: fi.code },
        });
      }
    }
    materialized.push(m);
  });
  // 일정 설정
  const s = draft.schedule;
  if (s) {
    s.days.forEach((day, di) => {
      const bad = !DATE_RE.test(day.date) || !TIME_RE.test(day.start) || !TIME_RE.test(day.end) || minutesOf(day.end) <= minutesOf(day.start);
      if (bad) issues.push({ severity: 'error', code: 'schedule_invalid', path: `schedule.days.${di}`, message: `일정 ${di + 1}일째: 날짜 YYYY-MM-DD, 시작·마감 HH:MM(마감이 시작보다 늦게)이어야 합니다.`, params: { day: di + 1 } });
      day.breaks.forEach((b, bi) => {
        if (!TIME_RE.test(b.start) || !TIME_RE.test(b.end)) issues.push({ severity: 'error', code: 'schedule_invalid', path: `schedule.days.${di}.breaks.${bi}`, message: `일정 ${di + 1}일째 휴식 ${bi + 1}: 시작·끝은 HH:MM입니다.`, params: { day: di + 1 } });
      });
    });
    const parsed = scheduleConfigOf({}, [], { stored: draftScheduleConfig(s) });
    if (s.days.length > 0 && parsed.days.length !== s.days.length && !issues.some(x => x.code === 'schedule_invalid')) {
      issues.push({ severity: 'error', code: 'schedule_invalid', path: 'schedule.days', message: '일정 날짜 중 읽을 수 없는 날(겹치는 날짜, 마감이 시작보다 이른 날)이 있습니다.', params: { day: 0 } });
    }
    if (s.tables < 1) issues.push({ severity: 'warning', code: 'schedule_tables_missing', path: 'schedule.tables', message: '테이블(코트) 수가 없어 일정 모의 배정을 하지 않습니다.' });
  }
  // 출처·신뢰도
  for (const f of keyFields(draft)) {
    const c = citationFor(draft, f);
    if (!c) issues.push({ severity: 'warning', code: 'citation_missing', path: f, message: `${f}: 요강 출처가 없습니다.`, params: { field: f } });
    else if (c.confidence < 0.5) issues.push({ severity: 'warning', code: 'low_confidence', path: f, message: `${f}: 확신이 낮습니다 (${Math.round(c.confidence * 100)}%).`, params: { field: f, confidence: Math.round(c.confidence * 100) } });
  }
  // 모호점·지원하지 않는 조건
  draft.ambiguities.forEach((a, ai) => {
    const ok = a.question && a.options.length >= 2 && a.options.some(o => o.id === a.defaultOptionId) && new Set(a.options.map(o => o.id)).size === a.options.length;
    if (!ok) issues.push({ severity: 'error', code: 'ambiguity_invalid', path: `ambiguities.${ai}`, message: `모호점 ${ai + 1}: 질문, 서로 다른 선택지 2개 이상, 기본 선택지(defaultOptionId)가 필요합니다.` });
    for (const o of a.options) {
      let applied: TournamentDraft | null = draft;
      for (const st of o.set) {
        const next: TournamentDraft | null = applied ? setDraftPath(applied, st.path, st.value) : null;
        if (next === null) issues.push({ severity: 'error', code: 'ambiguity_invalid', path: `ambiguities.${ai}`, message: `모호점 ${ai + 1} 선택지 ${o.id}: 경로 ${st.path}는 쓸 수 없습니다 (tournament/rules/divisions/schedule 아래).`, params: { path: st.path } });
        applied = next;
      }
      // 선택지가 쓰는 규칙 값도 해석기가 받아들여야 한다 (고르는 순간 깨지지 않게)
      if (applied && o.set.some(st => /^(rules|divisions\.\d+\.(rules|stageRules))(\.|$)/.test(st.path))) {
        const layers: Array<[CompetitionRulesInput, string]> = [[applied.rules, 'rules'], ...applied.divisions.flatMap((d, i): Array<[CompetitionRulesInput, string]> => [[d.rules, `divisions.${i}.rules`], ...Object.entries(d.stageRules).map(([k, r]): [CompetitionRulesInput, string] => [r, `divisions.${i}.stageRules.${k}`])])];
        for (const [layer, lp] of layers) {
          for (const x of rulesLayerIssues(layer, lp)) issues.push({ ...x, path: `ambiguities.${ai}`, message: `모호점 ${ai + 1} 선택지 ${o.id}: ${x.message}` });
        }
      }
    }
  });
  draft.unsupported.forEach((u, ui) => {
    if (!u.quote || !u.why) issues.push({ severity: 'error', code: 'unsupported_invalid', path: `unsupported.${ui}`, message: `지원하지 않는 조건 ${ui + 1}: 원문(quote)과 이유(why)가 필요합니다.` });
  });
  return { issues, divisions: materialized };
}

export const hasDraftErrors = (issues: readonly DraftIssue[]): boolean => issues.some(i => i.severity === 'error');

// ===================== 대회 문서 =====================

/** 대회 type: 모든 부가 단체면 team, 아니면 individual */
export function draftTournamentType(draft: TournamentDraft): 'individual' | 'team' {
  return draft.divisions.length > 0 && draft.divisions.every(d => d.kind === 'team') ? 'team' : 'individual';
}

/** 기본값이 아닌 참가 조건 (단일 부여도 부 노드로 저장해야 버려지지 않는다) */
function hasEligibility(d: DraftDivision): boolean {
  const e = d.eligibility;
  return e.gender !== 'any' || e.classes.length > 0 || e.minAge > 0 || e.maxAge > 0 || !!e.note;
}

/**
 * 부 노드(divisions/{key})로 저장하는가: 부가 여럿이거나, 하나뿐이어도 참가 조건·성별 보조 순위가 있으면
 * (기존 대회 모양에는 그 자리가 없어 조용히 버려진다).
 */
export function draftUsesDivisionNodes(draft: TournamentDraft): boolean {
  if (draft.divisions.length > 1) return true;
  const d = draft.divisions[0];
  return !!d && (d.genderSubRanking || hasEligibility(d));
}

function divisionScoped(d: DraftDivision, m: MaterializedDivision): Data {
  const hasGroups = m.groupSizes.length > 0 && m.qualifyingId;
  const knockoutFirst = d.format.kind === 'knockout';
  return {
    stages: m.stored,
    formatType: d.format.kind === 'league' ? 'round_robin' : knockoutFirst ? 'single_elimination' : 'group_knockout',
    ...(hasGroups && d.format.kind !== 'league' ? { qualifyingConfig: { format: 'group_round_robin', groupCount: m.groupSizes.length, groupSizes: [...m.groupSizes] } } : {}),
  };
}

/**
 * 초안 → 새 대회 문서 (tournaments/{tid}). 부가 하나면(참가 조건·성별 보조 순위 없음) 기존 대회 모양(부 노드 없음),
 * 아니면 divisions/{key} (draftUsesDivisionNodes).
 * 참가자·조 구성원·첫 토너먼트 자리는 비어 있다: 참가자 등록 → 조 추첨(draw_groups, 조 인원 = qualifyingConfig.groupSizes) / 시드 추첨.
 */
export function draftToTournamentDoc(draft: TournamentDraft, opts: { now: number }): Data {
  // 저장할 단계는 자리 채움 없이 (조·첫 토너먼트 자리는 참가자 등록 뒤 추첨으로 채운다)
  const v = { divisions: draft.divisions.map((d, i) => materializeDivision(d, `divisions.${i}`, { tournamentRules: draft.rules })) };
  const type = draftTournamentType(draft);
  const multi = draftUsesDivisionNodes(draft);
  const doc: Data = {
    name: draft.tournament.name,
    date: draft.tournament.date || new Date(opts.now).toISOString().slice(0, 10),
    ...(draft.tournament.endDate ? { endDate: draft.tournament.endDate } : {}),
    ...(draft.tournament.venue ? { venue: draft.tournament.venue } : {}),
    type,
    format: 'group_league',
    status: 'draft',
    createdAt: opts.now,
    updatedAt: opts.now,
    createdFrom: 'rulebook',
  };
  if (draft.schedule) {
    doc.scheduleConfig = draftScheduleConfig(draft.schedule);
    const dates = draft.schedule.days.map(x => x.date).filter(x => DATE_RE.test(x));
    if (dates.length > 0) doc.scheduleDates = [...new Set(dates)].sort();
  }
  if (!multi) {
    const d = draft.divisions[0];
    const m = v.divisions[0];
    const rules = d ? mergeRulesLayers(draft.rules, d.rules) : draft.rules;
    if (Object.keys(rules).length > 0) doc.rules = rules;
    if (d && m) {
      Object.assign(doc, divisionScoped(d, m));
      doc.type = d.kind === 'team' ? 'team' : 'individual';
    }
    return stripUndefined(doc);
  }
  if (Object.keys(draft.rules).length > 0) doc.rules = draft.rules;
  const divisions: Record<string, Data> = {};
  draft.divisions.forEach((d, i) => {
    const m = v.divisions[i];
    divisions[d.key] = {
      name: d.name,
      kind: d.kind,
      eligibility: { ...d.eligibility, classes: [...d.eligibility.classes] },
      order: i,
      createdAt: opts.now,
      ...(Object.keys(d.rules).length > 0 ? { rules: d.rules } : {}),
      ...(d.genderSubRanking ? { subRankings: { gender: true } } : {}),
      ...divisionScoped(d, m),
    };
  });
  doc.divisions = divisions;
  doc.formatType = 'manual';
  return stripUndefined(doc);
}

function stripUndefined<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** 대회에 이미 있는 값 중 초안 적용으로 바꾸지 않는 필드 */
const KEEP_FIELDS = new Set(['name', 'date', 'endDate', 'venue', 'status', 'createdAt', 'ownerUid', 'isTest']);
/** 초안 적용 때 지우는(새로 쓰는) 구조 필드 */
const STRUCTURE_FIELDS = [
  'stages', 'divisions', 'rules', 'scheduleConfig', 'scheduleDates', 'formatType', 'format', 'type', 'qualifyingConfig', 'finalsConfig',
  'rankingMatchConfig', 'seeds', 'currentStageId', 'drawSeed', 'placeOverrides', 'dnp', 'flowGenerated', 'flowOverrides', 'scoringRules',
  'gameConfig', 'teamMatchSettings', 'createdFrom',
  // 위저드·챗봇의 옛 규칙 필드: 남으면 규칙 해석기(legacyTournamentLayer)·무작위 팀 구성이 초안 대신 이 값을 쓴다
  'teamRules', 'tiebreakerRules', 'matchRules', 'templateId', 'randomTeamDraw',
];

/**
 * 기존 대회(초안 상태, 경기 없음)에 초안을 적용하는 다중 경로 쓰기 (tournaments/{tid}/ 기준 상대 경로 → 값, null = 지움).
 * 이름·날짜·주인 표시는 그대로 둔다.
 */
export function draftApplyUpdates(draft: TournamentDraft, opts: { now: number }): Record<string, unknown> {
  const doc = draftToTournamentDoc(draft, opts);
  const out: Record<string, unknown> = {};
  for (const k of STRUCTURE_FIELDS) out[k] = null;
  for (const [k, v] of Object.entries(doc)) if (!KEEP_FIELDS.has(k)) out[k] = v;
  out.updatedAt = opts.now;
  return out;
}

// ===================== 학습 자료 =====================

/** 원래 초안 → 확정 초안의 바뀐 값 (관리자 수정). 출처·모호점·지원하지 않는 조건은 비교하지 않는다 */
export function draftCorrections(original: TournamentDraft, final: TournamentDraft): Array<{ path: string; from: unknown; to: unknown }> {
  const pick = (d: TournamentDraft) => ({ tournament: d.tournament, rules: d.rules, divisions: d.divisions, schedule: d.schedule });
  const a: Array<[string[], unknown]> = [];
  const b: Array<[string[], unknown]> = [];
  const flat = (v: unknown, p: string[], out: Array<[string[], unknown]>) => {
    if (Array.isArray(v) && v.length > 0 && v.some(x => isObject(x) || Array.isArray(x))) v.forEach((x, i) => flat(x, [...p, String(i)], out));
    else if (isObject(v) && Object.keys(v).length > 0) for (const [k, x] of Object.entries(v)) flat(x, [...p, k], out);
    else out.push([p, v]);
  };
  flat(pick(original), [], a);
  flat(pick(final), [], b);
  const am = new Map(a.map(([p, v]) => [p.join('.'), v]));
  const bm = new Map(b.map(([p, v]) => [p.join('.'), v]));
  const out: Array<{ path: string; from: unknown; to: unknown }> = [];
  for (const k of new Set([...am.keys(), ...bm.keys()])) {
    const x = am.get(k);
    const y = bm.get(k);
    if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ path: k, from: x ?? null, to: y ?? null });
  }
  return out.sort((p, q) => (p.path < q.path ? -1 : p.path > q.path ? 1 : 0));
}

// ===================== 요약 (서버·챗봇 문장. 화면은 i18n으로 따로 만든다) =====================

/** 부의 유효 규칙 (대회 → 부 층). 단계 규칙은 단계마다 다르므로 넣지 않는다 */
export function divisionRules(draft: TournamentDraft, d: DraftDivision) {
  return resolveCompetitionRules({ type: d.kind === 'team' ? 'team' : 'individual', rules: mergeRulesLayers(draft.rules, d.rules) });
}

/** 저장될 단계로 흐름 단계 목록 (요약·설명용: 조 이름이 보이게 예선 조를 넣는다) */
export function divisionFlowStages(m: MaterializedDivision): FlowStage[] {
  return flowStagesOf({ stages: m.stored });
}
