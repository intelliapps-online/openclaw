import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import JSZip from "jszip";
import * as tar from "tar";
import {
  resolveArchiveOutputPath,
  stripArchivePath,
  stripTarEntryPath,
  validateArchiveEntryPath,
} from "./archive-path.js";

export type ArchiveKind = "tar" | "zip";

export type ArchiveLogger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

export type ArchiveExtractLimits = {
  /**
   * Max archive file bytes (compressed). Primarily protects zip extraction
   * because we currently read the whole archive into memory for parsing.
   */
  maxArchiveBytes?: number;
  /** Max number of extracted entries (files + dirs). */
  maxEntries?: number;
  /** Max extracted bytes (sum of all files). */
  maxExtractedBytes?: number;
  /** Max extracted bytes for a single file entry. */
  maxEntryBytes?: number;
};

/** @internal */
export const DEFAULT_MAX_ARCHIVE_BYTES_ZIP = 256 * 1024 * 1024;
/** @internal */
export const DEFAULT_MAX_ENTRIES = 50_000;
/** @internal */
export const DEFAULT_MAX_EXTRACTED_BYTES = 512 * 1024 * 1024;
/** @internal */
export const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024 * 1024;

const ERROR_ARCHIVE_SIZE_EXCEEDS_LIMIT = "archive size exceeds limit";
const ERROR_ARCHIVE_ENTRY_COUNT_EXCEEDS_LIMIT = "archive entry count exceeds limit";
const ERROR_ARCHIVE_ENTRY_EXTRACTED_SIZE_EXCEEDS_LIMIT =
  "archive entry extracted size exceeds limit";
const ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT = "archive extracted size exceeds limit";

const TAR_SUFFIXES = [".tgz", ".tar.gz", ".tar"];

export function resolveArchiveKind(filePath: string): ArchiveKind | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".zip")) {
    return "zip";
  }
  if (TAR_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
    return "tar";
  }
  return null;
}

export async function resolvePackedRootDir(extractDir: string): Promise<string> {
  const direct = path.join(extractDir, "package");
  try {
    const stat = await fs.stat(direct);
    if (stat.isDirectory()) {
      return direct;
    }
  } catch {
    // ignore
  }

  const entries = await fs.readdir(extractDir, { withFileTypes: true });
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  if (dirs.length !== 1) {
    throw new Error(`unexpected archive layout (dirs: ${dirs.join(", ")})`);
  }
  const onlyDir = dirs[0];
  if (!onlyDir) {
    throw new Error("unexpected archive layout (no package dir found)");
  }
  return path.join(extractDir, onlyDir);
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

type ResolvedArchiveExtractLimits = Required<ArchiveExtractLimits>;

function clampLimit(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const v = Math.floor(value);
  return v > 0 ? v : undefined;
}

function resolveExtractLimits(limits?: ArchiveExtractLimits): ResolvedArchiveExtractLimits {
  // Defaults: defensive, but should not break normal installs.
  return {
    maxArchiveBytes: clampLimit(limits?.maxArchiveBytes) ?? DEFAULT_MAX_ARCHIVE_BYTES_ZIP,
    maxEntries: clampLimit(limits?.maxEntries) ?? DEFAULT_MAX_ENTRIES,
    maxExtractedBytes: clampLimit(limits?.maxExtractedBytes) ?? DEFAULT_MAX_EXTRACTED_BYTES,
    maxEntryBytes: clampLimit(limits?.maxEntryBytes) ?? DEFAULT_MAX_ENTRY_BYTES,
  };
}

function assertArchiveEntryCountWithinLimit(
  entryCount: number,
  limits: ResolvedArchiveExtractLimits,
) {
  if (entryCount > limits.maxEntries) {
    throw new Error(ERROR_ARCHIVE_ENTRY_COUNT_EXCEEDS_LIMIT);
  }
}

function createByteBudgetTracker(limits: ResolvedArchiveExtractLimits): {
  startEntry: () => void;
  addBytes: (bytes: number) => void;
  addEntrySize: (size: number) => void;
} {
  let entryBytes = 0;
  let extractedBytes = 0;

  const addBytes = (bytes: number) => {
    const b = Math.max(0, Math.floor(bytes));
    if (b === 0) {
      return;
    }
    entryBytes += b;
    if (entryBytes > limits.maxEntryBytes) {
      throw new Error(ERROR_ARCHIVE_ENTRY_EXTRACTED_SIZE_EXCEEDS_LIMIT);
    }
    extractedBytes += b;
    if (extractedBytes > limits.maxExtractedBytes) {
      throw new Error(ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT);
    }
  };

  return {
    startEntry() {
      entryBytes = 0;
    },
    addBytes,
    addEntrySize(size: number) {
      const s = Math.max(0, Math.floor(size));
      if (s > limits.maxEntryBytes) {
        throw new Error(ERROR_ARCHIVE_ENTRY_EXTRACTED_SIZE_EXCEEDS_LIMIT);
      }
      // Note: tar budgets are based on the header-declared size.
      addBytes(s);
    },
  };
}

function createExtractBudgetTransform(params: {
  onChunkBytes: (bytes: number) => void;
}): Transform {
  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        const buf = chunk instanceof Buffer ? chunk : Buffer.from(chunk as Uint8Array);
        params.onChunkBytes(buf.byteLength);
        callback(null, buf);
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });
}

