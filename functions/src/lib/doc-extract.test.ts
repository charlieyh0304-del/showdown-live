/**
 * 요강 파일 글자 뽑기 (M-AI1): 직접 만든 작은 HWP(CFB)·HWPX·DOCX·TXT로 확인한다.
 * 실제 KBSA 요강으로 확인하려면 RULEBOOK_SAMPLES_DIR=<폴더> (파일은 저장소에 넣지 않는다).
 */
import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DocExtractError, extractDocument, hwpRecordsText, MAX_UPLOAD_BYTES, readCfb, xmlText } from "./doc-extract";
import { buildCfb, buildHwp, buildZip, hwpParaText, hwpRecord } from "../testing/doc-fixtures";

const code = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return e instanceof DocExtractError ? e.code : `other:${(e as Error).message}`; }
  return "none";
};

describe("CFB reader", () => {
  it("reads small (mini stream) and large (regular sectors) streams by path", () => {
    const big = Buffer.alloc(10_000, 7);
    const cfb = buildCfb({ "A/small": Buffer.from("hello"), "A/B/big": big, top: Buffer.from("x".repeat(5000)) });
    const r = readCfb(cfb);
    expect(r.streams.get("A/small")?.toString()).toBe("hello");
    expect(r.streams.get("A/B/big")?.equals(big)).toBe(true);
    expect(r.streams.get("top")?.length).toBe(5000);
  });

  it("rejects a non-CFB buffer and a broken sector chain", () => {
    expect(code(() => readCfb(Buffer.alloc(600)))).toBe("corrupt");
    const cfb = buildCfb({ s: Buffer.from("x".repeat(5000)) });
    cfb.writeUInt32LE(9999, 0x30); // 디렉터리 시작 섹터를 파일 밖으로
    expect(code(() => readCfb(cfb))).toBe("corrupt");
  });
});

describe("HWP 5", () => {
  it("paragraph text (tag 67) with inline/extended controls and table cells (tag 72)", () => {
    const buf = buildHwp({ paragraphs: ["조별리그\t후 순위결정전", "{obj}각 조 1, 2위"], cells: ["A조", "B조"] });
    const r = extractDocument(buf, "요강.hwp");
    expect(r.kind).toBe("hwp");
    expect(r.text).toContain("조별리그\t후 순위결정전");
    expect(r.text).toContain("각 조 1, 2위");
    expect([...r.text!].some(ch => ch.charCodeAt(0) < 9)).toBe(false);
    expect(r.text).toContain("2위 ¦\nA조 ¦\nB조");
  });

  it("uncompressed body, multiple sections in order, long record (size escape 0xFFF)", () => {
    const long = "가".repeat(3000);
    const buf = buildHwp({ paragraphs: ["첫 문단", long], compressed: false, sections: 2 });
    const text = extractDocument(buf).text!;
    expect(text.indexOf("첫 문단")).toBeLessThan(text.indexOf("첫 문단 (2)"));
    expect(text).toContain(long);
    expect(hwpRecordsText(Buffer.concat([hwpRecord(1, Buffer.alloc(4)), hwpParaText("x")]))).toBe("\nx");
  });

  it("encrypted documents are refused; distribution documents fall back to the preview text", () => {
    expect(code(() => extractDocument(buildHwp({ paragraphs: ["비밀"], encrypted: true })))).toBe("encrypted");
    const dist = extractDocument(buildHwp({ paragraphs: ["본문"], distribution: true, preview: "미리보기 글자" }));
    expect(dist.text).toBe("미리보기 글자");
    expect(dist.warnings).toContain("distribution_preview_only");
    expect(code(() => extractDocument(buildHwp({ paragraphs: ["본문"], distribution: true })))).toBe("encrypted");
  });

  it("a CFB that is not HWP (e.g. .doc) is unsupported with guidance", () => {
    expect(code(() => extractDocument(buildCfb({ WordDocument: Buffer.from("x") })))).toBe("unsupported");
  });
});

