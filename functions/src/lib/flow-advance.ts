/**
 * 다단계 흐름 자동 진행 (M1a): 경기 결과로 다음 단계 조/토너먼트가 풀리면 경기를 만든다.
 *
 * - 진출 트리거(triggers/advance-on-match-result.ts)가 경기 완료/결과 변경 때 부른다.
 * - 관리자 화면과 챗봇(generate_next_stage)도 같은 계획 함수(shared/rules/flowGenerate planReadyFlowGenerations)를 쓴다.
 * - 같은 목적지를 두 번 만들지 않는다: 생성 표시(tournaments/{tid}/flowGenerated/{stageId}/{destKey})를
 *   트랜잭션으로 먼저 잡은 쪽만 쓴다(동시에 두 조가 끝나도 한 번만).
 * - 대회 autoAdvance === false면 자동으로 만들지 않는다(관리자가 직접 만든다).
 *
 * Firebase에 의존하지 않는다. 저장소는 호출부가 넘긴다(테스트는 메모리 구현).
 */
import { isTeamType } from "../shared/rules/competitionRules";
import { usesFlow, type FlowTournamentLike } from "../shared/rules/progression";
import { planReadyFlowGenerations, type FlowGenerationPlan } from "../shared/rules/flowGenerate";
import type { MatchLike } from "../shared/rules/standings";
import { divisionNode, divisionOfStageId, divisionView, hasDivisionNodes, listDivisions, matchesOfDivision } from "../shared/rules/divisions";

type Data = Record<string, unknown>;

export interface FlowStore {
  getTournament(): Promise<Data | null>;
  getMatches(): Promise<Record<string, Data>>;
  getTeams(): Promise<Record<string, { memberIds?: string[]; memberNames?: string[]; coachName?: string }>>;
  /** 생성 표시를 잡는다. 이미 있으면 false. */
  claim(stageId: string, destKey: string, now: number): Promise<boolean>;
  /** 표시를 되돌린다 (쓰기 실패 시) */
  release(stageId: string, destKey: string): Promise<void>;
  writeMatches(entries: Array<{ key: string; match: Data }>): Promise<void>;
  makeKey(): string;
}

export interface FlowAdvanceReport {
  skipped?: "not_flow" | "opt_out" | "nothing_ready";
  generated: Array<{ stageId: string; destinationKey: string; matchCount: number; summary: string }>;
  lostClaims: string[];
}

/**
 * 부(M1d)가 있는 대회는 부마다 따로 푼다(부의 단계·경기·규칙·참가자만). opts.divisionId면 그 부만,
 * opts.stageId면 그 단계가 있는 부만.
 */
export async function generateReadyFlowStages(
  store: FlowStore,
  tid: string,
  now: number,
  opts: { stageId?: string; divisionId?: string; respectOptOut: boolean },
): Promise<FlowAdvanceReport> {
  const report: FlowAdvanceReport = { generated: [], lostClaims: [] };
  const raw = await store.getTournament();
  if (!raw) return { ...report, skipped: "not_flow" };
  const multi = hasDivisionNodes(raw);
  const stageDivision = multi && opts.stageId ? divisionOfStageId(raw, opts.stageId) : null;
  const dids: Array<string | null> = !multi ? [null]
    // 없는 부 ID(지운 부·잘못된 값)면 모든 부를 본다 (첫 부로 잘못 풀지 않게)
    : opts.divisionId && divisionNode(raw, opts.divisionId) ? [opts.divisionId]
      : stageDivision ? [stageDivision]
        : listDivisions(raw).map(d => d.id);
  const views = dids.map(did => ({ did, tour: did ? divisionView(raw, did) : raw })).filter(v => usesFlow(v.tour));
  if (views.length === 0) return { ...report, skipped: "not_flow" };
  if (opts.respectOptOut && raw.autoAdvance === false) return { ...report, skipped: "opt_out" };
  const all = await store.getMatches();
  const allMatches: MatchLike[] = Object.entries(all).map(([id, m]) => ({ id, ...m }));
  const needTeams = views.some(v => isTeamType(v.tour.type));
  const teams = needTeams ? await store.getTeams() : {};
  const plans: FlowGenerationPlan[] = [];
  for (const v of views) {
    const matches = v.did ? matchesOfDivision(raw, allMatches, v.did) : allMatches;
    const r = planReadyFlowGenerations(tid, v.tour as FlowTournamentLike, matches, { makeKey: () => store.makeKey(), now, teams: isTeamType(v.tour.type) ? teams : {} }, { stageId: opts.stageId });
    plans.push(...r.plans);
  }
  if (plans.length === 0) return { ...report, skipped: "nothing_ready" };
  for (const plan of plans) await commitPlan(store, plan, now, report);
  return report;
}

async function commitPlan(store: FlowStore, plan: FlowGenerationPlan, now: number, report: FlowAdvanceReport): Promise<void> {
  const claimed = await store.claim(plan.stageId, plan.destinationKey, now);
  if (!claimed) { report.lostClaims.push(`${plan.stageId}/${plan.destinationKey}`); return; }
  try {
    await store.writeMatches(plan.matches);
  } catch (e) {
    await store.release(plan.stageId, plan.destinationKey);
    throw e;
  }
  report.generated.push({ stageId: plan.stageId, destinationKey: plan.destinationKey, matchCount: plan.matches.length, summary: plan.summary });
}

/** 트리거용: 경기 하나가 완료됐거나 결과가 바뀌었을 때만 본다 */
export function flowCheckNeeded(before: Data | null, after: Data | null): boolean {
  return after?.status === "completed" && (before?.status !== "completed" || JSON.stringify(before?.winnerId) !== JSON.stringify(after?.winnerId) || JSON.stringify(before?.sets) !== JSON.stringify(after?.sets));
}
