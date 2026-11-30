/**
 * 테스트용 작은 문서 만들기: OLE 복합 문서(CFB v3) + HWP 5 레코드, ZIP(HWPX·DOCX).
 * 실제 요강 파일은 저장소에 넣지 않는다. 형식 명세(MS-CFB, HWP 5.0 문서 형식)대로 최소한만 쓴다.
 */
import * as zlib from "zlib";

const END = 0xfffffffe;
const FREE = 0xffffffff;
const FATSECT = 0xfffffffd;
const NOSTREAM = 0xffffffff;

interface Node { name: string; type: 1 | 2 | 5; data?: Buffer; children: Node[] }

/** 경로 → 내용으로 CFB 파일을 만든다 (4096바이트 미만 스트림은 mini stream) */
export function buildCfb(streams: Record<string, Buffer>): Buffer {
  const root: Node = { name: "Root Entry", type: 5, children: [] };
  for (const [path, data] of Object.entries(streams)) {
    const parts = path.split("/");
    let cur = root;
    for (const p of parts.slice(0, -1)) {
      let next = cur.children.find(c => c.name === p && c.type === 1);
      if (!next) { next = { name: p, type: 1, children: [] }; cur.children.push(next); }
      cur = next;
    }
    cur.children.push({ name: parts[parts.length - 1], type: 2, data, children: [] });
  }
  // 디렉터리 순서 (root 0)
  const order: Node[] = [];
  const walk = (n: Node) => { order.push(n); n.children.forEach(walk); };
  walk(root);
  // mini stream
  const mini: Buffer[] = [];
  const miniFat: number[] = [];
  const miniStart = new Map<Node, number>();
  for (const n of order) {
    if (n.type !== 2 || !n.data || n.data.length >= 4096 || n.data.length === 0) continue;
    const count = Math.ceil(n.data.length / 64);
    const start = miniFat.length;
    miniStart.set(n, start);
    for (let i = 0; i < count; i++) miniFat.push(i === count - 1 ? END : start + i + 1);
    const padded = Buffer.alloc(count * 64);
    n.data.copy(padded);
    mini.push(padded);
  }
  const miniStream = Buffer.concat(mini);
  const dirSectors = Math.ceil((order.length * 128) / 512);
  const miniFatSectors = Math.ceil((miniFat.length * 4) / 512);
  const miniStreamSectors = Math.ceil(miniStream.length / 512);
  const big = order.filter(n => n.type === 2 && n.data && n.data.length >= 4096);
  const bigSectors = big.map(n => Math.ceil(n.data!.length / 512));
  const nonFat = dirSectors + miniFatSectors + miniStreamSectors + bigSectors.reduce((a, b) => a + b, 0);
  let fatSectors = 1;
  while (fatSectors * 128 < nonFat + fatSectors) fatSectors++;
  const fat: number[] = [];
  const chain = (start: number, count: number) => { for (let i = 0; i < count; i++) fat[start + i] = i === count - 1 ? END : start + i + 1; };
  for (let i = 0; i < fatSectors; i++) fat[i] = FATSECT;
  let next = fatSectors;
  const dirStart = next; chain(next, dirSectors); next += dirSectors;
  const miniFatStart = miniFatSectors > 0 ? next : END; if (miniFatSectors > 0) { chain(next, miniFatSectors); next += miniFatSectors; }
  const miniStreamStart = miniStreamSectors > 0 ? next : END; if (miniStreamSectors > 0) { chain(next, miniStreamSectors); next += miniStreamSectors; }
  const bigStart = new Map<Node, number>();
  big.forEach((n, i) => { bigStart.set(n, next); chain(next, bigSectors[i]); next += bigSectors[i]; });
  const total = next;
  // 헤더
  const header = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x3e, 0x18); header.writeUInt16LE(3, 0x1a); header.writeUInt16LE(0xfffe, 0x1c);
  header.writeUInt16LE(9, 0x1e); header.writeUInt16LE(6, 0x20);
  header.writeUInt32LE(fatSectors, 0x2c); header.writeUInt32LE(dirStart, 0x30); header.writeUInt32LE(4096, 0x38);
  header.writeUInt32LE(miniFatStart, 0x3c); header.writeUInt32LE(miniFatSectors, 0x40); header.writeUInt32LE(END, 0x44); header.writeUInt32LE(0, 0x48);
  for (let i = 0; i < 109; i++) header.writeUInt32LE(i < fatSectors ? i : FREE, 0x4c + 4 * i);
  const body = Buffer.alloc(total * 512);
  const sec = (n: number) => n * 512;
  const fatBuf = Buffer.alloc(fatSectors * 512, 0xff);
  for (let i = 0; i < total; i++) fatBuf.writeUInt32LE(fat[i] ?? FREE, i * 4);
  fatBuf.copy(body, 0);
  // 디렉터리: 형제는 오른쪽 사슬, 첫 자식은 child
  const idOf = new Map(order.map((n, i) => [n, i]));
  const dir = Buffer.alloc(dirSectors * 512);
  order.forEach((n, i) => {
    const off = i * 128;
    const name = Buffer.from(`${n.name}\0`, "utf16le");
    name.copy(dir, off);
    dir.writeUInt16LE(name.length, off + 0x40);
    dir[off + 0x42] = n.type;
    dir[off + 0x43] = 1;
    dir.writeUInt32LE(NOSTREAM, off + 0x44);
    dir.writeUInt32LE(NOSTREAM, off + 0x48);
    dir.writeUInt32LE(n.children.length > 0 ? idOf.get(n.children[0])! : NOSTREAM, off + 0x4c);
    let start = END;
    let size = 0;
    if (n.type === 5) { start = miniStreamStart; size = miniStream.length; }
    if (n.type === 2 && n.data) { size = n.data.length; start = size === 0 ? END : size < 4096 ? miniStart.get(n)! : bigStart.get(n)!; }
    dir.writeUInt32LE(start, off + 0x74);
    dir.writeUInt32LE(size, off + 0x78);
  });
  // 형제 연결은 모든 칸을 쓴 뒤에 (자식 칸이 나중에 써지며 덮지 않게)
  for (const n of order) n.children.forEach((c, ci) => { if (ci + 1 < n.children.length) dir.writeUInt32LE(idOf.get(n.children[ci + 1])!, idOf.get(c)! * 128 + 0x48); });
  // 빈 디렉터리 칸
  for (let i = order.length; i < dirSectors * 4; i++) { dir.writeUInt32LE(NOSTREAM, i * 128 + 0x44); dir.writeUInt32LE(NOSTREAM, i * 128 + 0x48); dir.writeUInt32LE(NOSTREAM, i * 128 + 0x4c); }
  dir.copy(body, sec(dirStart));
  if (miniFatSectors > 0) {
    const mf = Buffer.alloc(miniFatSectors * 512, 0xff);
    miniFat.forEach((v, i) => mf.writeUInt32LE(v, i * 4));
    mf.copy(body, sec(miniFatStart));
  }
  if (miniStreamSectors > 0) miniStream.copy(body, sec(miniStreamStart));
  big.forEach(n => n.data!.copy(body, sec(bigStart.get(n)!)));
  return Buffer.concat([header, body]);
}

