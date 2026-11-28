/**
 * 단체전 선수 교체의 순수 로직 (M0h). 심판 훅(useTeamMatchScoring)이 쓰고, Firebase·React 없이 테스트한다.
 *
 * 규칙(shared/rules/teamComposition TeamCompositionRules, 기본 IBSA):
 * - 팀당 경기마다 substitutionsPerMatch번(기본 1). 레거시 경기의 team1SubUsed=true는 1회 사용으로 센다.
 * - 사유: technical_medical이면 기술·의료 사유만, any면 작전 교체도. 앱은 랠리 상태를 따로 기록하지 않으므로
 *   사유를 반드시 고르게 한다(타임아웃·사이드 체인지·랠리 사이에 하는 교체라는 확인을 겸한다).
 * - 교체 후에도 코트 위 구성(혼성·정확한 구성)이 맞아야 한다.
 * - 교체 선수는 빠진 선수의 서브 자리를 이어받는다(substituteKeepsSlot). 아니면 맨 뒤로 들어가고 나머지가 당겨진다.
 * - 빠진 선수는 다시 들어오지 못한다(replacedMayReturn false).
 * - 교체할 수 없는데 부상이면 경기 포기(기권)를 제안한다(noSubstituteInjury 'retirement').
 */
import type { SubstitutionRecord } from '@shared/types';
import {
  validateOnCourt,
  type CompositionIssue,
  type RosterEntry,
  type TeamCompositionRules,
} from '@shared/rules/teamComposition';

export type SubstitutionReason = 'technical' | 'medical' | 'tactical';

export function substitutionReasonsFor(rules: Pick<TeamCompositionRules, 'substitutionReasons'>): SubstitutionReason[] {
  return rules.substitutionReasons === 'any' ? ['technical', 'medical', 'tactical'] : ['technical', 'medical'];
}

export interface SubstitutionContext {
  rules: TeamCompositionRules;
  /** 팀 등록 명단 (성별·등급 포함) */
  roster: ReadonlyArray<RosterEntry>;
  /** 지금 코트 위 선수 (서브 순서) */
  order: ReadonlyArray<string>;
  /** 라인업에 적은 교체 선수. null이면 명단에서 코트 위가 아닌 선수 전원 */
  lineupSubstitutes: ReadonlyArray<string> | null;
  records: ReadonlyArray<SubstitutionRecord>;
  /** 레거시 경기: 교체 기록 없이 team1SubUsed만 있을 때 */
  legacyUsed?: boolean;
  /**
   * 대회가 단체전 규칙을 직접 정하지 않았다(기본 IBSA만): 교체 뒤 구성 오류(혼성·정확한 구성)를 경고로 낮춘다
   * (lineupModel.softenDefaultRuleIssues와 같은 기준).
   */
  softComposition?: boolean;
}

export function substitutionsUsed(records: ReadonlyArray<SubstitutionRecord>, legacyUsed = false): number {
  return records.length > 0 ? records.length : legacyUsed ? 1 : 0;
}

/** 교체로 들어갈 수 있는 선수 */
export function eligibleSubstitutes(ctx: SubstitutionContext): RosterEntry[] {
  const replaced = new Set(ctx.records.map(r => r.outId));
  const pool = ctx.lineupSubstitutes && ctx.lineupSubstitutes.length > 0
    ? ctx.lineupSubstitutes.map(id => ctx.roster.find(r => r.playerId === id) ?? { playerId: id, name: id })
    : ctx.roster;
  return pool.filter(p => !ctx.order.includes(p.playerId) && (ctx.rules.replacedMayReturn || !replaced.has(p.playerId)));
}

export type SubstitutionBlock = 'limitReached' | 'noSubstitute' | 'notAllowed';

/** 지금 교체할 수 없는 이유 (할 수 있으면 null) */
export function substitutionBlock(ctx: SubstitutionContext): SubstitutionBlock | null {
  if (ctx.rules.substitutionsPerMatch <= 0) return 'notAllowed';
  if (substitutionsUsed(ctx.records, ctx.legacyUsed) >= ctx.rules.substitutionsPerMatch) return 'limitReached';
  if (eligibleSubstitutes(ctx).length === 0) return 'noSubstitute';
  return null;
}

