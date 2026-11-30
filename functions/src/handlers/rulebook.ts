/**
 * 요강으로 대회 만들기 (M-AI1): 해석(runRulebookInterpretation)과 적용(applyRulebookDraft).
 * 화면(HTTP 함수 rulebook)과 챗봇 도구(interpret_rulebook, apply_rulebook_draft)가 같은 함수를 쓴다.
 * 적용은 관리자가 확인한 뒤에만(화면: 확인 버튼, 챗봇: 미리보기 → 확인 토큰, M0i).
 */
import { db } from "../db-helpers";
import { currentTesterScope, ownerStampForTournament } from "../lib/actor";
import { DocExtractError, extractDocument, MAX_UPLOAD_BYTES, type Extracted } from "../lib/doc-extract";
import { interpretRulebook, MAX_RULEBOOK_CHARS, type RulebookModelClient } from "../lib/rulebook-interpret";
import { anonymizeDraft, examplesPrompt, keyPhrases, pickExamples, textHash } from "../lib/rulebook-library";
import { firebaseRulebookStore, type RulebookStore } from "../lib/rulebook-store";
import { draftToolSummary } from "../lib/rulebook-summary";
import {
  draftApplyUpdates, draftCorrections, draftToTournamentDoc, draftTournamentType, hasDraftErrors, parseDraft, validateDraft,
  type TournamentDraft,
} from "../shared/rules/rulebookDraft";
import { dryRunDraft } from "../shared/rules/rulebookDryRun";
import { prepareRulebookApply, type ApplyInput } from "../lib/rulebook-apply-plan";

export { applyRulebookPreview, prepareRulebookApply, type ApplyInput } from "../lib/rulebook-apply-plan";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export interface InterpretDeps {
  client: RulebookModelClient;
  models: readonly string[];
  effort: "low" | "medium" | "high";
  store: RulebookStore;
  now(): number;
}

export interface RulebookFileInput { name?: unknown; data?: unknown }

/** 올린 파일(base64) → 글자 또는 PDF. 파일은 저장하지 않는다 */
export function extractUpload(file: RulebookFileInput): Extracted {
  const data = str(file.data);
  if (!data) throw new DocExtractError("empty", "파일 내용이 없습니다.");
  // base64 길이로 먼저 거른다 (디코드 전에 큰 요청을 막는다)
  if (data.length > Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 8) throw new DocExtractError("too_large", `파일이 너무 큽니다(최대 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB).`);
  return extractDocument(Buffer.from(data, "base64"), str(file.name));
}

const FAILURE_TEXT: Record<NonNullable<Awaited<ReturnType<typeof interpretRulebook>>["failure"]>, string> = {
  refusal: "AI가 이 요강을 처리하지 못했습니다. 쇼다운 부분만 다시 붙여 넣어 주세요.",
  no_draft: "AI가 초안을 만들지 못했습니다. 다시 시도해 주세요.",
  truncated: "요강이 길어 AI 답이 중간에 끊겼습니다. 쇼다운 부분만 붙여 넣어 다시 시도해 주세요.",
};

/**
 * 요강 해석: 글자(또는 파일) → 앞 해석 예시 → 모델 초안 → 검증(자가 수정 1회) → 모의 실행 → 대기 기록.
 */
export async function runRulebookInterpretation(deps: InterpretDeps, input: { text?: unknown; file?: RulebookFileInput | null; uid: string }): Promise<Data> {
  let text = str(input.text);
  let pdfBase64 = "";
  let extraction: Data = { kind: "text", chars: text.length, warnings: [] };
  const fileName = input.file ? str(input.file.name).slice(0, 200) : "";
  if (input.file) {
    try {
      const ex = extractUpload(input.file);
      if (ex.kind === "pdf") pdfBase64 = ex.pdfBase64 ?? "";
      else text = ex.text ?? "";
      extraction = { kind: ex.kind, chars: text.length, warnings: ex.warnings };
    } catch (e) {
      if (e instanceof DocExtractError) return { error: e.message, code: `file_${e.code}` };
      throw e;
    }
  }
  if (!text && !pdfBase64) return { error: "요강 글자가 없습니다. 파일을 올리거나 요강을 붙여 넣어 주세요.", code: "empty" };
  if (text.length > MAX_RULEBOOK_CHARS) return { error: `요강이 너무 깁니다(${text.length}자, 최대 ${MAX_RULEBOOK_CHARS}자). 쇼다운 부분만 붙여 넣어 주세요.`, code: "too_long" };
  const phrases = keyPhrases(text);
  let examples = "";
  let exampleCount = 0;
  try {
    const picked = phrases.length > 0 ? pickExamples(await deps.store.loadLibrary(), phrases) : [];
    examples = examplesPrompt(picked);
    exampleCount = picked.length;
  } catch {
    // 예시를 못 읽어도 해석은 한다
  }
  const seed = `rb-${deps.now().toString(36)}`;
  const r = await interpretRulebook(deps.client, { ...(text ? { text } : {}), ...(pdfBase64 ? { pdfBase64 } : {}), fileName, examples, models: deps.models, effort: deps.effort, seed });
  let interpretationId = "";
  if (r.draft) {
    await deps.store.prunePending(deps.now()).catch(() => undefined);
    interpretationId = await deps.store.savePending({
      uid: input.uid, textHash: textHash(text || pdfBase64), keyPhrases: phrases, draft: r.draft, model: r.model, createdAt: deps.now(),
    });
  }
  return {
    success: r.ok,
    ...(r.failure ? { error: FAILURE_TEXT[r.failure], code: r.failure } : {}),
    interpretationId, draft: r.draft, issues: r.issues, dryRun: r.dryRun, repaired: r.repaired, model: r.model, seed,
    extraction, examplesUsed: exampleCount,
  };
}

