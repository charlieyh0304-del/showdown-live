// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 추첨 (M1b): 조 편성 추첨(시드 고정 자리·스네이크·같은 소속 분리), 조건부 포트 추첨(조 1위 고정 + 상대 풀 추첨),
 * 순위 목록 붙여넣기 읽기.
 *
 * - 모든 추첨은 저장된 seed 문자열로 재현된다(rng.ts). 같은 입력 + 같은 seed = 같은 결과.
 * - 제약(같은 조·같은 소속 피하기)을 만족할 수 없으면 약한 제약부터 풀고(소속 → 조) 무엇을 풀었는지 돌려준다.
 *   조용히 무시하지 않는다.
 *
 * 순수 모듈. functions/src/shared/rules/flowDraw.ts는 이 파일의 사본이다.
 */
import { seededShuffle } from './rng';
import { standardSeedPositions } from './seeding';

// ===== 조건부 포트 추첨 (토너먼트 1라운드) =====

export interface DrawEntrant { id: string; name: string; groupId?: string; sourceStageId?: string }

export interface PotDrawOptions {
  seed: string;
  avoidSameGroup: boolean;
  avoidSameAffiliation: boolean;
  /** 참가자 ID → 소속(시·도/국가/클럽) */
  affiliations?: Readonly<Record<string, string>>;
}

/** 어떤 제약을 풀었는가: none = 모두 지킴 */
export type DrawRelaxation = 'none' | 'affiliation' | 'group' | 'all';

export interface PotDrawResult {
  /** 자리 번호 → 뽑힌 참가자 */
  assignment: Map<number, DrawEntrant>;
  relaxed: DrawRelaxation;
}

function conflict(a: DrawEntrant | null | undefined, b: DrawEntrant | null | undefined, group: boolean, aff: boolean, affs?: Readonly<Record<string, string>>): boolean {
  if (!a || !b) return false;
  if (group && a.groupId && a.groupId === b.groupId && (a.sourceStageId ?? '') === (b.sourceStageId ?? '')) return true;
  if (aff && affs) {
    const x = affs[a.id];
    const y = affs[b.id];
    if (x && y && x === y) return true;
  }
  return false;
}

/**
 * 포트 추첨: slots[i]가 참가자면 고정 자리, 문자열이면 그 포트에서 뽑는 자리, null이면 빈 자리(부전승).
 * 포트마다 참가자를 ID 순으로 정렬한 뒤 seed로 섞고, 자리 순서대로 상대(같은 경기 다른 자리)와 제약이 맞는 사람을 넣는다
 * (막히면 되돌아가 다시 고른다). 포트 인원이 자리보다 적으면 null, 많으면 남는 사람은 뽑히지 않는다(관리자가 자리를 고친 경우).
 */