describe("HWPX / DOCX / TXT / PDF", () => {
  it("HWPX: sections in numeric order, paragraphs, tabs, table cells, entities", () => {
    const sec = (body: string) => `<?xml version="1.0"?><hs:sec><hp:p><hp:run><hp:t>${body}</hp:t></hp:run></hp:p><hp:tbl><hp:tc><hp:p><hp:run><hp:t>A조</hp:t></hp:run></hp:p></hp:tc></hp:tbl></hs:sec>`;
    const zip = buildZip({ mimetype: "application/hwp+zip", "Contents/section10.xml": sec("열번째"), "Contents/section2.xml": sec("둘째 &amp; 셋째<hp:tab/>탭") });
    const r = extractDocument(zip, "a.hwpx");
    expect(r.kind).toBe("hwpx");
    expect(r.text).toContain("둘째 & 셋째\t탭");
    expect(r.text!.indexOf("둘째")).toBeLessThan(r.text!.indexOf("열번째"));
    expect(r.text).toContain("¦");
  });

  it("DOCX: w:t text, paragraphs and cells; stored (uncompressed) entries too", () => {
    const xml = `<w:document><w:body><w:p><w:r><w:t xml:space="preserve">경기는 11점제, </w:t></w:r><w:r><w:t>3세트</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>남자부</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`;
    const r = extractDocument(buildZip({ "word/document.xml": xml }, false));
    expect(r.kind).toBe("docx");
    expect(r.text).toContain("경기는 11점제, 3세트");
    expect(r.text).toContain("¦ 남자부");
    expect(xmlText("<w:p><w:t>a&#44032;&#xAC00;</w:t></w:p>", "w")).toBe("a가가\n");
  });

  it("other ZIP files (xlsx, pptx) are unsupported", () => {
    expect(code(() => extractDocument(buildZip({ "xl/workbook.xml": "<x/>" })))).toBe("unsupported");
  });

  it("TXT: UTF-8, UTF-8 BOM, UTF-16LE BOM and EUC-KR", () => {
    expect(extractDocument(Buffer.from("쇼다운 요강", "utf8")).text).toBe("쇼다운 요강");
    expect(extractDocument(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("요강", "utf8")])).text).toBe("요강");
    expect(extractDocument(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("요강", "utf16le")])).text).toBe("요강");
    // "쇼다운" in EUC-KR (CP949)
    expect(extractDocument(Buffer.from([0xbc, 0xee, 0xb4, 0xd9, 0xbf, 0xee])).text).toBe("쇼다운");
  });

  it("PDF is passed through as base64 for the model's document block; binary junk and size limits are refused", () => {
    const pdf = Buffer.from("%PDF-1.7\n...");
    const r = extractDocument(pdf);
    expect(r.kind).toBe("pdf");
    expect(Buffer.from(r.pdfBase64!, "base64").equals(pdf)).toBe(true);
    expect(code(() => extractDocument(Buffer.alloc(0)))).toBe("empty");
    expect(code(() => extractDocument(Buffer.alloc(MAX_UPLOAD_BYTES + 1, 65)))).toBe("too_large");
    expect(code(() => extractDocument(Buffer.from(Array.from({ length: 400 }, (_, i) => i % 9))))).toBe("unsupported");
  });
});

// 실제 요강 (선택): RULEBOOK_SAMPLES_DIR 안의 .hwp가 모두 읽히고 글자가 나오는지
const samples = process.env.RULEBOOK_SAMPLES_DIR;
describe.skipIf(!samples || !existsSync(samples))("real rulebook samples (local only)", () => {
  it("every .hwp sample yields text", () => {
    const files = readdirSync(samples!).filter(f => f.toLowerCase().endsWith(".hwp"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const r = extractDocument(readFileSync(join(samples!, f)), f);
      expect(r.text!.length, f).toBeGreaterThan(100);
    }
  });
});