// ===================== 적용 =====================

const isObj = (v: unknown): v is Data => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): number => (Array.isArray(v) ? v.filter(Boolean).length : isObj(v) ? Object.keys(v).length : 0);

/** 단계 목록(배열 또는 객체)에 조 추첨으로 채운 구성원이 있는가 */
function hasDrawnGroups(stages: unknown): boolean {
  const list = Array.isArray(stages) ? stages : isObj(stages) ? Object.values(stages) : [];
  return list.some(s => isObj(s) && (Array.isArray(s.groups) ? s.groups : isObj(s.groups) ? Object.values(s.groups) : [])
    .some(g => isObj(g) && (count(g.playerIds) > 0 || count(g.teamIds) > 0)));
}

/**
 * 기존 대회에 적용할 수 있는가: 초안 상태이고 경기가 없고, 적용으로 사라질 참가자 배정이 없다.
 * 적용은 부·단계를 새로 쓰므로 부 참가자 목록(divisions/{key}/entries)·조 추첨 결과·시드가 지워진다 → 그런 대회는 막는다.
 * 등록한 참가자(tournamentPlayers·teams)는 남지만, 대회 종류(개인/단체)가 바뀌면 쓸 수 없게 되므로 그때도 막는다.
 */
export async function existingTargetIssue(tid: string, draft?: TournamentDraft): Promise<Data | null> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tid)) return { error: "대회 ID가 올바르지 않습니다.", code: "not_found" };
  const t = await db.ref(`tournaments/${tid}`).once("value");
  if (!t.exists()) return { error: "대회를 찾을 수 없습니다.", code: "not_found" };
  const tv = t.val() as Data;
  const status = str(tv.status);
  if (status && status !== "draft") return { error: "이미 시작한 대회에는 요강 초안을 적용할 수 없습니다(초안 상태 대회만).", code: "not_draft" };
  const m = await db.ref(`matches/${tid}`).once("value");
  if (m.exists() && Object.keys(m.val() as Data).length > 0) return { error: "경기가 이미 있는 대회에는 적용할 수 없습니다. 경기를 지우거나 새 대회로 만드세요.", code: "has_matches" };
  const divs = isObj(tv.divisions) ? Object.values(tv.divisions).filter(isObj) : [];
  if (divs.some(d => count(d.entries) > 0)) {
    return { error: "부에 참가자를 배정한 대회입니다. 적용하면 부 배정이 지워지므로 적용할 수 없습니다. 새 대회로 만들거나 부 배정을 먼저 지우세요.", code: "has_division_entries" };
  }
  if (hasDrawnGroups(tv.stages) || divs.some(d => hasDrawnGroups(d.stages)) || count(tv.seeds) > 0 || divs.some(d => count(d.seeds) > 0)) {
    return { error: "조 추첨·시드를 마친 대회입니다. 적용하면 추첨 결과가 지워지므로 적용할 수 없습니다. 새 대회로 만들거나 추첨을 먼저 지우세요.", code: "has_draw" };
  }
  if (draft) {
    const before = str(tv.type) === "team" ? "team" : "individual";
    if (before !== draftTournamentType(draft)) {
      const [players, teams] = await Promise.all([db.ref(`tournamentPlayers/${tid}`).once("value"), db.ref(`teams/${tid}`).once("value")]);
      if (count(players.val()) > 0 || count(teams.val()) > 0) {
        return { error: "등록한 참가자가 있는 대회의 종류(개인전/단체전)를 바꾸게 됩니다. 새 대회로 만들거나 참가자를 먼저 지우세요.", code: "type_mismatch" };
      }
    }
  }
  return null;
}

/** 다음에 할 일 (참가자 등록 → 조 추첨·시드) */
export function nextSteps(draft: TournamentDraft): string[] {
  const out: string[] = [];
  const v = validateDraft(draft);
  draft.divisions.forEach((d, i) => {
    const m = v.divisions[i];
    const who = d.kind === "team" ? "팀" : "선수";
    if (d.format.kind === "knockout") out.push(`${d.name}: ${who} ${m.entrants}${d.kind === "team" ? "팀" : "명"}을 등록하고 '단계 흐름' 탭에서 시드 추첨으로 대진을 채우세요.`);
    else if (m.groupSizes.length > 1) out.push(`${d.name}: ${who}을 등록하고 조 추첨(조 ${m.groupSizes.length}개, 인원 ${m.groupSizes.join(",")})을 하세요.`);
    else out.push(`${d.name}: ${who}을 등록하고 리그 대진을 만드세요.`);
  });
  if (draft.schedule && draft.schedule.tables > 0) out.push(`일정: 테이블(코트) ${draft.schedule.tables}개를 등록한 뒤 일정 탭에서 자동 배정하세요.`);
  return out;
}

