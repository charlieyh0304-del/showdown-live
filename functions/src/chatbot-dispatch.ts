/**
 * 챗봇 도구 실행 관문 (M0i). 모델이 부르는 모든 도구는 여기를 지난다(워크플로 도구 안의 내부 호출은 지나지 않는다).
 *
 * 1. 읽기 도구 → 바로 실행.
 * 2. 쓰기 도구 중 확인이 필요한 호출(chatbot-confirm.ts) → confirmToken이 없으면 실행하지 않고 미리보기 + 토큰을 돌려준다.
 *    confirmToken이 있으면 같은 관리자·같은 도구·같은 인자인지 확인하고(한 번만) 실행한다.
 * 3. 쓰기 도구 실행 결과는 감사 기록(auditLog/{tid})에 남긴다.
 * 0. 먼저 부(division) 인자를 정한다(chatbot-divisions.ts): 부가 여러 개인데 정하지 않으면 실행하지 않고 묻게 한다.
 * 관리자 화면의 '적용'/'취소' 버튼은 applyConfirmed/cancelConfirmed로 모델 없이 저장된 인자를 그대로 실행·취소한다.
 * Firebase 연결은 DispatchDeps로 주입한다(chatbot-firebase-deps.ts, 테스트는 메모리).
 * T1 공개 테스트: ctx.tester가 있으면 맨 먼저 테스터 관문(chatbot-tester.ts: 내 대회·내 코트·심판만, 대회 수 한도,
 * 전역 설정 잠금)을 지난다. 도구는 부른 사람(actor)과 함께 실행해 새 대회·코트·심판에 주인 표시가 붙는다.
 */
import {
  auditEntry, auditTournamentId, consumeConfirmation, CONSUME_MESSAGES, isWriteTool, issueConfirmation, withoutToken,
  type AuditEntry, type ConfirmStore,
} from "./chatbot-safety";
import { confirmationFor, type Getter } from "./chatbot-confirm";
import { resolveToolDivision } from "./chatbot-divisions";
import { testerToolGate, type TesterContext } from "./chatbot-tester";
import type { Actor } from "./shared/rules/testMode";

type Data = Record<string, unknown>;

export interface DispatchDeps {
  /** actor: 부른 사람 (핸들러가 새 대회·명부에 주인 표시를 붙이고 테스터 명부로 좁힌다, lib/actor.ts) */
  execute(name: string, input: Data, actor?: Actor): Promise<string>;
  confirmStore: ConfirmStore;
  audit(tid: string, entry: AuditEntry): Promise<void>;
  get: Getter;
  now(): number;
}

export interface PendingConfirmation {
  token: string;
  tool: string;
  preview: string;
  expiresAt: number;
}

export interface DispatchResult {
  result: string;
  pending?: PendingConfirmation;
}

export interface DispatchContext {
  uid: string | null;
  /** 공개 테스트 테스터 (없으면 관리자·심판·관람자 — 지금까지와 같다) */
  tester?: TesterContext;
}

const actorOf = (ctx: DispatchContext): Actor | undefined => (ctx.uid ? { uid: ctx.uid, tester: !!ctx.tester } : undefined);

async function runWrite(name: string, input: Data, uid: string, deps: DispatchDeps, confirmed: boolean, actor: Actor): Promise<string> {
  const clean = withoutToken(input);
  const result = await deps.execute(name, clean, actor);
  try {
    await deps.audit(auditTournamentId(clean, result), auditEntry({ uid, tool: name, input: clean, result, now: deps.now(), confirmed }));
  } catch {
    // 감사 기록 실패가 이미 끝난 쓰기를 실패로 보이게 하지 않는다 (chatbot.ts가 로그를 남긴다)
  }
  return result;
}

