/**
 * 요강 파일 → 글자 (M-AI1). 순수 TS, 외부 라이브러리 없음.
 * - HWP 5.x: OLE 복합 문서(CFB) → FileHeader 플래그(압축·암호·배포용) → BodyText/Section{n}(raw deflate) 레코드
 *   (문단 글자 HWPTAG_PARA_TEXT = 67, 표 칸 머리 HWPTAG_LIST_HEADER = 72 → ' ¦ '). 배포용 문서는 미리보기 글자(PrvText).
 * - HWPX / DOCX: ZIP 안 XML (hp:t / w:t). 문단은 줄바꿈, 표 칸은 ' ¦ '.
 * - TXT: BOM(UTF-8/UTF-16) → UTF-8 → EUC-KR(CP949) 순으로 읽는다.
 * - PDF: 글자를 뽑지 않고 base64 그대로 모델에 문서 블록으로 보낸다(표·쪽 번호를 모델이 직접 읽는다).
 * 업로드 파일은 저장하지 않는다(요청 안에서 읽고 버린다).
 */
import * as zlib from "zlib";

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** 압축 해제 상한 (압축 폭탄 방지) */
const MAX_INFLATED_BYTES = 60 * 1024 * 1024;

export type ExtractKind = "pdf" | "hwp" | "hwpx" | "docx" | "txt";

export interface Extracted {
  kind: ExtractKind;
  /** PDF가 아니면 뽑은 글자 */
  text?: string;
  /** PDF는 base64 그대로 */
  pdfBase64?: string;
  warnings: string[];
}

export type ExtractErrorCode = "too_large" | "empty" | "encrypted" | "unsupported" | "corrupt";

export class DocExtractError extends Error {
  constructor(public code: ExtractErrorCode, message: string) {
    super(message);
  }
}

// ===================== CFB (OLE 복합 문서) =====================

const CFB_SIG = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const NOSTREAM = 0xffffffff;

export function isCfb(buf: Buffer): boolean {
  return buf.length >= 512 && CFB_SIG.every((b, i) => buf[i] === b);
}

export interface CfbFile {
  /** "BodyText/Section0" 같은 경로 → 내용 */
  streams: Map<string, Buffer>;
}

