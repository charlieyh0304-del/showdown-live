import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

vi.mock("./db-helpers", async () => ({ db: (await import("./testing/fake-db")).fakeDb.db }));
vi.mock("./flow-store", () => ({ createFlowStore: () => ({}) }));

import { TOOL_DEFINITIONS } from "./chatbot-tools";
import { ADMIN_ACTIONS, EXCLUDED_ACTIONS, UI_ONLY_HANDLERS } from "./chatbot-parity";
import { CONFIRMABLE_TOOLS } from "./chatbot-confirm";
import { READ_TOOLS } from "./chatbot-safety";

const ADMIN = join(__dirname, "../../src/admin");
const toolNames = new Set(TOOL_DEFINITIONS.map(t => t.name));
const read = (rel: string) => readFileSync(join(ADMIN, rel), "utf8");

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(f => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return tsxFiles(p);
    return f.endsWith(".tsx") && !f.endsWith(".test.tsx") ? [p] : [];
  });
}

describe("admin UI ↔ chatbot tool parity (M0i)", () => {
  it("action ids are unique", () => {
    const ids = [...ADMIN_ACTIONS, ...EXCLUDED_ACTIONS].map(a => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(ADMIN_ACTIONS.map(a => [a.id, a] as const))("%s has existing model-visible tools", (_id, a) => {
    expect(a.tools.length).toBeGreaterThan(0);
    for (const t of a.tools) expect(toolNames.has(t), `${a.id}: tool ${t} is not in TOOL_DEFINITIONS`).toBe(true);
  });

  it.each([...ADMIN_ACTIONS, ...EXCLUDED_ACTIONS].map(a => [a.id, a] as const))("%s anchor exists in the admin code", (_id, a) => {
    expect(read(a.file), `${a.file} must contain ${a.anchor}`).toContain(a.anchor);
  });

  it("excluded actions are explained", () => {
    for (const e of EXCLUDED_ACTIONS) expect(e.reason.length).toBeGreaterThan(10);
  });

  it("every handle* function in src/admin is mapped to a tool or marked UI-only", () => {
    const anchors = new Set([...ADMIN_ACTIONS, ...EXCLUDED_ACTIONS].map(a => `${a.file}#${a.anchor}`));
    const uiOnly = new Set(UI_ONLY_HANDLERS.map(h => `${h.file}#${h.name}`));
    const missing: string[] = [];
    for (const file of tsxFiles(ADMIN)) {
      const rel = file.slice(ADMIN.length + 1).replace(/\\/g, "/");
      const names = new Set([...readFileSync(file, "utf8").matchAll(/(?:const|function)\s+(handle[A-Z]\w*)/g)].map(m => m[1]));
      for (const n of names) if (!anchors.has(`${rel}#${n}`) && !uiOnly.has(`${rel}#${n}`)) missing.push(`${rel}#${n}`);
    }
    expect(missing).toEqual([]);
  });

  it("confirmable and read tool lists name real tools; confirmable tools accept confirmToken", () => {
    for (const t of [...CONFIRMABLE_TOOLS, ...READ_TOOLS]) expect(toolNames.has(t), t).toBe(true);
    for (const t of TOOL_DEFINITIONS.filter(d => CONFIRMABLE_TOOLS.includes(d.name))) {
      expect((t.input_schema as { properties: Record<string, unknown> }).properties.confirmToken, t.name).toBeDefined();
    }
  });

  it("every tool has a ko/en label (chat badges, confirmation card, audit list)", () => {
    for (const lang of ["ko", "en"]) {
      const json = JSON.parse(readFileSync(join(__dirname, `../../src/shared/i18n/locales/${lang}.json`), "utf8"));
      const labels = json.common.aiChat.toolName as Record<string, string>;
      for (const t of toolNames) expect(labels[t], `${lang}: ${t}`).toBeTruthy();
    }
  });
});
