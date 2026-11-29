/**
 * 순위 규칙을 쉬운 문장으로 (관전 화면 '조별 순위' 설명). 문장은 항상 대회의 유효 규칙
 * (resolveCompetitionRules 결과)에서 만들고, 고정 문구를 쓰지 않는다.
 */
import { HEAD_TO_HEAD_CRITERIA, type CompetitionRules, type MatchKind, type ScoringRuleSet } from '@shared/rules/competitionRules';
import { timeLimitOf } from '@shared/rules/timeLimit';

export type Translate = (key: string, opts?: Record<string, unknown>) => string;

const K = 'spectator.rules';

export interface RulesSentenceOptions {
  /** 조별 예선이 있으면 진출 인원도 설명한다 */
  hasGroups?: boolean;
  /** 부전승 점수(11:0 등)를 계산할 경기 종류 */
  kind?: MatchKind;
}

/**
 * 승점 문장: "이기면 1점, 지면 0점" (+ 무승부·부전승·부전패·쌍방 불참이 다르면 덧붙임).
 * 세트 스코어별(by_sets): "완승 4점, 결정 세트까지 가서 이기면 3점 …", 세트당(per_set): "이긴 세트마다 1점".
 */
function pointsSentence(r: CompetitionRules, t: Translate): string {
  const sp = r.standingsPoints;
  const parts: string[] = [];
  if (sp.system === 'per_set') {
    parts.push(t(`${K}.pointsPerSet`, { n: sp.perSet }));
    if (sp.win !== 0) parts.push(t(`${K}.pointsWinBonus`, { n: sp.win }));
    if (sp.loss !== 0) parts.push(t(`${K}.pointsLossBonus`, { n: sp.loss }));
  } else if (sp.system === 'by_sets') {
    parts.push(
      t(`${K}.pointsWinClean`, { n: sp.win }),
      t(`${K}.pointsWinDecider`, { n: sp.winDecider }),
      t(`${K}.pointsLossDecider`, { n: sp.lossDecider }),
      t(`${K}.pointsLossClean`, { n: sp.loss }),
    );
    for (const [score, n] of Object.entries(sp.bySetScore ?? {})) {
      const [a, b] = score.split('-');
      parts.push(t(`${K}.pointsSetScore`, { a, b, n }));
    }
  } else {
    parts.push(t(`${K}.pointsWin`, { n: sp.win }), t(`${K}.pointsLoss`, { n: sp.loss }));
  }
  if (sp.draw !== 0) parts.push(t(`${K}.pointsDraw`, { n: sp.draw }));
  const plainWin = sp.system === 'match' ? sp.win : null;
  const plainLoss = sp.system === 'match' ? sp.loss : null;
  if (sp.walkoverWin !== plainWin) parts.push(t(`${K}.pointsWalkoverWin`, { n: sp.walkoverWin }));
  if (sp.forfeitLoss !== plainLoss) parts.push(t(`${K}.pointsForfeitLoss`, { n: sp.forfeitLoss }));
  if (sp.doubleForfeit !== 0) parts.push(t(`${K}.pointsDoubleForfeit`, { n: sp.doubleForfeit }));
  return t(`${K}.points`, { list: parts.join(t(`${K}.listSep`)) });
}

/** 승점 문장만 (대회 만들기 미리보기 요약 등). 승점 체계(match·by_sets·per_set)를 모두 설명한다. */
export function describePointsRules(rules: CompetitionRules, t: Translate): string {
  return pointsSentence(rules, t);
}

function walkoverSentence(r: CompetitionRules, t: Translate, kind: MatchKind): string {
  const w = r.walkover;
  if (!w.countInStandings) return t(`${K}.walkoverExcluded`);
  const score = w.setScore ?? r.scoring[kind].winScore;
  return t(`${K}.walkoverCounted`, { score: `${score}:0` });
}

function tiebreakSentence(r: CompetitionRules, t: Translate): string {
  // 승점은 1차 기준이므로 '같으면' 다음 기준부터 나열한다
  const criteria = r.tiebreak.criteria.filter((c, i) => !(i === 0 && c === 'points'));
  const unresolved = t(`${K}.unresolved.${r.tiebreak.unresolved}`);
  if (criteria.length === 0) return t(`${K}.tiebreakNone`, { unresolved });
  const list = criteria.map(c => t(`${K}.criteria.${c}`)).join(t(`${K}.orderSep`));
  const first = r.tiebreak.criteria[0] === 'points' ? t(`${K}.tiebreakLeadPoints`) : t(`${K}.tiebreakLead`);
  const usesH2h = criteria.some(c => HEAD_TO_HEAD_CRITERIA.includes(c));
  const h2h = usesH2h && r.tiebreak.headToHeadMode === 'recursive' ? t(`${K}.headToHeadRecursive`) : '';
  const age = criteria.some(c => c === 'age_younger' || c === 'age_older') ? t(`${K}.ageNote`) : '';
  return [t(`${K}.tiebreak`, { lead: first, list, unresolved }), h2h, age].filter(Boolean).join(' ');
}

function qualificationSentence(r: CompetitionRules, t: Translate): string {
  const q = r.qualification;
  if (q.perGroup <= 0) return '';
  const base = t(`${K}.qualify`, { n: q.perGroup });
  return q.wildcards > 0 ? `${base} ${t(`${K}.wildcards`, { n: q.wildcards })}` : base;
}

/** 순위 규칙 설명 문장들 (한 문단) */
export function describeStandingsRules(rules: CompetitionRules, t: Translate, opts: RulesSentenceOptions = {}): string {
  const kind = opts.kind ?? 'individual';
  return [
    pointsSentence(rules, t),
    walkoverSentence(rules, t, kind),
    tiebreakSentence(rules, t),
    opts.hasGroups ? qualificationSentence(rules, t) : '',
  ].filter(Boolean).join(' ');
}

/** 시간 제한 문장 (없으면 빈 문자열). 시간이 끝났을 때의 처리(timeExpiryMode)를 그대로 읽어 준다. */
function timeSentence(s: ScoringRuleSet, t: Translate): string {
  const cfg = timeLimitOf(s);
  if (!cfg.enabled) return '';
  const min = Math.round(cfg.limitMs / 60_000);
  const head = t(cfg.unit === 'per_set' ? `${K}.timePerSet` : `${K}.timePerMatch`, { min });
  const how = cfg.unit === 'per_set' ? t(`${K}.timeMode.per_set`) : t(`${K}.timeMode.${cfg.expiryMode}`);
  return `${head} ${how} ${t(`${K}.golden.${cfg.goldenGoalMode}`)}`;
}

/**
 * 경기 규칙 문장 (관전 '순위' 규칙 설명 뒤): 세트 수·목표 점수, 시간 제한과 시간이 끝났을 때의 처리, 기권 처리.
 * 모두 그 범위의 유효 규칙에서 만든다.
 */
export function describeMatchRules(rules: CompetitionRules, t: Translate, kind: MatchKind = 'individual'): string {
  const s = rules.scoring[kind];
  const sets = s.maxSets <= 1 ? t(`${K}.matchSingle`, { score: s.winScore }) : t(`${K}.matchSets`, { score: s.winScore, max: s.maxSets, win: s.setsToWin });
  return [sets, timeSentence(s, t), t(`${K}.retirement.${rules.retirement.mode}`)].filter(Boolean).join(' ');
}
