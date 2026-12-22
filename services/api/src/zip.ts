import { crc32, deflateRawSync } from "node:zlib";

/** LaunchBundle.files[].path pattern (stages.schema.json): relative, no leading slash, no "..". */
export const BUNDLE_PATH = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_.@ /-]+$/;
export const MAX_BUNDLE_FILES = 200;
export const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;

export interface ZipFile {
  path: string;
  data: string | Uint8Array;
}

/** Fixed DOS timestamp (1980-01-01 00:00) so the same files always produce the same bytes. */
const DOS_TIME = 0;
const DOS_DATE = 0x21;
const UNIX_FILE_ATTR = (0o100644 << 16) >>> 0;

const bytesOf = (d: string | Uint8Array): Uint8Array => (typeof d === "string" ? Buffer.from(d, "utf8") : d);

/** Throws when a path is not a valid bundle path. */
export function assertBundlePath(path: string): void {
  if (path.length < 1 || path.length > 300 || !BUNDLE_PATH.test(path) || path.endsWith("/")) throw new Error(`invalid bundle path: ${path.slice(0, 60)}`);
}

/**
 * Minimal ZIP writer (PKWARE APPNOTE 6.3.x, no zip64, no encryption). Each entry is deflated when that is
 * smaller, else stored. UTF-8 names (flag bit 11). Deterministic. No dependency beyond node:zlib.
 */
export function zip(files: readonly ZipFile[]): Buffer {
  if (files.length > MAX_BUNDLE_FILES) throw new Error("too many files");
  const seen = new Set<string>();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  let total = 0;
  for (const f of files) {
    assertBundlePath(f.path);
    if (seen.has(f.path)) throw new Error(`duplicate bundle path: ${f.path}`);
    seen.add(f.path);
    const raw = bytesOf(f.data);
    total += raw.length;
    if (total > MAX_BUNDLE_BYTES) throw new Error("bundle too large");
    const deflated = deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : Buffer.from(raw);
    const method = useDeflate ? 8 : 0;
    const name = Buffer.from(f.path, "utf8");
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // flags: UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: unix, spec 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(UNIX_FILE_ATTR, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);

    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}