/** CFB 읽기 (v3 512바이트·v4 4096바이트 섹터). 모든 스트림을 경로로 돌려준다 */
export function readCfb(buf: Buffer): CfbFile {
  if (!isCfb(buf)) throw new DocExtractError("corrupt", "복합 문서(OLE) 형식이 아닙니다.");
  const sectorSize = 1 << buf.readUInt16LE(0x1e);
  const miniSectorSize = 1 << buf.readUInt16LE(0x20);
  if (sectorSize !== 512 && sectorSize !== 4096) throw new DocExtractError("corrupt", "섹터 크기를 읽을 수 없습니다.");
  const numFat = buf.readUInt32LE(0x2c);
  const firstDir = buf.readUInt32LE(0x30);
  const cutoff = buf.readUInt32LE(0x38);
  const firstMiniFat = buf.readUInt32LE(0x3c);
  const numMiniFat = buf.readUInt32LE(0x40);
  let difatSector = buf.readUInt32LE(0x44);
  const numDifat = buf.readUInt32LE(0x48);
  const sectorAt = (n: number): Buffer => {
    if (n < 0 || (n + 1) * sectorSize >= buf.length) throw new DocExtractError("corrupt", "섹터 번호가 파일 밖입니다.");
    const off = (n + 1) * sectorSize;
    return buf.subarray(off, Math.min(off + sectorSize, buf.length));
  };
  // FAT 섹터 목록 (헤더 109개 + DIFAT 섹터)
  const fatSectors: number[] = [];
  for (let i = 0; i < 109 && fatSectors.length < numFat; i++) fatSectors.push(buf.readUInt32LE(0x4c + 4 * i));
  for (let k = 0; k < numDifat && difatSector !== ENDOFCHAIN && difatSector !== FREESECT; k++) {
    const s = sectorAt(difatSector);
    const per = sectorSize / 4 - 1;
    for (let i = 0; i < per && fatSectors.length < numFat; i++) fatSectors.push(s.readUInt32LE(4 * i));
    difatSector = s.readUInt32LE(4 * per);
  }
  const fat: number[] = [];
  for (const fs of fatSectors) {
    const s = sectorAt(fs);
    for (let i = 0; i + 4 <= s.length; i += 4) fat.push(s.readUInt32LE(i));
  }
  const chain = (start: number, table: number[]): number[] => {
    const out: number[] = [];
    const seen = new Set<number>();
    for (let n = start; n !== ENDOFCHAIN && n !== FREESECT; n = table[n]) {
      if (n === undefined || n >= table.length || seen.has(n)) throw new DocExtractError("corrupt", "섹터 연결이 끊겼거나 순환합니다.");
      seen.add(n);
      out.push(n);
    }
    return out;
  };
  const readChain = (start: number): Buffer => Buffer.concat(chain(start, fat).map(sectorAt));
  // 디렉터리
  const dirBuf = readChain(firstDir);
  interface Entry { name: string; type: number; left: number; right: number; child: number; start: number; size: number }
  const entries: Entry[] = [];
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const nameLen = dirBuf.readUInt16LE(off + 0x40);
    const name = dirBuf.subarray(off, off + Math.max(0, Math.min(64, nameLen) - 2)).toString("utf16le");
    entries.push({
      name, type: dirBuf[off + 0x42], left: dirBuf.readUInt32LE(off + 0x44), right: dirBuf.readUInt32LE(off + 0x48),
      child: dirBuf.readUInt32LE(off + 0x4c), start: dirBuf.readUInt32LE(off + 0x74), size: dirBuf.readUInt32LE(off + 0x78),
    });
  }
  const root = entries[0];
  if (!root || root.type !== 5) throw new DocExtractError("corrupt", "루트 디렉터리가 없습니다.");
  // 작은 스트림 (mini stream)
  const miniStream = root.start !== ENDOFCHAIN && root.size > 0 ? readChain(root.start) : Buffer.alloc(0);
  const miniFat: number[] = [];
  if (numMiniFat > 0 && firstMiniFat !== ENDOFCHAIN) {
    const mf = readChain(firstMiniFat);
    for (let i = 0; i + 4 <= mf.length; i += 4) miniFat.push(mf.readUInt32LE(i));
  }
  const readStream = (e: Entry): Buffer => {
    if (e.size === 0) return Buffer.alloc(0);
    if (e.size < cutoff) {
      const parts = chain(e.start, miniFat).map(n => miniStream.subarray(n * miniSectorSize, (n + 1) * miniSectorSize));
      return Buffer.concat(parts).subarray(0, e.size);
    }
    return readChain(e.start).subarray(0, e.size);
  };
  const streams = new Map<string, Buffer>();
  const visited = new Set<number>();
  const walk = (id: number, prefix: string) => {
    if (id === NOSTREAM || id >= entries.length || visited.has(id)) return;
    visited.add(id);
    const e = entries[id];
    walk(e.left, prefix);
    walk(e.right, prefix);
    const path = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.type === 2) streams.set(path, readStream(e));
    else if (e.type === 1) walk(e.child, path);
  };
  walk(root.child, "");
  return { streams };
}

// ===================== HWP 5.x =====================

/** 8 WCHAR(16바이트)를 차지하는 확장·인라인 제어 문자 (HWP 5.0 문서 형식 4.3) */
const HWP_WIDE_CONTROLS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
const TAG_PARA_TEXT = 67;
const TAG_LIST_HEADER = 72;

function inflateRaw(data: Buffer): Buffer {
  try {
    return zlib.inflateRawSync(data, { maxOutputLength: MAX_INFLATED_BYTES });
  } catch {
    throw new DocExtractError("corrupt", "압축된 본문을 풀 수 없습니다.");
  }
}