export function drawPots(
  slots: ReadonlyArray<DrawEntrant | string | null>,
  pots: ReadonlyMap<string, readonly DrawEntrant[]>,
  opts: PotDrawOptions,
): PotDrawResult | null {
  const potOrder = [...pots.keys()];
  const positions: Array<{ slot: number; pot: string }> = [];
  for (const pot of potOrder) slots.forEach((s, i) => { if (s === pot) positions.push({ slot: i, pot }); });
  for (const pot of potOrder) {
    const need = positions.filter(p => p.pot === pot).length;
    if ((pots.get(pot) ?? []).length < need) return null;
  }
  const shuffled = new Map(potOrder.map(p => [p, seededShuffle([...(pots.get(p) ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), `${opts.seed}|${p}`)]));
  const attempt = (group: boolean, aff: boolean): Map<number, DrawEntrant> | null => {
    const assigned = new Map<number, DrawEntrant>();
    const used = new Set<string>();
    let nodes = 0;
    const partnerOf = (slot: number): DrawEntrant | null => {
      const p = slots[slot ^ 1];
      if (p && typeof p === 'object') return p;
      return assigned.get(slot ^ 1) ?? null;
    };
    const dfs = (k: number): boolean => {
      if (k === positions.length) return true;
      if (++nodes > 50000) return false;
      const { slot, pot } = positions[k];
      for (const e of shuffled.get(pot) ?? []) {
        if (used.has(e.id)) continue;
        if (conflict(e, partnerOf(slot), group, aff, opts.affiliations)) continue;
        assigned.set(slot, e);
        used.add(e.id);
        if (dfs(k + 1)) return true;
        assigned.delete(slot);
        used.delete(e.id);
      }
      return false;
    };
    return dfs(0) ? assigned : null;
  };
  // 약한 제약(소속)부터 푼다
  const tries: Array<[boolean, boolean, DrawRelaxation]> = [[opts.avoidSameGroup, opts.avoidSameAffiliation, 'none']];
  if (opts.avoidSameAffiliation) tries.push([opts.avoidSameGroup, false, 'affiliation']);
  if (opts.avoidSameGroup) tries.push([false, false, opts.avoidSameAffiliation ? 'all' : 'group']);
  if (!tries.some(([g, a]) => !g && !a)) tries.push([false, false, 'all']);
  for (const [g, a, relaxed] of tries) {
    const r = attempt(g, a);
    if (r) return { assignment: r, relaxed };
  }
  return null;
}

// ===== 조 편성 추첨 =====

export interface GroupDrawEntrant { id: string; name: string; affiliation?: string }

export interface FixedGroupPosition {
  id: string;
  /** 조 번호 (0부터) */
  group: number;
  /** 조 안 번호 (0부터): A1 = 조 0, 자리 0 */
  position: number;
}

export interface GroupDrawInput {
  entrants: readonly GroupDrawEntrant[];
  /** 조마다 인원 */
  groupSizes: readonly number[];
  /** 정해진 자리에 고정 (개최지 = A1, 전년도 우승 = L1 ...) */
  fixed?: readonly FixedGroupPosition[];
  /** 순위 목록(ID, 1위가 먼저). seedCount명까지 스네이크로 조에 나눈다(1→A, 2→B ... 마지막 조 → 다시 거꾸로). */
  ranking?: readonly string[];
  /** 순위 목록에서 시드로 쓸 인원 (기본: 순위 목록 전체) */
  seedCount?: number;
  /** 같은 소속끼리 다른 조로 */
  avoidSameAffiliation?: boolean;
  lotSeed: string;
}

export type GroupDrawIssueCode = 'fixed_unknown' | 'fixed_out_of_range' | 'fixed_taken' | 'too_many_entrants' | 'affiliation_conflict' | 'ranking_unknown';

export interface GroupDrawResult {
  /** 조마다 자리 순서 (빈 자리 null) */
  groups: Array<Array<GroupDrawEntrant | null>>;
  issues: Array<{ code: GroupDrawIssueCode; id?: string; group?: number }>;
}

/** 인원 n을 조 g개로 나눌 때 조 크기 (앞 조부터 한 명씩 더: 26명 7조 → 4,4,4,4,4,3,3) */
export function evenGroupSizes(n: number, groups: number): number[] {
  const g = Math.max(1, Math.floor(groups));
  const base = Math.floor(n / g);
  const extra = n % g;
  return Array.from({ length: g }, (_, i) => base + (i < extra ? 1 : 0));
}

/** 스네이크 순서: k번째(0부터) 시드가 들어갈 조 */
export function snakeGroupIndex(k: number, groupCount: number): number {
  const g = Math.max(1, groupCount);
  const row = Math.floor(k / g);
  const pos = k % g;
  return row % 2 === 0 ? pos : g - 1 - pos;
}

/**
 * 조 편성 추첨.
 * 1) 고정 자리(fixed) 2) 순위 시드(스네이크, 조의 첫 빈 자리) 3) 나머지는 seed로 섞어 빈 자리가 있는 조에 차례로 넣는다.
 *    같은 소속 분리가 켜져 있으면 그 소속이 없는 조를 먼저 고른다(모두 있으면 경고 affiliation_conflict).
 */
export function drawGroups(input: GroupDrawInput): GroupDrawResult {
  const issues: GroupDrawResult['issues'] = [];
  const sizes = input.groupSizes.map(s => Math.max(0, Math.floor(s)));
  const groups: Array<Array<GroupDrawEntrant | null>> = sizes.map(s => Array.from({ length: s }, () => null));
  const byId = new Map(input.entrants.map(e => [e.id, e]));
  const placed = new Set<string>();
  const capacity = sizes.reduce((a, b) => a + b, 0);
  if (input.entrants.length > capacity) issues.push({ code: 'too_many_entrants' });

  for (const f of input.fixed ?? []) {
    const e = byId.get(f.id);
    if (!e) { issues.push({ code: 'fixed_unknown', id: f.id }); continue; }
    if (placed.has(e.id)) continue;
    if (f.group < 0 || f.group >= groups.length || f.position < 0 || f.position >= groups[f.group].length) { issues.push({ code: 'fixed_out_of_range', id: f.id, group: f.group }); continue; }
    if (groups[f.group][f.position]) { issues.push({ code: 'fixed_taken', id: f.id, group: f.group }); continue; }
    groups[f.group][f.position] = e;
    placed.add(e.id);
  }

  const affOf = (e: GroupDrawEntrant) => (input.avoidSameAffiliation ? (e.affiliation ?? '').trim() : '');
  const hasAff = (g: number, aff: string) => !!aff && groups[g].some(x => x && (x.affiliation ?? '').trim() === aff);
  const firstFree = (g: number) => groups[g].findIndex(x => x === null);

  const ranking = (input.ranking ?? []).filter(id => {
    if (!byId.has(id)) { issues.push({ code: 'ranking_unknown', id }); return false; }
    return true;
  });
  const seeds = ranking.slice(0, input.seedCount ?? ranking.length).filter(id => !placed.has(id));
  let k = 0;
  for (const id of seeds) {
    const e = byId.get(id)!;
    // 스네이크 순서로 다음 빈 자리가 있는 조
    let g = -1;
    for (let tries = 0; tries < groups.length * 4 && g < 0; tries++) {
      const cand = snakeGroupIndex(k++, groups.length);
      if (firstFree(cand) >= 0) g = cand;
    }
    if (g < 0) break;
    groups[g][firstFree(g)] = e;
    placed.add(id);
  }

  const rest = seededShuffle(input.entrants.filter(e => !placed.has(e.id)), input.lotSeed);
  let cursor = 0;
  for (const e of rest) {
    const open = groups.map((_, g) => g).filter(g => firstFree(g) >= 0);
    if (open.length === 0) break;
    // 다음 조부터 돌아가며 (조 사이 인원을 고르게), 같은 소속이 없는 조를 먼저
    const rotated = [...open.filter(g => g >= cursor), ...open.filter(g => g < cursor)];
    const aff = affOf(e);
    const fill = (g: number) => groups[g].filter(Boolean).length / Math.max(1, groups[g].length);
    const pick = (list: number[]) => [...list].sort((a, b) => fill(a) - fill(b) || rotated.indexOf(a) - rotated.indexOf(b))[0];
    const clean = rotated.filter(g => !hasAff(g, aff));
    const g = clean.length > 0 ? pick(clean) : pick(rotated);
    if (aff && clean.length === 0) issues.push({ code: 'affiliation_conflict', id: e.id, group: g });
    groups[g][firstFree(g)] = e;
    placed.add(e.id);
    cursor = (g + 1) % groups.length;
  }
  return { groups, issues };
}

// ===== 순위 목록 붙여넣기 =====

export interface ParsedRankingList {
  /** 순위 순서의 참가자 ID */
  order: string[];
  /** 줄에 적힌 소속 (참가자 ID → 소속) */
  affiliations: Record<string, string>;
  /** 참가자와 맞지 않은 이름 */
  unknown: string[];
}

/**
 * 순위 목록 텍스트를 읽는다. 한 줄에 한 명: "1. 홍길동 (서울)", "1\t홍길동\t서울", "홍길동, 서울", "홍길동".
 * 앞의 순위 숫자는 있으면 그 순서로, 없으면 줄 순서로 정렬한다. 이름은 앞뒤 공백·대소문자를 무시하고 맞춘다.
 */
export function parseRankingList(text: string, participants: ReadonlyArray<{ id: string; name: string }>): ParsedRankingList {
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
  const byName = new Map(participants.map(p => [norm(p.name), p.id]));
  const rows: Array<{ rank: number; line: number; id: string; aff: string }> = [];
  const unknown: string[] = [];
  text.split(/\r?\n/).forEach((raw, line) => {
    let s = raw.trim();
    if (!s) return;
    let rank = Number.POSITIVE_INFINITY;
    const m = /^(\d+)\s*[.)위:\t ]\s*(.*)$/.exec(s);
    if (m) { rank = Number(m[1]); s = m[2].trim(); }
    let name = s;
    let aff = '';
    const paren = /^(.*?)\s*[(（]([^)）]*)[)）]\s*$/.exec(s);
    if (paren) { name = paren[1]; aff = paren[2]; }
    else {
      const parts = s.split(/\t|,|，|\s{2,}|\s\/\s/).map(x => x.trim()).filter(Boolean);
      if (parts.length >= 2) { name = parts[0]; aff = parts[1]; }
    }
    const id = byName.get(norm(name));
    if (!id) { unknown.push(name.trim()); return; }
    if (rows.some(r => r.id === id)) return;
    rows.push({ rank, line, id, aff: aff.trim() });
  });
  rows.sort((a, b) => a.rank - b.rank || a.line - b.line);
  const affiliations: Record<string, string> = {};
  for (const r of rows) if (r.aff) affiliations[r.id] = r.aff;
  return { order: rows.map(r => r.id), affiliations, unknown };
}

