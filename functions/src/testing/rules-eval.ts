/**
 * 테스트 전용: database.rules.json을 메모리 DB에 적용해 보는 작은 평가기 (에뮬레이터가 없는 환경용, T1).
 *
 * Realtime Database 규칙의 주요 의미만 흉내 낸다:
 * - 읽기/쓰기: 루트 → 경로로 내려가며 처음 true인 .read/.write가 허락한다(아래 규칙은 위에서 준 권한을 거두지 못한다).
 * - .validate: 쓴 경로의 조상과 새 값의 모든 하위 노드에서(새 값이 있는 곳만) 모두 true여야 한다.
 * - 다중 경로 업데이트: 경로마다 같은 새 루트(newData)와 옛 루트(root)로 평가한다.
 * - 규칙식은 JS 식으로 계산한다(=== && || ! + 문자열, child/parent/val/exists/hasChildren/isString…).
 *   식에서 오류가 나면(auth가 null인데 auth.token을 읽는 등) false — 실제 규칙과 같다.
 * 에뮬레이터 테스트(@firebase/rules-unit-testing)를 대신하지는 못한다: 규칙 문법 오류나 엔진 세부 동작은 배포 전 에뮬레이터로 확인한다.
 */
type Json = unknown;
type RuleNode = Record<string, unknown>;

export interface Auth {
  uid: string;
  token: Record<string, unknown>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function getAt(root: Json, path: string[]): Json {
  let cur: Json = root;
  for (const k of path) {
    if (!isObj(cur)) return null;
    cur = cur[k];
    if (cur === undefined) return null;
  }
  return cur ?? null;
}

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function prune(v: Json): Json {
  if (!isObj(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    const p = prune(x);
    if (p !== null && p !== undefined) out[k] = p;
  }
  return Object.keys(out).length ? out : null;
}

function setAt(root: Json, path: string[], value: Json): Json {
  if (path.length === 0) return clone(value);
  const base: Record<string, unknown> = isObj(root) ? { ...root } : {};
  base[path[0]] = setAt(base[path[0]] ?? null, path.slice(1), value);
  return base;
}

const split = (p: string) => p.split("/").filter(Boolean);

export class RuleSnapshot {
  constructor(private readonly tree: Json, private readonly path: string[]) {}
  val(): Json { return clone(getAt(this.tree, this.path)); }
  exists(): boolean { return getAt(this.tree, this.path) !== null; }
  child(p: string): RuleSnapshot { return new RuleSnapshot(this.tree, [...this.path, ...split(String(p))]); }
  parent(): RuleSnapshot { return new RuleSnapshot(this.tree, this.path.slice(0, -1)); }
  hasChild(k: string): boolean { return this.child(k).exists(); }
  hasChildren(keys?: string[]): boolean {
    const v = getAt(this.tree, this.path);
    if (!isObj(v)) return false;
    return keys ? keys.every(k => this.hasChild(k)) : Object.keys(v).length > 0;
  }
  isString(): boolean { return typeof getAt(this.tree, this.path) === "string"; }
  isNumber(): boolean { return typeof getAt(this.tree, this.path) === "number"; }
  isBoolean(): boolean { return typeof getAt(this.tree, this.path) === "boolean"; }
}

function evalRule(expr: unknown, env: { auth: Auth | null; root: RuleSnapshot; data: RuleSnapshot; newData: RuleSnapshot; vars: Record<string, string> }): boolean {
  if (typeof expr === "boolean") return expr;
  if (typeof expr !== "string") return false;
  const names = Object.keys(env.vars);
  try {
    const fn = new Function("auth", "root", "data", "newData", "now", ...names, `"use strict"; return (${expr});`);
    return fn(env.auth, env.root, env.data, env.newData, Date.now(), ...names.map(n => env.vars[n])) === true;
  } catch {
    return false;
  }
}

/** 규칙 트리에서 한 단계 내려가기: 이름이 같은 자식 → $변수 자식 */
function step(node: RuleNode | undefined, key: string, vars: Record<string, string>): RuleNode | undefined {
  if (!node) return undefined;
  if (isObj(node[key])) return node[key] as RuleNode;
  const wild = Object.keys(node).find(k => k.startsWith("$"));
  if (wild && isObj(node[wild])) { vars[wild] = key; return node[wild] as RuleNode; }
  return undefined;
}

export class RulesDb {
  constructor(private readonly rules: RuleNode, public data: Json = {}) {}

  canRead(path: string, auth: Auth | null): boolean {
    const parts = split(path);
    const vars: Record<string, string> = {};
    let node: RuleNode | undefined = this.rules;
    const root = new RuleSnapshot(this.data, []);
    for (let d = 0; d <= parts.length && node; d++) {
      const here = new RuleSnapshot(this.data, parts.slice(0, d));
      if (node[".read"] !== undefined && evalRule(node[".read"], { auth, root, data: here, newData: here, vars: { ...vars } })) return true;
      if (d < parts.length) node = step(node, parts[d], vars);
    }
    return false;
  }

  /** 다중 경로 업데이트(set 하나는 경로 하나). 허락되면 반영하고 true */
  update(updates: Record<string, Json>, auth: Auth | null): boolean {
    let next: Json = this.data;
    for (const [p, v] of Object.entries(updates)) next = setAt(next, split(p), v);
    next = prune(next) ?? {};
    const oldRoot = new RuleSnapshot(this.data, []);
    for (const p of Object.keys(updates)) {
      if (!this.checkPath(split(p), auth, oldRoot, next)) return false;
    }
    this.data = next;
    return true;
  }

  set(path: string, value: Json, auth: Auth | null): boolean {
    return this.update({ [path]: value }, auth);
  }

  private checkPath(parts: string[], auth: Auth | null, root: RuleSnapshot, next: Json): boolean {
    const vars: Record<string, string> = {};
    let node: RuleNode | undefined = this.rules;
    let granted = false;
    for (let d = 0; d <= parts.length && node; d++) {
      const env = { auth, root, data: new RuleSnapshot(this.data, parts.slice(0, d)), newData: new RuleSnapshot(next, parts.slice(0, d)), vars: { ...vars } };
      if (!granted && node[".write"] !== undefined && evalRule(node[".write"], env)) granted = true;
      // 조상(과 자기)의 .validate
      if (node[".validate"] !== undefined && env.newData.exists() && !evalRule(node[".validate"], env)) return false;
      if (d < parts.length) node = step(node, parts[d], vars);
    }
    if (!granted) return false;
    // 새 값의 하위 노드 .validate
    return node ? this.validateBelow(node, parts, auth, root, next, vars) : true;
  }

  private validateBelow(node: RuleNode, path: string[], auth: Auth | null, root: RuleSnapshot, next: Json, vars: Record<string, string>): boolean {
    const v = getAt(next, path);
    if (!isObj(v)) return true;
    for (const k of Object.keys(v)) {
      const childVars = { ...vars };
      const child = step(node, k, childVars);
      if (!child) continue;
      const p = [...path, k];
      const env = { auth, root, data: new RuleSnapshot(this.data, p), newData: new RuleSnapshot(next, p), vars: childVars };
      if (child[".validate"] !== undefined && !evalRule(child[".validate"], env)) return false;
      if (!this.validateBelow(child, p, auth, root, next, childVars)) return false;
    }
    return true;
  }
}
