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

export async function generateReadyFlowStages(
  store: FlowStore,
  tid: string,
  now: number,
  opts: { stageId?: string; respectOptOut: boolean },
): Promise<FlowAdvanceReport> {
  const report: FlowAdvanceReport = { generated: [], lostClaims: [] };
  const tour = await store.getTournament();
  if (!tour || !usesFlow(tour)) return { ...report, skipped: "not_flow" };
  if (opts.respectOptOut && tour.autoAdvance === false) return { ...report, skipped: "opt_out" };
  const all = await store.getMatches();
  const matches: MatchLike[] = Object.entries(all).map(([id, m]) => ({ id, ...m }));
  const teams = isTeamType(tour.type) ? await store.getTeams() : {};
  const { plans } = planReadyFlowGenerations(tid, tour as FlowTournamentLike, matches, { makeKey: () => store.makeKey(), now, teams }, { stageId: opts.stageId });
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