/** HWP 레코드 하나 */
export function hwpRecord(tag: number, data: Buffer, level = 0): Buffer {
  if (data.length < 0xfff) {
    const h = Buffer.alloc(4);
    h.writeUInt32LE(((tag & 0x3ff) | (level << 10) | (data.length << 20)) >>> 0, 0);
    return Buffer.concat([h, data]);
  }
  const h = Buffer.alloc(8);
  h.writeUInt32LE(((tag & 0x3ff) | (level << 10) | (0xfff << 20)) >>> 0, 0);
  h.writeUInt32LE(data.length, 4);
  return Buffer.concat([h, data]);
}

/** 문단 글자 레코드 (\t는 HWP 탭 인라인 제어 8 WCHAR, {obj}는 확장 제어 8 WCHAR로 바꾼다) */
export function hwpParaText(text: string): Buffer {
  const parts: Buffer[] = [];
  const ctrl = (code: number) => { const b = Buffer.alloc(16); b.writeUInt16LE(code, 0); b.writeUInt16LE(code, 14); return b; };
  for (const piece of text.split(/(\t|\{obj\})/)) {
    if (piece === "\t") parts.push(ctrl(9));
    else if (piece === "{obj}") parts.push(ctrl(11));
    else if (piece) parts.push(Buffer.from(piece, "utf16le"));
  }
  const end = Buffer.alloc(2);
  end.writeUInt16LE(13, 0);
  parts.push(end);
  return hwpRecord(67, Buffer.concat(parts), 1);
}

/** 작은 HWP 5 문서: 문단들과 표 칸(칸마다 LIST_HEADER + 문단) */
export function buildHwp(opts: { paragraphs: string[]; cells?: string[]; compressed?: boolean; encrypted?: boolean; distribution?: boolean; preview?: string; sections?: number }): Buffer {
  const header = Buffer.alloc(256);
  header.write("HWP Document File", 0, "latin1");
  header.writeUInt32LE(0x05000300, 32);
  const compressed = opts.compressed !== false;
  header.writeUInt32LE((compressed ? 1 : 0) | (opts.encrypted ? 2 : 0) | (opts.distribution ? 4 : 0), 36);
  const streams: Record<string, Buffer> = { FileHeader: header };
  const n = opts.sections ?? 1;
  for (let s = 0; s < n; s++) {
    const recs: Buffer[] = [hwpRecord(66, Buffer.alloc(22))];
    for (const p of opts.paragraphs) recs.push(hwpParaText(s === 0 ? p : `${p} (${s + 1})`));
    for (const c of opts.cells ?? []) { recs.push(hwpRecord(72, Buffer.alloc(8), 2)); recs.push(hwpParaText(c)); }
    const raw = Buffer.concat(recs);
    streams[`BodyText/Section${s}`] = compressed ? zlib.deflateRawSync(raw) : raw;
  }
  if (opts.preview !== undefined) streams.PrvText = Buffer.from(opts.preview, "utf16le");
  return buildCfb(streams);
}

/** ZIP (store/deflate). CRC는 0 (읽는 쪽이 보지 않는다) */
export function buildZip(files: Record<string, string | Buffer>, deflate = true): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name, "utf8");
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const central = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(files).length;
  eocd.writeUInt16LE(count, 8); eocd.writeUInt16LE(count, 10); eocd.writeUInt32LE(central.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, eocd]);
}
