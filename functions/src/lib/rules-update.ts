/**
 * 챗봇 update_rules 입력 → 규칙 층 다중 경로 쓰기 (M1c). 순수 함수 (Firebase 의존 없음).
 *
 * 승점 체계, 동률 기준(순서 자유, 프리셋), 재적용/계속, 끝까지 같을 때, 경기 포기(기권) 처리, 조 불참(DNP) 처리,
 * 시간 종료 처리(timeExpiryMode), 경기별 점수 규칙("이 경기만 다르게": 결승·3/4위·경기 키)을 대회 전체(rules/…) 또는
 * 스테이지(stages/{키}/rules/…)에 쓴다. 모든 값은 resolveCompetitionRules가 받아들이는지 applyRulesLayer로 확인한다
 * (받아들이지 않는 값은 오류로 돌려준다 — 조용히 기본값으로 두지 않는다).
 */
import {
  applyRulesLayer,
  DEFAULT_COMPETITION_RULES,
  DNP_GROUP_POLICIES,
  isMatchScoringTarget,
  isObject,
  isTeamType,
  POINTS_PRESETS,
  POINTS_SYSTEMS,
  RETIREMENT_MODES,
  resolveCompetitionRules,
  TIEBREAK_CRITERIA,
  TIEBREAK_PRESETS,
  TIME_EXPIRY_MODES,
  type StandingsPoints,
  type TournamentLike,
} from "../shared/rules/competitionRules";

export interface RulesUpdateInput {
  stageId?: unknown;
  pointsPreset?: unknown;
  standingsPoints?: unknown;
  tiebreakPreset?: unknown;
  tiebreakCriteria?: unknown;
  /** 다자 동률이 일부만 갈리면 남은 사람에게 처음부터 다시(true, IBSA) / 다음 기준부터(false) */
  restartForRemaining?: unknown;
  unresolved?: unknown;
  retirementMode?: unknown;
  dnpGroupPolicy?: unknown;
  timeExpiryMode?: unknown;
  /** [{ target: 'final' | 'third_place' | 'key:R2-M1', setsToWin, winScore? }] */
  matchScoring?: unknown;
  /** 지울 경기별 규칙 대상 */
  clearMatchScoring?: unknown;
  /** 그 밖의 모든 항목: 부분 규칙 한 겹 (관리자 '경기 규칙' 편집기와 같은 저장 모양, M0i) */
  rules?: unknown;
}

/** 일반 규칙 패치로 바꿀 수 있는 최상위 항목 (동률 결정은 decide_tie, 프리셋 표시는 편집기 전용) */
export const RULES_PATCH_SECTIONS = [
  "scoring", "roundScoring", "placementScoring", "matchScoring", "standingsPoints", "walkover", "tiebreak", "finalRanking",
  "qualification", "retirement", "dnp", "schedule", "teamComposition", "ibsaSanctioned",
] as const;

const deepEqual = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function leaves(v: unknown, path: string[], out: Array<[string[], unknown]>): void {
  if (isObject(v) && Object.keys(v).length > 0) {
    for (const [k, x] of Object.entries(v)) leaves(x, [...path, k], out);
  } else out.push([path, v]);
}

function at(v: unknown, path: string[]): unknown {
  let cur = v;
  for (const k of path) { if (!isObject(cur)) return undefined; cur = cur[k]; }
  return cur;
}

/**
 * 부분 규칙 한 겹(rules)을 다중 경로 쓰기로. 규칙 해석기(applyRulesLayer)가 값을 그대로 받아들이는지 항목마다 확인한다.
 * 0·null·빈 문자열은 '상위 값 지우기' 표식으로 받는다(해석기가 지우는 항목).
 */
export function rulesPatchUpdate(base: string, patch: unknown): { updates: Record<string, unknown>; summary: string[] } | { error: string } {
  if (!isObject(patch) || Object.keys(patch).length === 0) return { error: "rules는 바꿀 항목만 담은 객체입니다." };
  for (const k of Object.keys(patch)) {
    if (!(RULES_PATCH_SECTIONS as readonly string[]).includes(k)) return { error: `rules에서 바꿀 수 없는 항목: ${k} (가능: ${RULES_PATCH_SECTIONS.join(", ")})` };
  }
  const probe = applyRulesLayer(DEFAULT_COMPETITION_RULES, patch);
  const list: Array<[string[], unknown]> = [];
  leaves(patch, [], list);
  const updates: Record<string, unknown> = {};
  for (const [path, v] of list) {
    if (path.some(k => !/^[A-Za-z0-9_:-]{1,60}$/.test(k))) return { error: `규칙 항목 이름이 올바르지 않습니다: ${path.join(".")}` };
    const clearing = v === null || v === 0 || v === "";
    if (!clearing && !deepEqual(at(probe, path), v)) return { error: `규칙 값 ${path.join(".")} = ${JSON.stringify(v)}을(를) 해석하지 못했습니다. 이름과 값의 형식을 확인하세요.` };
    updates[`${base}/${path.join("/")}`] = v === "" ? null : v;
  }
  return { updates, summary: list.map(([p]) => p.join(".")) };
}