/** 그 자리(slot)를 맡을 수 있는 교체 선수가 있는가 (들어간 뒤 코트 위 구성까지 맞아야 한다) */
export function hasValidSubstituteFor(ctx: SubstitutionContext, slot: number): boolean {
  const reason = substitutionReasonsFor(ctx.rules)[0];
  return eligibleSubstitutes(ctx).some(p => planSubstitution(ctx, { slot, inId: p.playerId, reason, set: 1, time: 0, currentIndex: 0 }).ok);
}

/**
 * 교체할 수 없을 때 부상이면 경기 포기를 제안하는가.
 * 교체 자체가 막혔거나(횟수·교체 선수 없음·불가), 빠질 자리(slot)를 골랐는데 어느 교체 선수도
 * 코트 위 구성(예: 혼성)을 맞추지 못하면 제안한다.
 */
export function shouldOfferRetirement(ctx: SubstitutionContext, slot?: number | null): boolean {
  if (ctx.rules.noSubstituteInjury !== 'retirement') return false;
  if (substitutionBlock(ctx) !== null) return true;
  if (slot === null || slot === undefined || !Number.isInteger(slot) || slot < 0 || slot >= ctx.order.length) return false;
  return !hasValidSubstituteFor(ctx, slot);
}

export type SubstitutionPlan =
  | { ok: false; code: SubstitutionBlock | 'invalidSlot' | 'notEligible' | 'reasonRequired' | 'composition'; issues: CompositionIssue[] }
  | {
    ok: true;
    order: string[];
    names: string[];
    record: SubstitutionRecord;
    /** 서브 차례 인덱스 보정 (자리를 이어받지 않을 때 당겨진 만큼) */
    currentIndex: number;
    /** 확인을 받고 진행할 경고 (성별·등급을 몰라 검사하지 못함) */
    warnings: CompositionIssue[];
  };

/**
 * 교체 계획. slot = 빠질 선수의 서브 자리(0부터), inId = 들어갈 선수.
 * currentIndex = 그 팀의 지금 서브 차례 인덱스.
 */
export function planSubstitution(
  ctx: SubstitutionContext,
  input: { slot: number; inId: string; reason: SubstitutionReason | '' | null; set: number; time: number; currentIndex: number },
): SubstitutionPlan {
  const block = substitutionBlock(ctx);
  if (block) return { ok: false, code: block, issues: [] };
  if (!Number.isInteger(input.slot) || input.slot < 0 || input.slot >= ctx.order.length) return { ok: false, code: 'invalidSlot', issues: [] };
  if (!input.reason || !substitutionReasonsFor(ctx.rules).includes(input.reason)) return { ok: false, code: 'reasonRequired', issues: [] };
  const incoming = eligibleSubstitutes(ctx).find(p => p.playerId === input.inId);
  if (!incoming) return { ok: false, code: 'notEligible', issues: [] };
  const outId = ctx.order[input.slot];
  const nameOf = (id: string) => ctx.roster.find(r => r.playerId === id)?.name || id;

  let order: string[];
  let currentIndex = input.currentIndex;
  if (ctx.rules.substituteKeepsSlot) {
    order = [...ctx.order];
    order[input.slot] = input.inId;
  } else {
    order = ctx.order.filter((_, i) => i !== input.slot);
    order.push(input.inId);
    if (currentIndex > input.slot) currentIndex -= 1;
    if (currentIndex >= order.length) currentIndex = 0;
  }
  const onCourt = order.map(id => ctx.roster.find(r => r.playerId === id) ?? { playerId: id, name: nameOf(id) });
  const issues = validateOnCourt(onCourt, ctx.rules)
    .map(i => (ctx.softComposition && i.severity === 'error' ? { ...i, severity: 'warning' as const } : i));
  const errors = issues.filter(i => i.severity === 'error');
  if (errors.length > 0) return { ok: false, code: 'composition', issues: errors };
  return {
    ok: true,
    order,
    names: order.map(nameOf),
    currentIndex,
    warnings: issues.filter(i => i.severity === 'warning'),
    record: {
      outId,
      outName: nameOf(outId),
      inId: input.inId,
      inName: incoming.name || nameOf(input.inId),
      slot: input.slot,
      reason: input.reason,
      set: input.set,
      time: input.time,
    },
  };
}
