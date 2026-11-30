/**
 * 요강 해석 검토 화면의 순수 논리 (M-AI1): 관리자 수정·모호점 선택 → 현재 초안, 부마다 쉬운 말 요약(describeFlow·규칙 문장),
 * 출처, 검증 문제·모의 실행 문장. 서버와 같은 순수 함수(shared/rules/rulebookDraft·rulebookDryRun)로 화면에서 바로 다시 계산한다.
 */
import { describeFlowText, issueText as flowIssueText, type Translate } from '@shared/utils/flowText';
import { describeMatchRules, describeStandingsRules } from '@spectator/utils/rulesSentence';
import {
  applyAmbiguityChoices,
  citationFor,
  divisionFlowStages,
  divisionRules,
  hasDraftErrors,
  setDraftPath,
  validateDraft,
  type DraftCitation,
  type DraftIssue,
  type TournamentDraft,
} from '@shared/rules/rulebookDraft';
import { dryRunDraft, FATAL_DRY_RUN_PROBLEMS, type DryRunProblem, type DryRunReport } from '@shared/rules/rulebookDryRun';

const K = 'admin.rulebook';

export interface RulebookEdits {
  name?: string;
  date?: string;
  endDate?: string;
  /** 부 번호 → 이름 */
  divisionNames?: Record<number, string>;
}

/** 관리자 수정을 원래 초안에 얹는다 (모호점 선택 전 초안: 서버에 보내는 draft) */
export function editedDraft(original: TournamentDraft, edits: RulebookEdits): TournamentDraft {
  let d: TournamentDraft = original;
  const set = (path: string, v: unknown) => { d = setDraftPath(d, path, v) ?? d; };
  if (edits.name !== undefined) set('tournament.name', edits.name.trim());
  if (edits.date !== undefined) set('tournament.date', edits.date);
  if (edits.endDate !== undefined) set('tournament.endDate', edits.endDate);
  for (const [i, name] of Object.entries(edits.divisionNames ?? {})) if (d.divisions[Number(i)]) set(`divisions.${i}.name`, name.trim());
  return d;
}

/** 적용될 초안 = 원래 초안 + 관리자 수정 + 모호점 선택 */
export function currentDraft(original: TournamentDraft, edits: RulebookEdits, choices: Readonly<Record<string, string>>): { draft: TournamentDraft; issues: DraftIssue[] } {
  return applyAmbiguityChoices(editedDraft(original, edits), choices);
}

export interface DivisionReview {
  index: number;
  name: string;
  meta: string;
  groups: string;
  flow: string[];
  match: string;
  standings: string;
  ranking: string;
  team: string;
  citation: DraftCitation | null;
  formatCitation: DraftCitation | null;
  rulesCitation: DraftCitation | null;
}

export interface Review {
  draft: TournamentDraft;
  errors: DraftIssue[];
  warnings: DraftIssue[];
  divisions: DivisionReview[];
  dryRun: DryRunReport | null;
  /** 적용 가능 (오류 없음 + 모의 실행에 막는 문제 없음. 일정에 못 놓은 경기는 나중에 고칠 수 있어 막지 않는다) */
  canApply: boolean;
}

export function buildReview(original: TournamentDraft, edits: RulebookEdits, choices: Readonly<Record<string, string>>, t: Translate, seed = 'review'): Review {
  const cur = currentDraft(original, edits, choices);
  const draft = cur.draft;
  const v = validateDraft(draft, { lotSeed: seed });
  const issues = [...cur.issues, ...v.issues];
  const errors = issues.filter(i => i.severity === 'error');
  const warnings = issues.filter(i => i.severity === 'warning');
  const divisions: DivisionReview[] = draft.divisions.map((d, i) => {
    const m = v.divisions[i];
    const r = divisionRules(draft, d);
    const kind = d.kind === 'team' ? 'team' : 'individual';
    const sizes = m?.groupSizes ?? [];
    const tc = r.teamComposition;
    return {
      index: i,
      name: d.name,
      meta: [
        t(`${K}.review.divisionMeta`, {
          kind: t(d.kind === 'team' ? 'admin.divisions.kindTeam' : 'admin.divisions.kindIndividual'),
          gender: t(`admin.divisions.gender.${d.eligibility.gender}`),
          count: m?.entrants ?? d.expectedEntrants,
          unit: t(d.kind === 'team' ? `${K}.review.unitTeams` : `${K}.review.unitPeople`),
        }),
        d.eligibility.classes.length > 0 ? t(`${K}.review.classes`, { classes: d.eligibility.classes.join('/') }) : '',
        d.eligibility.note,
      ].filter(Boolean).join(' · '),
      groups: sizes.length > 1 ? t(`${K}.review.groupSizes`, { groups: sizes.length, sizes: sizes.join(', ') }) : '',
      flow: m && m.stages.length > 0 && !hasDraftErrors(m.issues)
        ? describeFlowText(divisionFlowStages(m), t, undefined, { rankingUpTo: r.finalRanking.rankingUpTo, outOfRange: r.finalRanking.outOfRange })
        : [],
      match: describeMatchRules(r, t, kind),
      standings: describeStandingsRules(r, t, { hasGroups: sizes.length > 1, kind }),
      ranking: r.finalRanking.rankingUpTo > 0
        ? t(`${K}.review.rankingUpTo`, { upTo: r.finalRanking.rankingUpTo, policy: t(`common.stageFlow.text.outOfRangePolicy.${r.finalRanking.outOfRange}`) })
        : t(`${K}.review.rankingAll`),
      team: d.kind === 'team'
        ? [t(`${K}.review.teamText`, { min: tc.rosterMin, max: tc.rosterMax }), tc.lineupMixedGender ? t(`${K}.review.teamMixed`) : '', tc.composition ? t(`${K}.review.teamComposition`, { vi: tc.composition.visuallyImpaired, si: tc.composition.sighted }) : ''].filter(Boolean).join(', ')
        : '',
      citation: citationFor(draft, `divisions.${i}`),
      formatCitation: citationFor(draft, `divisions.${i}.format`),
      rulesCitation: citationFor(draft, `divisions.${i}.rules`) ?? citationFor(draft, 'rules'),
    };
  });
  const dryRun = errors.length === 0 ? dryRunDraft(draft, { seed }) : null;
  const blocking = dryRun ? [...dryRun.problems, ...dryRun.divisions.flatMap(d => d.problems)].some(p => FATAL_DRY_RUN_PROBLEMS.has(p.code) && p.code !== 'schedule_unscheduled') : true;
  return { draft, errors, warnings, divisions, dryRun, canApply: errors.length === 0 && !blocking };
}