/** HWP 본문 레코드 → 글자 (문단마다 줄바꿈, 표 칸 머리 ' ¦ ') */
export function hwpRecordsText(d: Buffer): string {
  const out: string[] = [];
  let i = 0;
  while (i + 4 <= d.length) {
    const h = d.readUInt32LE(i);
    i += 4;
    const tag = h & 0x3ff;
    let size = (h >>> 20) & 0xfff;
    if (size === 0xfff) {
      if (i + 4 > d.length) break;
      size = d.readUInt32LE(i);
      i += 4;
    }
    const body = d.subarray(i, Math.min(i + size, d.length));
    i += size;
    if (tag === TAG_LIST_HEADER) out.push(" ¦ ");
    else if (tag === TAG_PARA_TEXT) {
      const chars: string[] = [];
      for (let j = 0; j + 2 <= body.length;) {
        const c = body.readUInt16LE(j);
        if (HWP_WIDE_CONTROLS.has(c)) {
          if (c === 9) chars.push("\t");
          j += 16;
          continue;
        }
        j += 2;
        if (c === 13 || c === 10) continue;
        if (c < 32) continue;
        chars.push(String.fromCharCode(c));
      }
      out.push(`\n${chars.join("")}`);
    }
  }
  return out.join("");
}

export function extractHwp(buf: Buffer): { text: string; warnings: string[] } {
  const cfb = readCfb(buf);
  const header = cfb.streams.get("FileHeader");
  if (!header || header.length < 40 || !header.subarray(0, 17).toString("latin1").startsWith("HWP Document File")) {
    throw new DocExtractError("unsupported", "한글(HWP 5.x) 문서가 아닙니다. 옛 한글 3.0 문서나 MS Word 97(.doc)은 HWPX·DOCX·PDF로 저장해 올려 주세요.");
  }
  const flags = header.readUInt32LE(36);
  if (flags & 2) throw new DocExtractError("encrypted", "암호가 걸린 한글 문서입니다. 암호를 풀어 저장한 뒤 올려 주세요.");
  const warnings: string[] = [];
  if (flags & 4) {
    const prv = cfb.streams.get("PrvText");
    if (!prv) throw new DocExtractError("encrypted", "배포용(읽기 전용) 한글 문서라 본문을 읽을 수 없습니다. 일반 문서나 PDF로 저장해 올려 주세요.");
    warnings.push("distribution_preview_only");
    return { text: prv.toString("utf16le"), warnings };
  }
  const sections = [...cfb.streams.keys()]
    .filter(k => /^BodyText\/Section\d+$/.test(k))
    .sort((a, b) => Number(a.slice(16)) - Number(b.slice(16)));
  if (sections.length === 0) throw new DocExtractError("corrupt", "한글 문서에 본문(BodyText)이 없습니다.");
  const compressed = (flags & 1) === 1;
  const text = sections.map(s => {
    const raw = cfb.streams.get(s)!;
    return hwpRecordsText(compressed ? inflateRaw(raw) : raw);
  }).join("\n");
  return { text, warnings };
}

// ===================== ZIP (HWPX·DOCX) =====================

export function isZip(buf: Buffer): boolean {
  return buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50;
}

/** ZIP 안 파일 (이름 → 내용). Zip64·암호 ZIP은 읽지 않는다 */
export function readZip(buf: Buffer): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new DocExtractError("corrupt", "ZIP 끝 정보를 찾을 수 없습니다.");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  let total = 0;
  for (let k = 0; k < count; k++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new DocExtractError("corrupt", "ZIP 목록이 손상되었습니다.");
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString("utf8");
    off += 46 + nameLen + extraLen + commentLen;
    if (flags & 1) throw new DocExtractError("encrypted", "암호가 걸린 문서입니다.");
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new DocExtractError("corrupt", "ZIP 파일 머리가 손상되었습니다.");
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(dataStart, dataStart + compSize);
    let content: Buffer;
    if (method === 0) content = Buffer.from(data);
    else if (method === 8) content = inflateRaw(data);
    else continue;
    total += content.length;
    if (total > MAX_INFLATED_BYTES) throw new DocExtractError("too_large", "압축을 푼 문서가 너무 큽니다.");
    out.set(name, content);
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    }
    return ENTITIES[e] ?? m;
  });
}

