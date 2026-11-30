/**
 * 요강 해석 저장소 (서버만, DB 규칙 ruleLibrary: 클라이언트 읽기·쓰기 금지).
 * - ruleLibrary/pending/{id}: 해석 직후 (요청한 사람 uid, 요강 해시, 핵심 어구, 모델 초안). 적용하면 지우고, 하루 지나면 지운다.
 * - ruleLibrary/interpretations/{id}: 관리자가 확정한 해석 (익명: uid·대회 이름·날짜 없음) → 다음 해석의 예시.
 * 올린 요강 파일·글자는 저장하지 않는다(해시만).
 */
import { parseDraft, type TournamentDraft } from "../shared/rules/rulebookDraft";
import type { LibraryEntry } from "./rulebook-library";

export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const LIBRARY_LIMIT = 200;

export interface PendingInterpretation {
  uid: string;
  textHash: string;
  keyPhrases: string[];
  draft: TournamentDraft;
  model: string;
  createdAt: number;
}

export interface RulebookStore {
  savePending(p: PendingInterpretation): Promise<string>;
  loadPending(id: string): Promise<PendingInterpretation | null>;
  removePending(id: string): Promise<void>;
  prunePending(now: number): Promise<void>;
  loadLibrary(): Promise<LibraryEntry[]>;
  saveInterpretation(e: LibraryEntry): Promise<void>;
}

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** DB에 쓸 모양: undefined 값을 뺀다 (Firebase는 undefined가 있으면 쓰기를 거부한다) */
export const toDbValue = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * DB에서 읽은 대기 기록 → 초안 모양을 되살린다. DB는 빈 배열·객체(ambiguities: [], stageRules: {} …)와 null 값을 저장하지 않아
 * 그대로 쓰면 검증·모의 실행이 빈 값에서 깨진다.
 */
export function normalizePending(raw: unknown): PendingInterpretation | null {
  if (typeof raw !== "object" || raw === null) return null;
  const p = raw as Partial<PendingInterpretation>;
  return {
    uid: typeof p.uid === "string" ? p.uid : "",
    textHash: typeof p.textHash === "string" ? p.textHash : "",
    keyPhrases: Array.isArray(p.keyPhrases) ? p.keyPhrases.filter((x): x is string => typeof x === "string") : [],
    draft: parseDraft(p.draft).draft,
    model: typeof p.model === "string" ? p.model : "",
    createdAt: typeof p.createdAt === "number" ? p.createdAt : 0,
  };
}

/** DB에서 읽은 확정 해석 → 모양 되살리기 (빈 수정 목록·빈 배열이 빠져 있다) */
export function normalizeLibraryEntry(raw: unknown): LibraryEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const e = raw as Partial<LibraryEntry>;
  const corrections = Array.isArray(e.corrections) ? e.corrections : typeof e.corrections === "object" && e.corrections ? Object.values(e.corrections) : [];
  return {
    textHash: typeof e.textHash === "string" ? e.textHash : "",
    keyPhrases: Array.isArray(e.keyPhrases) ? e.keyPhrases.filter((x): x is string => typeof x === "string") : [],
    draft: parseDraft(e.draft).draft,
    corrections: corrections.filter((c): c is LibraryEntry["corrections"][number] => typeof c === "object" && c !== null && typeof (c as { path?: unknown }).path === "string")
      .map(c => ({ path: c.path, from: c.from ?? null, to: c.to ?? null })),
    createdAt: typeof e.createdAt === "number" ? e.createdAt : 0,
  };
}

/** Firebase 저장소. db는 처음 쓸 때 불러온다(이 파일을 쓰는 챗봇 확인 모듈이 Firebase 초기화 없이 테스트되게) */
export function firebaseRulebookStore(): RulebookStore {
  const dbOf = async () => (await import("../db-helpers")).db;
  return {
    async savePending(p) {
      const db = await dbOf();
      const ref = db.ref("ruleLibrary/pending").push();
      await ref.set(toDbValue(p));
      return ref.key as string;
    },
    async loadPending(id) {
      const db = await dbOf();
      if (!ID_RE.test(id)) return null;
      const snap = await db.ref(`ruleLibrary/pending/${id}`).once("value");
      return snap.exists() ? normalizePending(snap.val()) : null;
    },
    async removePending(id) {
      const db = await dbOf();
      if (ID_RE.test(id)) await db.ref(`ruleLibrary/pending/${id}`).remove();
    },
    async prunePending(now) {
      const db = await dbOf();
      const snap = await db.ref("ruleLibrary/pending").once("value");
      if (!snap.exists()) return;
      const old = Object.entries(snap.val() as Record<string, { createdAt?: number }>).filter(([, v]) => !v || typeof v.createdAt !== "number" || now - v.createdAt > PENDING_TTL_MS);
      if (old.length > 0) await db.ref("ruleLibrary/pending").update(Object.fromEntries(old.map(([k]) => [k, null])));
    },
    async loadLibrary() {
      const db = await dbOf();
      const snap = await db.ref("ruleLibrary/interpretations").orderByKey().limitToLast(LIBRARY_LIMIT).once("value");
      return snap.exists() ? Object.values(snap.val() as Record<string, unknown>).map(normalizeLibraryEntry).filter((x): x is LibraryEntry => x !== null) : [];
    },
    async saveInterpretation(e) {
      const db = await dbOf();
      await db.ref("ruleLibrary/interpretations").push(toDbValue(e));
    },
  };
}

/** 테스트용 메모리 저장소 */
export function memoryRulebookStore(): RulebookStore & { pending: Map<string, PendingInterpretation>; library: LibraryEntry[] } {
  const pending = new Map<string, PendingInterpretation>();
  const library: LibraryEntry[] = [];
  let n = 0;
  return {
    pending, library,
    async savePending(p) { const id = `p${++n}`; pending.set(id, JSON.parse(JSON.stringify(p))); return id; },
    async loadPending(id) { return pending.get(id) ?? null; },
    async removePending(id) { pending.delete(id); },
    async prunePending(now) { for (const [k, v] of pending) if (now - v.createdAt > PENDING_TTL_MS) pending.delete(k); },
    async loadLibrary() { return library.slice(-LIBRARY_LIMIT); },
    async saveInterpretation(e) { library.push(JSON.parse(JSON.stringify(e))); },
  };
}

/** 읽기 전용 저장소 (챗봇 확인 미리보기: Getter로 읽는다) */
export function getterRulebookStore(get: (path: string) => Promise<unknown>): RulebookStore {
  const ro = async () => { throw new Error("읽기 전용 저장소"); };
  return {
    async loadPending(id) { return ID_RE.test(id) ? normalizePending(await get(`ruleLibrary/pending/${id}`)) : null; },
    async loadLibrary() { return []; },
    savePending: ro, removePending: ro, prunePending: async () => undefined, saveInterpretation: ro,
  };
}
