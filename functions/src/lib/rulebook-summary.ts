/**
 * 요강 초안 쉬운 말 요약 (서버·챗봇 한국어. 화면은 i18n으로 같은 함수 describeFlow를 쓴다).
 */
import { describeFlow } from "../shared/rules/progression";
import {
  divisionFlowStages, divisionRules, materializeDivision, type DraftIssue, type TournamentDraft,
} from "../shared/rules/rulebookDraft";
import type { DryRunReport } from "../shared/rules/rulebookDryRun";

const KIND = { individual: "개인전", team: "단체전" } as const;
const GENDER = { any: "성별 제한 없음", male: "남자", female: "여자" } as const;

export function draftSummaryLines(draft: TournamentDraft): string[] {
  const out: string[] = [];
  const t = draft.tournament;
  out.push(`대회: ${t.name || "(이름 없음)"}${t.date ? ` · ${t.date}${t.endDate && t.endDate !== t.date ? `~${t.endDate}` : ""}` : ""}${t.venue ? ` · ${t.venue}` : ""}`);
  draft.divisions.forEach((d, i) => {
    const r = divisionRules(draft, d);
    const s = d.kind === "team" ? r.scoring.team : r.scoring.individual;
    const round = r.roundScoring ? (d.kind === "team" ? r.roundScoring.team : r.roundScoring.individual) : undefined;
    const m = materializeDivision(d, `divisions.${i}`, { tournamentRules: draft.rules });
    out.push(`[${d.name}] ${KIND[d.kind]} · ${GENDER[d.eligibility.gender]}${d.eligibility.classes.length ? ` · ${d.eligibility.classes.join("/")}` : ""} · ${m.entrants}${d.kind === "team" ? "팀" : "명"}${m.groupSizes.length > 1 ? ` (조 인원 ${m.groupSizes.join(",")})` : ""}`);
    out.push(`  경기: ${s.winScore}점 ${s.maxSets}세트(${s.setsToWin}선승)${round?.maxSets ? `, ${r.roundScoring!.fromRound}강부터 ${round.maxSets}세트` : ""} · 동률: ${r.tiebreak.criteria.join(" → ")} · 순위: ${r.finalRanking.rankingUpTo > 0 ? `1~${r.finalRanking.rankingUpTo}위` : "전원"}`);
    if (d.kind === "team") out.push(`  팀 구성: ${r.teamComposition.rosterMin}~${r.teamComposition.rosterMax}명${r.teamComposition.lineupMixedGender ? ", 코트 위 혼성" : ""}${r.teamComposition.composition ? `, 시각장애 ${r.teamComposition.composition.visuallyImpaired} + 비장애 ${r.teamComposition.composition.sighted}` : ""}`);
    if (m.stages.length > 0) for (const line of describeFlow(divisionFlowStages(m), undefined, undefined, { rankingUpTo: r.finalRanking.rankingUpTo, outOfRange: r.finalRanking.outOfRange })) out.push(`  ${line}`);
  });
  if (draft.schedule) out.push(`일정: ${draft.schedule.days.map(x => `${x.date} ${x.start}~${x.end}`).join(", ") || "날짜 없음"} · 테이블 ${draft.schedule.tables}개 · 기본 ${draft.schedule.defaultMinutes.individual}분`);
  return out;
}

export function dryRunLines(r: DryRunReport | null): string[] {
  if (!r) return ["모의 실행: 초안 오류 때문에 하지 않았습니다."];
  const out = r.divisions.map(d => `모의 실행 [${d.name}] ${d.matches}경기, 순위 ${d.placed}명${d.unranked ? `, 순위 없음 ${d.unranked}명(범위 밖)` : ""}${d.problems.length ? ` — 문제: ${d.problems.map(p => p.code).join(", ")}` : " — 문제 없음"}`);
  if (r.schedule) out.push(`일정 모의 배정: ${r.schedule.scheduled}/${r.schedule.totalMatches}경기, ${r.schedule.daysUsed}일 사용, 마지막 경기 끝 ${r.schedule.lastEnd}${r.schedule.unscheduled ? `, 못 놓은 경기 ${r.schedule.unscheduled}` : ""}`);
  else out.push("일정 모의 배정: 일정 또는 테이블 수가 없어 하지 않았습니다.");
  return out;
}

/** 챗봇 도구 결과용 짧은 요약 */
export function draftToolSummary(draft: TournamentDraft, issues: readonly DraftIssue[], dryRun: DryRunReport | null): Record<string, unknown> {
  return {
    summary: draftSummaryLines(draft).join("\n"),
    dryRun: dryRunLines(dryRun).join("\n"),
    errors: issues.filter(i => i.severity === "error").map(i => i.message).slice(0, 20),
    warnings: issues.filter(i => i.severity === "warning" && i.code !== "citation_missing").map(i => i.message).slice(0, 20),
    uncitedFields: issues.filter(i => i.code === "citation_missing").length,
    ambiguities: draft.ambiguities.map(a => ({ id: a.id, question: a.question, options: a.options.map(o => ({ id: o.id, label: o.label })), default: a.defaultOptionId, quote: a.quote })),
    unsupported: draft.unsupported.map(u => ({ quote: u.quote, why: u.why, workaround: u.workaround })),
  };
}
