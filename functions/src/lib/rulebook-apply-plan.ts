/**
 * 요강 초안 적용 계획 (M-AI1): 적용할 초안 정하기(모호점 선택)·검증·모의 실행·챗봇 미리보기 문장.
 * DB를 쓰지 않는다 (저장소 주입) — 챗봇 확인 미리보기(chatbot-confirm)와 적용(handlers/rulebook)이 같은 함수를 쓴다.
 */
import type { RulebookStore } from "./rulebook-store";
import { isObject } from "../shared/rules/competitionRules";
import { applyAmbiguityChoices, hasDraftErrors, parseDraft, validateDraft, type TournamentDraft } from "../shared/rules/rulebookDraft";
import { dryRunDraft, FATAL_DRY_RUN_PROBLEMS } from "../shared/rules/rulebookDryRun";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export interface ApplyInput {
  interpretationId?: unknown;
  /** 관리자가 화면에서 고친 초안 (없으면 해석 초안) */
  draft?: unknown;
  /** 모호점 id → 고른 선택지 id */
  choices?: unknown;
  /** 기존 대회(초안 상태, 경기 없음)에 적용 */
  tournamentId?: unknown;
}

export interface PreparedApply {
  draft: TournamentDraft;
  pendingId: string;
  pending: Awaited<ReturnType<RulebookStore["loadPending"]>>;
}

function choicesOf(v: unknown): Record<string, string> {
  if (!isObject(v)) return {};
  return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string").map(([k, x]) => [k, x as string]));
}

/** 적용할 초안 정하기 + 검증·모의 실행 (쓰지 않는다: 챗봇 미리보기도 이것을 쓴다) */
export async function prepareRulebookApply(input: ApplyInput, uid: string | null, store: RulebookStore): Promise<{ ok: true; prepared: PreparedApply } | { ok: false; result: Data }> {
  const pendingId = str(input.interpretationId);
  const pending = pendingId ? await store.loadPending(pendingId) : null;
  if (pendingId && !pending) return { ok: false, result: { error: "해석 기록이 없거나 시간이 지났습니다(24시간). 요강을 다시 해석해 주세요.", code: "interpretation_not_found" } };
  if (pending && uid && pending.uid !== uid) return { ok: false, result: { error: "다른 사람이 해석한 초안입니다.", code: "interpretation_not_owner" } };
  const base = input.draft !== undefined ? input.draft : pending?.draft;
  if (!base) return { ok: false, result: { error: "적용할 초안(interpretationId 또는 draft)이 필요합니다.", code: "invalid_input" } };
  const parsed = parseDraft(base);
  const chosen = applyAmbiguityChoices(parsed.draft, choicesOf(input.choices));
  const v = validateDraft(chosen.draft);
  const issues = [...parsed.issues, ...chosen.issues, ...v.issues];
  if (hasDraftErrors(issues)) {
    return { ok: false, result: { error: `초안에 고칠 오류가 있습니다: ${issues.filter(i => i.severity === "error").map(i => i.message).slice(0, 8).join(" / ")}`, code: "invalid_draft", issues } };
  }
  const dry = dryRunDraft(chosen.draft, { seed: `apply-${pendingId || "draft"}` });
  const fatal = [...dry.problems, ...dry.divisions.flatMap(d => d.problems)].filter(p => FATAL_DRY_RUN_PROBLEMS.has(p.code) && p.code !== "schedule_unscheduled");
  if (fatal.length > 0) return { ok: false, result: { error: `모의 실행에서 문제가 나왔습니다: ${fatal.map(p => p.code).join(", ")}. 형식을 고친 뒤 적용하세요.`, code: "dry_run_failed", dryRun: dry } };
  return { ok: true, prepared: { draft: chosen.draft, pendingId, pending } };
}

/** apply_rulebook_draft 미리보기 문장 (chatbot-confirm) */
export async function applyRulebookPreview(input: Data, uid: string | null, store: RulebookStore): Promise<string | null> {
  const prep = await prepareRulebookApply(input, uid, store);
  if (!prep.ok) return null;
  const d = prep.prepared.draft;
  const tid = str(input.tournamentId);
  const divs = d.divisions.map(x => x.name).join(", ");
  const unsupported = d.unsupported.length > 0 ? ` 자동으로 하지 못하는 조건 ${d.unsupported.length}개는 손으로 처리해야 합니다.` : "";
  return tid
    ? `요강 초안을 기존 대회(${tid})에 적용합니다: 단계·규칙·부(${divs})·일정 설정을 새로 씁니다(이름·날짜·등록한 참가자는 그대로, 부 배정·조 추첨을 한 대회에는 적용하지 않습니다).${unsupported}`
    : `요강 초안으로 새 대회 "${d.tournament.name}"를 만듭니다: 부 ${d.divisions.length}개(${divs}).${unsupported}`;
}