type Result = { updates: Record<string, unknown>; summary: string[] } | { error: string };

const SP_KEYS = ["win", "draw", "loss", "winDecider", "lossDecider", "perSet", "walkoverWin", "forfeitLoss", "doubleForfeit"] as const;

function stageBase(cur: Record<string, unknown>, stageId: unknown): { base: string } | { error: string } {
  if (typeof stageId !== "string" || !stageId) return { base: "rules" };
  const raw = cur.stages;
  const entries: [string, unknown][] = Array.isArray(raw) ? raw.map((s, i) => [String(i), s]) : isObject(raw) ? Object.entries(raw) : [];
  const hit = entries.find(([, s]) => isObject(s) && s.id === stageId);
  if (!hit) return { error: `스테이지 ${stageId}를 찾을 수 없습니다.` };
  return { base: `stages/${hit[0]}/rules` };
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function rulesLayerUpdate(cur: Record<string, unknown>, input: RulesUpdateInput): Result {
  const b = stageBase(cur, input.stageId);
  if ("error" in b) return b;
  const base = b.base;
  const kind = isTeamType(cur.type) ? "team" : "individual";
  const out: Record<string, unknown> = {};
  const summary: string[] = [];

  // 승점 체계
  let sp: Partial<StandingsPoints> = {};
  if (input.pointsPreset !== undefined) {
    if (typeof input.pointsPreset !== "string" || !POINTS_PRESETS[input.pointsPreset]) return { error: `pointsPreset은 ${Object.keys(POINTS_PRESETS).join(", ")} 중 하나입니다.` };
    sp = { ...POINTS_PRESETS[input.pointsPreset] };
    out[`${base}/standingsPoints/bySetScore`] = null;
    summary.push(`승점 프리셋 ${input.pointsPreset}`);
  }
  if (input.standingsPoints !== undefined) {
    if (!isObject(input.standingsPoints)) return { error: "standingsPoints는 객체입니다." };
    const raw = input.standingsPoints;
    for (const k of Object.keys(raw)) {
      if (k !== "system" && k !== "bySetScore" && !(SP_KEYS as readonly string[]).includes(k)) return { error: `알 수 없는 승점 항목: ${k}` };
    }
    if (raw.system !== undefined) {
      if (typeof raw.system !== "string" || !(POINTS_SYSTEMS as readonly string[]).includes(raw.system)) return { error: `system은 ${POINTS_SYSTEMS.join(", ")} 중 하나입니다.` };
      sp.system = raw.system as StandingsPoints["system"];
    }
    for (const k of SP_KEYS) {
      if (raw[k] === undefined) continue;
      const n = num(raw[k]);
      if (n === undefined || n < -99 || n > 99) return { error: `${k}는 -99~99 숫자입니다.` };
      sp[k] = n;
    }
    if (raw.bySetScore !== undefined) {
      if (!isObject(raw.bySetScore)) return { error: "bySetScore는 {\"2-1\": 3} 같은 객체입니다." };
      for (const [k, v] of Object.entries(raw.bySetScore)) {
        if (!/^\d{1,2}-\d{1,2}$/.test(k) || num(v) === undefined) return { error: `bySetScore 항목이 올바르지 않습니다: ${k}` };
      }
      sp.bySetScore = raw.bySetScore as Record<string, number>;
      delete out[`${base}/standingsPoints/bySetScore`];
    }
  }
  for (const [k, v] of Object.entries(sp)) out[`${base}/standingsPoints/${k}`] = v;
  if (input.standingsPoints !== undefined) summary.push("승점 값");

  // 동률 기준
  let criteria: string[] | undefined;
  let restart: boolean | undefined;
  let unresolved: string | undefined;
  if (input.tiebreakPreset !== undefined) {
    const p = typeof input.tiebreakPreset === "string" ? TIEBREAK_PRESETS[input.tiebreakPreset] : undefined;
    if (!p) return { error: `tiebreakPreset은 ${Object.keys(TIEBREAK_PRESETS).join(", ")} 중 하나입니다.` };
    criteria = [...p.criteria];
    restart = p.restart;
    unresolved = p.unresolved;
    summary.push(`동률 프리셋 ${input.tiebreakPreset}`);
  }
  if (input.tiebreakCriteria !== undefined) {
    const list = Array.isArray(input.tiebreakCriteria) ? input.tiebreakCriteria : [];
    const bad = list.filter(c => typeof c !== "string" || !(TIEBREAK_CRITERIA as readonly string[]).includes(c));
    if (list.length === 0 || bad.length > 0) return { error: `tiebreakCriteria는 ${TIEBREAK_CRITERIA.join(", ")} 중에서 고른 목록입니다.${bad.length ? ` 잘못된 값: ${bad.join(", ")}` : ""}` };
    criteria = [...new Set(list as string[])];
    summary.push(`동률 기준 ${criteria.join(" → ")}`);
  }
  if (input.restartForRemaining !== undefined) {
    if (typeof input.restartForRemaining !== "boolean") return { error: "restartForRemaining은 true/false입니다." };
    restart = input.restartForRemaining;
  }
  if (input.unresolved !== undefined) {
    if (input.unresolved !== "lot" && input.unresolved !== "admin_decision" && input.unresolved !== "playoff") return { error: "unresolved는 lot, admin_decision, playoff 중 하나입니다." };
    unresolved = input.unresolved;
  }
  if (criteria) out[`${base}/tiebreak/criteria`] = criteria;
  if (restart !== undefined) out[`${base}/tiebreak/headToHeadMode`] = restart ? "recursive" : "single_pass";
  if (unresolved) out[`${base}/tiebreak/unresolved`] = unresolved;

  if (input.retirementMode !== undefined) {
    if (typeof input.retirementMode !== "string" || !(RETIREMENT_MODES as readonly string[]).includes(input.retirementMode)) return { error: `retirementMode는 ${RETIREMENT_MODES.join(", ")} 중 하나입니다.` };
    out[`${base}/retirement/mode`] = input.retirementMode;
    summary.push(`기권 처리 ${input.retirementMode}`);
  }
  if (input.dnpGroupPolicy !== undefined) {
    if (typeof input.dnpGroupPolicy !== "string" || !(DNP_GROUP_POLICIES as readonly string[]).includes(input.dnpGroupPolicy)) return { error: `dnpGroupPolicy는 ${DNP_GROUP_POLICIES.join(", ")} 중 하나입니다.` };
    out[`${base}/dnp/groupPolicy`] = input.dnpGroupPolicy;
    summary.push(`불참 처리 ${input.dnpGroupPolicy}`);
  }
  if (input.timeExpiryMode !== undefined) {
    if (typeof input.timeExpiryMode !== "string" || !(TIME_EXPIRY_MODES as readonly string[]).includes(input.timeExpiryMode)) return { error: `timeExpiryMode는 ${TIME_EXPIRY_MODES.join(", ")} 중 하나입니다.` };
    out[`${base}/scoring/${kind}/timeExpiryMode`] = input.timeExpiryMode;
    summary.push(`시간 종료 처리 ${input.timeExpiryMode}`);
  }

  // 경기별 점수 규칙
  if (input.matchScoring !== undefined) {
    if (!Array.isArray(input.matchScoring)) return { error: "matchScoring은 [{target, setsToWin}] 목록입니다." };
    for (const e of input.matchScoring) {
      if (!isObject(e) || typeof e.target !== "string" || !isMatchScoringTarget(e.target)) return { error: "matchScoring target은 final, third_place, key:<경기 키>(예: key:R2-M1) 중 하나입니다." };
      const part: Record<string, number> = {};
      const sets = num(e.setsToWin);
      if (sets !== undefined) {
        if (!Number.isInteger(sets) || sets < 1 || sets > 9) return { error: "setsToWin은 1~9 정수입니다 (5세트제 = 3)." };
        part.setsToWin = sets;
        part.maxSets = sets * 2 - 1;
      }
      const win = num(e.winScore);
      if (win !== undefined) {
        if (!Number.isInteger(win) || win < 1 || win > 99) return { error: "winScore는 1~99 정수입니다." };
        part.winScore = win;
      }
      if (Object.keys(part).length === 0) return { error: `${e.target}: setsToWin 또는 winScore가 필요합니다.` };
      out[`${base}/matchScoring/${e.target}`] = { [kind]: part };
      summary.push(`${e.target} 경기 규칙`);
    }
  }
  if (input.clearMatchScoring !== undefined) {
    const list = Array.isArray(input.clearMatchScoring) ? input.clearMatchScoring : [];
    for (const target of list) {
      if (typeof target !== "string" || !isMatchScoringTarget(target)) return { error: `지울 대상이 올바르지 않습니다: ${String(target)}` };
      // 스테이지에서 대회 전체 값을 이어받으면 0 표식으로 끈다 (Firebase는 null을 저장하지 못한다)
      const inherited = base !== "rules" && !!resolveCompetitionRules(cur as TournamentLike).matchScoring[target];
      out[`${base}/matchScoring/${target}`] = inherited ? 0 : null;
      summary.push(`${target} 경기 규칙 지움`);
    }
  }

  if (input.rules !== undefined) {
    const r = rulesPatchUpdate(base, input.rules);
    if ("error" in r) return r;
    Object.assign(out, r.updates);
    summary.push(...r.summary);
  }

  if (Object.keys(out).length === 0) return { error: "바꿀 규칙이 없습니다." };

  // 받아들여지는지 확인 (규칙 해석기와 같은 검사)
  const probe = applyRulesLayer(DEFAULT_COMPETITION_RULES, {
    ...(Object.keys(sp).length ? { standingsPoints: sp } : {}),
    ...(criteria ? { tiebreak: { criteria } } : {}),
  });
  if (criteria && probe.tiebreak.criteria.length !== criteria.length) return { error: "동률 기준을 해석하지 못했습니다." };
  return { updates: out, summary };
}