export async function dispatchTool(name: string, rawInput: Data, ctx: DispatchContext, deps: DispatchDeps): Promise<DispatchResult> {
  // T1: 테스터는 자기 대회·명부만 (읽기 도구 포함, 부 관문보다 먼저)
  if (ctx.tester) {
    if (!ctx.uid) return { result: JSON.stringify({ error: "로그인한 테스터만 쓸 수 있습니다.", code: "unauthenticated" }) };
    const tg = await testerToolGate(name, rawInput, ctx.uid, deps.get, ctx.tester);
    if (!tg.ok) return { result: JSON.stringify({ error: tg.error, code: tg.code }) };
  }
  // 부(M1d): divisionId를 정한다(이름 → ID, 하나뿐이면 채움, 여럿인데 없으면 묻기). 확인 토큰 해시도 정한 인자로.
  const gate = await resolveToolDivision(name, rawInput, deps.get);
  if (!gate.ok) return { result: gate.result };
  const input = gate.input;
  if (!isWriteTool(name)) return { result: await deps.execute(name, input, actorOf(ctx)) };
  if (!ctx.uid) return { result: JSON.stringify({ error: "로그인한 관리자만 바꿀 수 있습니다.", code: "unauthenticated" }) };
  const token = typeof input.confirmToken === "string" ? input.confirmToken : "";
  const clean = withoutToken(input);
  if (token) {
    const c = await consumeConfirmation(deps.confirmStore, token, { uid: ctx.uid, now: deps.now(), tool: name, input: clean });
    if (!c.ok) return { result: JSON.stringify({ error: CONSUME_MESSAGES[c.code], code: `confirm_${c.code}` }) };
    return { result: await runWrite(name, clean, ctx.uid, deps, true, actorOf(ctx)!) };
  }
  const need = await confirmationFor(name, clean, deps.get);
  if (need) {
    const issued = await issueConfirmation(deps.confirmStore, { uid: ctx.uid, tool: name, input: clean, preview: need.preview, now: deps.now() });
    return {
      result: JSON.stringify({
        needsConfirmation: true,
        preview: need.preview,
        confirmToken: issued.token,
        expiresInMinutes: 10,
        instruction: "아직 바꾸지 않았습니다. 이 미리보기를 사용자에게 그대로 보여 주고 적용할지 물은 뒤 응답을 끝내세요(이번 응답 안에서는 적용할 수 없습니다). 사용자가 다음 메시지에서 적용하라고 하면 apply_pending_confirmation(confirmToken)을 부르세요. 화면의 '적용' 버튼으로도 적용됩니다.",
      }),
      pending: { token: issued.token, tool: name, preview: need.preview, expiresAt: issued.expiresAt },
    };
  }
  return { result: await runWrite(name, clean, ctx.uid, deps, false, actorOf(ctx)!) };
}

/** 화면 '적용' 버튼: 저장된 도구·인자를 그대로 실행 */
export async function applyConfirmed(token: string, uid: string | null, deps: DispatchDeps, tester?: TesterContext): Promise<{ ok: boolean; tool?: string; preview?: string; result: string }> {
  if (!uid) return { ok: false, result: JSON.stringify({ error: "로그인한 관리자만 적용할 수 있습니다.", code: "unauthenticated" }) };
  const c = await consumeConfirmation(deps.confirmStore, token, { uid, now: deps.now() });
  if (!c.ok) return { ok: false, result: JSON.stringify({ error: CONSUME_MESSAGES[c.code], code: `confirm_${c.code}` }) };
  // T1: 미리보기 뒤에 바뀐 것이 없는지 실행 직전에 테스터 관문을 다시 본다 (토큰은 이미 썼다)
  if (tester) {
    const tg = await testerToolGate(c.record.tool, c.record.input, uid, deps.get, tester);
    if (!tg.ok) return { ok: false, tool: c.record.tool, result: JSON.stringify({ error: tg.error, code: tg.code }) };
  }
  const result = await runWrite(c.record.tool, c.record.input, uid, deps, true, { uid, tester: !!tester });
  return { ok: true, tool: c.record.tool, preview: c.record.preview, result };
}

/** 화면 '취소' 버튼: 토큰을 지운다(주인만) */
export async function cancelConfirmed(token: string, uid: string | null, deps: DispatchDeps): Promise<boolean> {
  if (!uid || !/^[0-9a-f]{32}$/.test(token)) return false;
  const rec = await deps.confirmStore.get(token);
  if (!rec || rec.uid !== uid) return false;
  await deps.confirmStore.remove(token);
  return true;
}