/** 출처 문장 */
export function citationText(c: DraftCitation | null, t: Translate): string {
  return c ? t(`${K}.review.source`, { quote: c.quote, location: c.location, confidence: Math.round(c.confidence * 100) }) : t(`${K}.review.noSource`);
}

/** 검증 문제 문장 (흐름 문제는 단계 편집기와 같은 문장) */
export function issueLabel(issue: DraftIssue, draft: TournamentDraft, t: Translate): string {
  if (issue.code === 'flow' && issue.flowIssue) {
    const di = Number(/^divisions\.(\d+)/.exec(issue.path)?.[1] ?? -1);
    const v = validateDraft(draft);
    const m = v.divisions[di];
    const text = flowIssueText(issue.flowIssue, m ? m.stages : [], t);
    return draft.divisions[di] ? t(`${K}.issues.at`, { where: draft.divisions[di].name, message: text }) : text;
  }
  const msg = t(`${K}.issue.${issue.code}`, issue.params ?? {});
  const di = /^divisions\.(\d+)/.exec(issue.path);
  const where = di && draft.divisions[Number(di[1])] ? draft.divisions[Number(di[1])].name : '';
  return where ? t(`${K}.issues.at`, { where, message: msg }) : msg;
}

export function dryRunProblemText(p: DryRunProblem, t: Translate): string {
  return t(`${K}.dryRun.problem.${p.code}`, p.params ?? {});
}

/** 서버 오류 응답 → 화면 문장 */
export function apiErrorText(body: { error?: unknown; code?: unknown; limit?: unknown }, t: Translate): string {
  const code = typeof body.code === 'string' ? body.code : '';
  if (code === 'tester_daily_limit') return t('common.testMode.chatbotDailyLimit', { limit: typeof body.limit === 'number' ? body.limit : '' });
  if (code === 'test_global_daily_limit') return t('common.testMode.chatbotGlobalLimit');
  const known = ['file_too_large', 'file_empty', 'file_encrypted', 'file_unsupported', 'file_corrupt', 'too_long', 'empty', 'refusal', 'no_draft', 'truncated', 'has_division_entries', 'has_draw', 'type_mismatch'];
  if (known.includes(code)) return t(`${K}.error.${code}`);
  return t(`${K}.error.generic`, { message: typeof body.error === 'string' ? body.error : '' });
}

/** 파일 크기 상한 (서버 doc-extract와 같다) */
export const MAX_RULEBOOK_FILE_BYTES = 10 * 1024 * 1024;

/** 다음에 할 일 (참가자 등록 → 조 추첨·시드 → 일정) */
export function nextStepTexts(draft: TournamentDraft, t: Translate): string[] {
  const v = validateDraft(draft);
  const out = draft.divisions.map((d, i) => {
    const m = v.divisions[i];
    const who = t(`${K}.next.who.${d.kind === 'team' ? 'team' : 'individual'}`);
    if (d.format.kind === 'knockout') return t(`${K}.next.knockout`, { name: d.name, who, count: m?.entrants ?? d.expectedEntrants });
    if (m && m.groupSizes.length > 1) return t(`${K}.next.groups`, { name: d.name, who, groups: m.groupSizes.length, sizes: m.groupSizes.join(', ') });
    return t(`${K}.next.league`, { name: d.name, who });
  });
  if (draft.schedule && draft.schedule.tables > 0) out.push(t(`${K}.next.tables`, { count: draft.schedule.tables }));
  if (draft.unsupported.length > 0) out.push(t(`${K}.next.unsupported`, { count: draft.unsupported.length }));
  return out;
}
