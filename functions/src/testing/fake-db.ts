/**
 * 테스트용 메모리 RTDB (db-helpers의 db 대신). ref(path).once/set/update/remove/push, orderByKey().limitToLast(n).once,
 * orderByChild(k).equalTo(v).once, 루트 다중 경로 update만 흉내 낸다. 테스트에서:
 *   vi.mock("../db-helpers", async () => ({ db: (await import("../testing/fake-db")).fakeDb.db }));
 */
type Tree = Record<string, unknown>;

const state: { root: Tree; push: number } = { root: {}, push: 0 };
const parts = (p: string) => p.split("/").filter(Boolean);
const clone = <T>(v: T): T => (v === undefined || v === null ? v : JSON.parse(JSON.stringify(v)));

function getAt(p: string): unknown {
  let cur: unknown = state.root;
  for (const k of parts(p)) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Tree)[k];
  }
  return cur;
}

function setAt(p: string, v: unknown): void {
  const ks = parts(p);
  if (ks.length === 0) { state.root = (clone(v) as Tree) ?? {}; return; }
  let cur = state.root;
  for (const k of ks.slice(0, -1)) {
    if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
    cur = cur[k] as Tree;
  }
  const last = ks[ks.length - 1];
  if (v === null || v === undefined) {
    delete cur[last];
    // RTDB처럼 빈 부모 노드를 지운다
    for (let n = ks.length - 1; n > 0; n--) {
      const parent = getAt(ks.slice(0, n).join("/"));
      if (parent && typeof parent === "object" && Object.keys(parent as Tree).length === 0) setAt(ks.slice(0, n).join("/"), null);
      else break;
    }
  } else cur[last] = clone(v);
}

const snap = (v: unknown) => ({ exists: () => v !== undefined && v !== null, val: () => clone(v) ?? null });

interface Snap { exists(): boolean; val(): unknown }
export interface FakeRef {
  key: string | null;
  once(): Promise<Snap>;
  set(v: unknown): Promise<void>;
  remove(): Promise<void>;
  update(u: Record<string, unknown>): Promise<void>;
  push(v?: unknown): FakeRef;
  orderByKey(): { limitToLast(n: number): { once(): Promise<Snap> } };
  orderByChild(k: string): { equalTo(v: unknown): { once(): Promise<Snap> } };
}

function ref(p = ""): FakeRef {
  const join = (k: string) => (p ? `${p}/${k}` : k);
  return {
    key: parts(p).pop() ?? null,
    once: async () => snap(getAt(p)),
    set: async (v: unknown) => setAt(p, v),
    remove: async () => setAt(p, null),
    update: async (u: Record<string, unknown>) => { for (const [k, v] of Object.entries(u)) setAt(join(k), v); },
    push: (v?: unknown) => {
      const key = `push${String(++state.push).padStart(4, "0")}`;
      const child = ref(join(key));
      if (v === undefined) return child;
      setAt(join(key), v);
      return child;
    },
    orderByKey: () => ({
      limitToLast: (n: number) => ({
        once: async () => {
          const v = getAt(p);
          if (!v || typeof v !== "object") return snap(null);
          return snap(Object.fromEntries(Object.entries(v as Tree).sort(([a], [b]) => (a < b ? -1 : 1)).slice(-n)));
        },
      }),
    }),
    orderByChild: (k: string) => ({
      equalTo: (want: unknown) => ({
        once: async () => {
          const v = getAt(p);
          if (!v || typeof v !== "object") return snap(null);
          const hit = Object.entries(v as Tree).filter(([, c]) => ((c && typeof c === "object" ? (c as Tree)[k] : undefined) ?? null) === want);
          return snap(hit.length ? Object.fromEntries(hit) : null);
        },
      }),
    }),
  };
}

export const fakeDb = {
  db: { ref },
  get: (p: string): unknown => clone(getAt(p)),
  reset(root: Tree = {}) { state.root = clone(root); state.push = 0; },
};