// ===== 시드 → 조 (토너먼트 표준 시드 위치를 거꾸로 따라가기) =====

/**
 * 토너먼트 1라운드 자리(조 순위 참조)가 정해져 있을 때, 시드 1..n이 표준 시드 위치(1·2번은 결승에서만,
 * 1~4번은 4강 이후에만 만남)에 가도록 각 시드를 넣을 조를 고른다. 시드 s가 갈 자리 근처(같은 구역)의
 * 조 1위 자리를 찾는다. 찾지 못하면 그 시드는 비운다(관리자가 직접 고른다).
 * groupOfSlot: 자리 번호 → 그 자리가 가리키는 (조 ID, 조 순위) 또는 null.
 */
export function seedGroupsForKnockout(
  slotCount: number,
  groupOfSlot: (slot: number) => { groupId: string; rank: number } | null,
  seedCount: number,
): Array<string | null> {
  const positions = standardSeedPositions(slotCount);
  const used = new Set<string>();
  const out: Array<string | null> = [];
  const regions = (() => { let r = 1; while (r < seedCount) r *= 2; return Math.max(1, r); })();
  const regionSize = Math.max(2, Math.floor(slotCount / regions));
  for (let s = 1; s <= seedCount; s++) {
    const pos = positions.indexOf(s);
    let found: string | null = null;
    if (pos >= 0) {
      const start = Math.floor(pos / regionSize) * regionSize;
      // 시드 위치에서 가까운 자리부터 (같은 구역 안)
      const order = Array.from({ length: regionSize }, (_, i) => start + i).sort((a, b) => Math.abs(a - pos) - Math.abs(b - pos) || a - b);
      for (const slot of order) {
        const g = groupOfSlot(slot);
        if (g && g.rank === 1 && !used.has(g.groupId)) { found = g.groupId; break; }
      }
    }
    if (found) used.add(found);
    out.push(found);
  }
  return out;
}