/**
 * 적용: 새 대회를 만들거나(주인 표시는 실행한 사람) 기존 초안 대회의 구조를 바꾸고, 확정 해석을 라이브러리에 익명으로 저장한다.
 */
export async function applyRulebookDraft(input: ApplyInput, ctx: { uid: string | null; store?: RulebookStore; now?: number }): Promise<Data> {
  const store = ctx.store ?? firebaseRulebookStore();
  const now = ctx.now ?? Date.now();
  const prep = await prepareRulebookApply(input, ctx.uid, store);
  if (!prep.ok) return prep.result;
  const { draft, pendingId, pending } = prep.prepared;
  const tid = str(input.tournamentId);
  let tournamentId = tid;
  if (tid) {
    const issue = await existingTargetIssue(tid, draft);
    if (issue) return issue;
    // 테스터는 자기 대회에만 (챗봇 관문·HTTP 함수가 먼저 막는다. 여기서도 한 번 더)
    const scope = currentTesterScope();
    if (scope) {
      const owner = (await db.ref(`tournaments/${tid}/ownerUid`).once("value")).val();
      if (owner !== scope) return { error: "내가 만든 대회에만 적용할 수 있습니다.", code: "tester_not_owner" };
    }
    await db.ref(`tournaments/${tid}`).update(draftApplyUpdates(draft, { now }));
  } else {
    const ref = db.ref("tournaments").push();
    await ref.set({ ...draftToTournamentDoc(draft, { now }), ...ownerStampForTournament() });
    tournamentId = ref.key as string;
  }
  // 학습 고리: 확정 해석(익명) + 관리자 수정 목록. 관리자 해석만 (공개 테스트 사용자가 보낸 초안은 다음 관리자 해석의 예시로 쓰지 않는다)
  if (pending) {
    try {
      if (!currentTesterScope()) {
        await store.saveInterpretation({
          textHash: pending.textHash, keyPhrases: pending.keyPhrases, draft: anonymizeDraft(draft),
          corrections: draftCorrections(parseDraft(pending.draft).draft, draft), createdAt: now,
        });
      }
      await store.removePending(pendingId);
    } catch {
      // 학습 기록 실패가 이미 만든 대회를 실패로 보이게 하지 않는다
    }
  }
  return {
    success: true, tournamentId, created: !tid,
    message: `${tid ? "기존 대회에 요강 초안을 적용했습니다" : `대회 "${draft.tournament.name}"를 만들었습니다`} (부 ${draft.divisions.length}개).`,
    nextSteps: nextSteps(draft),
  };
}

// ===================== 챗봇 도구 =====================

/** interpret_rulebook: 글자를 해석하거나(새 해석) 화면에서 해석한 기록(interpretationId)을 요약한다 */
export async function interpretRulebookTool(input: Data, deps: InterpretDeps & { uid: string | null }): Promise<string> {
  const id = str(input.interpretationId);
  if (id) {
    const p = await deps.store.loadPending(id);
    if (!p || (deps.uid && p.uid !== deps.uid)) return JSON.stringify({ error: "해석 기록이 없거나 시간이 지났습니다.", code: "interpretation_not_found" });
    // 저장된 초안은 DB가 빈 배열·객체를 지우므로 다시 읽어 모양을 맞춘다
    const parsed = parseDraft(p.draft);
    const v = validateDraft(parsed.draft);
    const issues = [...parsed.issues, ...v.issues];
    const dry = hasDraftErrors(issues) ? null : dryRunDraft(parsed.draft, { seed: `chat-${id}` });
    return JSON.stringify({ success: true, interpretationId: id, ...draftToolSummary(parsed.draft, issues, dry) });
  }
  if (!str(input.text)) return JSON.stringify({ error: "요강 글자(text)나 화면에서 만든 interpretationId가 필요합니다. 파일은 관리자 화면 '요강으로 대회 만들기'에서 올리세요.", code: "invalid_input" });
  if (!deps.uid) return JSON.stringify({ error: "로그인한 관리자만 쓸 수 있습니다.", code: "unauthenticated" });
  const r = await runRulebookInterpretation(deps, { text: input.text, uid: deps.uid });
  if (!r.draft) return JSON.stringify({ error: r.error ?? "해석 실패", code: r.code ?? "no_draft" });
  return JSON.stringify({
    success: r.success, interpretationId: r.interpretationId, repaired: r.repaired,
    ...draftToolSummary(r.draft as TournamentDraft, r.issues as never, r.dryRun as never),
    instruction: "요약·모호점(기본 선택)·지원하지 않는 조건을 사용자에게 쉬운 말로 알리고, 적용하려면 apply_rulebook_draft(interpretationId, choices)를 부르세요. 적용 전 미리보기·확인이 필요합니다.",
  });
}