/** 워드프로세서 XML → 글자: 글자 요소(t)만 모으고 문단·탭·표 칸을 표시한다 */
export function xmlText(xml: string, ns: "hp" | "w"): string {
  const parts: string[] = [];
  const re = new RegExp(`<(/?)${ns}:(p|t|tab|tc|br|lineBreak)\\b([^>]*?)(/?)>`, "g");
  let inText = false;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    if (inText) parts.push(decodeEntities(xml.slice(last, m.index).replace(/<[^>]*>/g, "")));
    const closing = m[1] === "/";
    const tag = m[2];
    const selfClosing = m[4] === "/";
    if (tag === "t") inText = !closing && !selfClosing;
    else if (tag === "p" && closing) parts.push("\n");
    else if (tag === "tab") parts.push("\t");
    else if ((tag === "br" || tag === "lineBreak") && !closing) parts.push("\n");
    else if (tag === "tc" && !closing) parts.push(" ¦ ");
    last = re.lastIndex;
  }
  return parts.join("");
}

export function extractHwpx(files: Map<string, Buffer>): string {
  const sections = [...files.keys()].filter(k => /^Contents\/section\d+\.xml$/i.test(k)).sort((a, b) => Number(/(\d+)\.xml$/i.exec(a)![1]) - Number(/(\d+)\.xml$/i.exec(b)![1]));
  if (sections.length === 0) throw new DocExtractError("corrupt", "HWPX 문서에 본문(Contents/section*.xml)이 없습니다.");
  return sections.map(s => xmlText(files.get(s)!.toString("utf8"), "hp")).join("\n");
}

export function extractDocx(files: Map<string, Buffer>): string {
  const doc = files.get("word/document.xml");
  if (!doc) throw new DocExtractError("corrupt", "DOCX 문서에 본문(word/document.xml)이 없습니다.");
  return xmlText(doc.toString("utf8"), "w");
}

// ===================== 텍스트 =====================

export function decodeText(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString("utf8");
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const sw = Buffer.from(buf.subarray(2));
    sw.swap16();
    return sw.toString("utf16le");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("euc-kr").decode(buf);
    } catch {
      return buf.toString("latin1");
    }
  }
}

/** 공백 정리 (줄 끝 공백, 3줄 넘는 빈 줄) */
export function tidyText(s: string): string {
  return s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ===================== 입구 =====================

/** 파일 내용 → 글자(또는 PDF). 형식은 확장자가 아니라 내용(매직 바이트)으로 정한다 */
export function extractDocument(buf: Buffer, fileName = ""): Extracted {
  if (buf.length === 0) throw new DocExtractError("empty", "빈 파일입니다.");
  if (buf.length > MAX_UPLOAD_BYTES) throw new DocExtractError("too_large", `파일이 너무 큽니다(최대 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB).`);
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") return { kind: "pdf", pdfBase64: buf.toString("base64"), warnings: [] };
  if (isCfb(buf)) {
    const r = extractHwp(buf);
    return { kind: "hwp", text: tidyText(r.text), warnings: r.warnings };
  }
  if (isZip(buf)) {
    const files = readZip(buf);
    const mime = files.get("mimetype")?.toString("utf8").trim() ?? "";
    if (mime === "application/hwp+zip" || [...files.keys()].some(k => /^Contents\/section\d+\.xml$/i.test(k))) return { kind: "hwpx", text: tidyText(extractHwpx(files)), warnings: [] };
    if (files.has("word/document.xml")) return { kind: "docx", text: tidyText(extractDocx(files)), warnings: [] };
    throw new DocExtractError("unsupported", "읽을 수 없는 ZIP 문서입니다. HWP·HWPX·DOCX·PDF·TXT를 올려 주세요.");
  }
  const text = decodeText(buf);
  // 글자가 아닌 바이너리(그림 등)는 거절
  // eslint-disable-next-line no-control-regex -- 제어 문자 비율로 바이너리를 가린다
  const ctrl = (text.slice(0, 4000).match(/[\u0000-\u0008\u000e-\u001f]/g) ?? []).length;
  if (ctrl > 40) throw new DocExtractError("unsupported", `${fileName || "파일"}: 읽을 수 없는 형식입니다. HWP·HWPX·DOCX·PDF·TXT를 올려 주세요.`);
  return { kind: "txt", text: tidyText(text), warnings: [] };
}