// ===== 조 편성 결과 → 대회 조 편성 (stages[i].groups) =====

export interface StoredGroup { id: string; stageId: string; name: string; playerIds: string[]; teamIds: string[] }

/** 조 글자 (0 → A, 25 → Z, 26 → AA) */
export function groupLetter(i: number): string {
  let n = i;
  let out = '';
  do { out = String.fromCharCode(65 + (n % 26)) + out; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return out;
}

/** 추첨 결과를 기존 조 편성 형식으로 (조 ID group_A …, 자리 순서 유지, 빈 자리는 뺀다) */
export function toStoredGroups(result: GroupDrawResult, stageId: string, isTeam: boolean, groupName: (letter: string) => string = l => `${l}조`): StoredGroup[] {
  return result.groups.map((g, i) => {
    const ids = g.filter((e): e is GroupDrawEntrant => !!e).map(e => e.id);
    const letter = groupLetter(i);
    return { id: `group_${letter}`, stageId, name: groupName(letter), playerIds: isTeam ? [] : ids, teamIds: isTeam ? ids : [] };
  });
}

/** "A1", "L 1", "b2" → { group, position } (0부터). 읽을 수 없으면 null */
export function parseGroupPosition(label: string): { group: number; position: number } | null {
  const m = /^\s*([A-Za-z]{1,2})\s*(\d+)\s*$/.exec(label);
  if (!m) return null;
  const letters = m[1].toUpperCase();
  let g = 0;
  for (const ch of letters) g = g * 26 + (ch.charCodeAt(0) - 64);
  return { group: g - 1, position: Math.max(0, Number(m[2]) - 1) };
}