type ZipEntry = {
  name: string;
  dir: boolean;
  unixPermissions?: number;
  nodeStream?: () => NodeJS.ReadableStream;
  async: (type: "nodebuffer") => Promise<Buffer>;
};

async function readZipEntryStream(entry: ZipEntry): Promise<NodeJS.ReadableStream> {
  if (typeof entry.nodeStream === "function") {
    return entry.nodeStream();
  }
  // Old JSZip: fall back to buffering, but still extract via a stream.
  const buf = await entry.async("nodebuffer");
  return Readable.from(buf);
}

async function extractZip(params: {
  archivePath: string;
  destDir: string;
  stripComponents?: number;
  limits?: ArchiveExtractLimits;
}): Promise<void> {
  const limits = resolveExtractLimits(params.limits);
  const stat = await fs.stat(params.archivePath);
  if (stat.size > limits.maxArchiveBytes) {
    throw new Error(ERROR_ARCHIVE_SIZE_EXCEEDS_LIMIT);
  }

  const buffer = await fs.readFile(params.archivePath);
  const zip = await JSZip.loadAsync(buffer);
  const entries = Object.values(zip.files) as ZipEntry[];
  const strip = Math.max(0, Math.floor(params.stripComponents ?? 0));

  assertArchiveEntryCountWithinLimit(entries.length, limits);

  const budget = createByteBudgetTracker(limits);

  for (const entry of entries) {
    validateArchiveEntryPath(entry.name);

    const relPath = stripArchivePath(entry.name, strip);
    if (!relPath) {
      continue;
    }
    validateArchiveEntryPath(relPath);

    const outPath = resolveArchiveOutputPath({
      rootDir: params.destDir,
      relPath,
      originalPath: entry.name,
    });
    if (entry.dir) {
      await fs.mkdir(outPath, { recursive: true });
      continue;
    }

    await fs.mkdir(path.dirname(outPath), { recursive: true });
    budget.startEntry();
    const readable = await readZipEntryStream(entry);

    try {
      await pipeline(
        readable,
        createExtractBudgetTransform({ onChunkBytes: budget.addBytes }),
        createWriteStream(outPath),
      );
    } catch (err) {
      await fs.unlink(outPath).catch(() => undefined);
      throw err;
    }

    // Best-effort permission restore for zip entries created on unix.
    if (typeof entry.unixPermissions === "number") {
      const mode = entry.unixPermissions & 0o777;
      if (mode !== 0) {
        await fs.chmod(outPath, mode).catch(() => undefined);
      }
    }
  }
}

type TarEntryInfo = { path: string; type: string; size: number };

function readTarEntryInfo(entry: unknown): TarEntryInfo {
  const p =
    typeof entry === "object" && entry !== null && "path" in entry
      ? String((entry as { path: unknown }).path)
      : "";
  const t =
    typeof entry === "object" && entry !== null && "type" in entry
      ? String((entry as { type: unknown }).type)
      : "";
  const s =
    typeof entry === "object" &&
    entry !== null &&
    "size" in entry &&
    typeof (entry as { size?: unknown }).size === "number" &&
    Number.isFinite((entry as { size: number }).size)
      ? Math.max(0, Math.floor((entry as { size: number }).size))
      : 0;
  return { path: p, type: t, size: s };
}

// Tar framing beyond entry bodies: header block, body padding and pax/longname
// metadata per entry, plus end-of-archive blocks, record padding and a global
// pax header. Generous so real archives never reach the stream cap.
const TAR_ENTRY_OVERHEAD_BYTES = 4 * 1024;
const TAR_FIXED_OVERHEAD_BYTES = 2 * 1024 * 1024;
// Same default node-tar applies when it decompresses archives itself.
const TAR_MAX_DECOMPRESSION_RATIO = 1000;
const ERROR_ARCHIVE_DECOMPRESSION_RATIO_EXCEEDS_LIMIT = "archive decompression ratio exceeds limit";

function resolveMaxTarStreamBytes(limits: ResolvedArchiveExtractLimits): number {
  return (
    limits.maxExtractedBytes +
    limits.maxEntries * TAR_ENTRY_OVERHEAD_BYTES +
    TAR_FIXED_OVERHEAD_BYTES
  );
}

function isGzipMagic(buf: Uint8Array): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

async function readArchiveMagic(filePath: string): Promise<Buffer> {
  const handle = await fs.open(filePath, "r");
  try {
    const buf = Buffer.alloc(2);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function extractTar(params: {
  archivePath: string;
  destDir: string;
  stripComponents?: number;
  limits?: ArchiveExtractLimits;
  signal: AbortSignal;
}): Promise<void> {
  const strip = Math.max(0, Math.floor(params.stripComponents ?? 0));
  const limits = resolveExtractLimits(params.limits);
  const maxStreamBytes = resolveMaxTarStreamBytes(limits);
  let entryCount = 0;
  const budget = createByteBudgetTracker(limits);

  const unpack = new tar.Unpack({
    cwd: params.destDir,
    strip,
    preservePaths: false,
    strict: true,
    // We decompress gzip ourselves under a hard byte cap; tar must not
    // decompress anything on its own.
    brotli: false,
    zstd: false,
    onReadEntry(entry) {
      const info = readTarEntryInfo(entry);

      try {
        validateArchiveEntryPath(info.path);

        // Charge every entry before deciding whether strip drops it: tar
        // still decompresses the body of entries it does not write.
        entryCount += 1;
        assertArchiveEntryCountWithinLimit(entryCount, limits);
        budget.addEntrySize(info.size);

        const relPath = stripTarEntryPath(info.path, strip);
        if (!relPath) {
          return;
        }
        validateArchiveEntryPath(relPath);
        resolveArchiveOutputPath({
          rootDir: params.destDir,
          relPath,
          originalPath: info.path,
        });

        if (
          info.type === "SymbolicLink" ||
          info.type === "Link" ||
          info.type === "BlockDevice" ||
          info.type === "CharacterDevice" ||
          info.type === "FIFO" ||
          info.type === "Socket"
        ) {
          throw new Error(`tar entry is a link: ${info.path}`);
        }
      } catch (err) {
        unpack.abort(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });

  let closed = false;
  const finished = new Promise<void>((resolve, reject) => {
    unpack.on("error", reject);
    unpack.on("close", () => {
      closed = true;
      resolve();
    });
  });
  finished.catch(() => undefined);

  // tar buffers (and repeatedly re-concatenates) anything written after the
  // end-of-archive marker, so stop feeding it as soon as it reports EOF.
  // With backpressure honored, "eof" always fires before the next "drain".
  let sawEof = false;
  unpack.on("eof", () => {
    sawEof = true;
  });

  const gzipped = isGzipMagic(await readArchiveMagic(params.archivePath));
  const source = createReadStream(params.archivePath);
  const gunzip = gzipped ? zlib.createGunzip() : undefined;
  if (gunzip) {
    source.on("error", (err) => gunzip.destroy(err));
    source.pipe(gunzip);
  }
  const input: Readable = gunzip ?? source;

  let streamBytes = 0;
  try {
    for await (const chunk of input) {
      if (sawEof || closed) {
        break;
      }
      params.signal.throwIfAborted();
      const buf = chunk as Buffer;
      if (streamBytes === 0 && gzipped && isGzipMagic(buf)) {
        throw new Error("tar archive uses nested compression");
      }
      streamBytes += buf.byteLength;
      if (streamBytes > maxStreamBytes) {
        throw new Error(ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT);
      }
      if (gzipped && streamBytes > source.bytesRead * TAR_MAX_DECOMPRESSION_RATIO) {
        throw new Error(ERROR_ARCHIVE_DECOMPRESSION_RATIO_EXCEEDS_LIMIT);
      }
      if (!unpack.write(buf)) {
        await Promise.race([once(unpack, "drain", { signal: params.signal }), finished]);
      }
    }
    params.signal.throwIfAborted();
    if (!closed) {
      unpack.end();
    }
    await finished;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (!closed) {
      unpack.abort(error);
    }
    // Surface tar's own failure (e.g. a budget abort) over a follow-on error.
    await finished;
    throw error;
  } finally {
    source.destroy();
    gunzip?.destroy();
  }
}

export async function extractArchive(params: {
  archivePath: string;
  destDir: string;
  timeoutMs: number;
  kind?: ArchiveKind;
  stripComponents?: number;
  /** Gzip is detected from the archive header; kept for caller compatibility. */
  tarGzip?: boolean;
  limits?: ArchiveExtractLimits;
  logger?: ArchiveLogger;
}): Promise<void> {
  const kind = params.kind ?? resolveArchiveKind(params.archivePath);
  if (!kind) {
    throw new Error(`unsupported archive: ${params.archivePath}`);
  }

  const label = kind === "zip" ? "extract zip" : "extract tar";
  if (kind === "tar") {
    const controller = new AbortController();
    try {
      await withTimeout(
        extractTar({
          archivePath: params.archivePath,
          destDir: params.destDir,
          stripComponents: params.stripComponents,
          limits: params.limits,
          signal: controller.signal,
        }),
        params.timeoutMs,
        label,
      );
    } finally {
      // Stop feeding tar once the caller has given up (timeout or failure).
      controller.abort();
    }
    return;
  }

  await withTimeout(
    extractZip({
      archivePath: params.archivePath,
      destDir: params.destDir,
      stripComponents: params.stripComponents,
      limits: params.limits,
    }),
    params.timeoutMs,
    label,
  );
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readJsonFile<T>(filePath: string): Promise<T> {
  const raw = await fs.readFile(filePath, "utf-8");
  return JSON.parse(raw) as T;
}
