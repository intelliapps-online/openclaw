import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import * as tar from "tar";

const ZERO_CHUNK = Buffer.alloc(1024 * 1024);

export async function writeZeroFile(filePath: string, bytes: number): Promise<void> {
  const handle = await fs.open(filePath, "w");
  try {
    let remaining = bytes;
    while (remaining > 0) {
      const slice = remaining >= ZERO_CHUNK.length ? ZERO_CHUNK : ZERO_CHUNK.subarray(0, remaining);
      const { bytesWritten } = await handle.write(slice);
      remaining -= bytesWritten;
    }
  } finally {
    await handle.close();
  }
}

/**
 * Build a tar.gz whose uncompressed payload is `payloadBytes` of zeros.
 * Gzip of zeros is tiny, so the archive is a decompression bomb.
 */
export async function createGzipBombArchive(params: {
  directory: string;
  fileName: string;
  payloadBytes: number;
}): Promise<{ archivePath: string; compressedBytes: number; payloadBytes: number }> {
  const srcDir = path.join(params.directory, "src");
  const packageDir = path.join(srcDir, "package");
  await fs.mkdir(packageDir, { recursive: true });
  await writeZeroFile(path.join(packageDir, "bomb.txt"), params.payloadBytes);

  const tarPath = path.join(params.directory, `${params.fileName}.raw.tar`);
  await tar.c({ cwd: srcDir, file: tarPath }, ["package"]);

  const archivePath = path.join(params.directory, params.fileName);
  await pipeline(
    createReadStream(tarPath),
    createGzip({ level: 9 }),
    createWriteStream(archivePath),
  );
  const compressedBytes = (await fs.stat(archivePath)).size;
  await fs.rm(tarPath, { force: true });
  await fs.rm(srcDir, { recursive: true, force: true });
  return { archivePath, compressedBytes, payloadBytes: params.payloadBytes };
}

export async function createPlainTarArchive(params: {
  directory: string;
  fileName: string;
  payloadBytes: number;
}): Promise<{ archivePath: string; payloadBytes: number }> {
  const srcDir = path.join(params.directory, "plain-src");
  const packageDir = path.join(srcDir, "package");
  await fs.mkdir(packageDir, { recursive: true });
  await writeZeroFile(path.join(packageDir, "bomb.txt"), params.payloadBytes);
  const archivePath = path.join(params.directory, params.fileName);
  await tar.c({ cwd: srcDir, file: archivePath }, ["package"]);
  await fs.rm(srcDir, { recursive: true, force: true });
  return { archivePath, payloadBytes: params.payloadBytes };
}

/**
 * Highest size observed for `filePath` while `run` is in flight and until the
 * size stops growing afterwards. Refusal that still lets the body be written
 * fails a later `=== 0` check, including when the write continues after the
 * extraction promise rejects or the file is deleted once the call returns.
 */
export async function maxFileSizeDuring(
  readSize: () => Promise<number>,
  run: () => Promise<void>,
  opts?: { idleMs?: number; maxWaitMs?: number },
): Promise<number> {
  const idleMs = opts?.idleMs ?? 400;
  const maxWaitMs = opts?.maxWaitMs ?? 90_000;
  let max = 0;
  const sample = async () => {
    max = Math.max(max, await readSize());
  };

  let stop = false;
  const poll = (async () => {
    while (!stop) {
      await sample();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })();

  try {
    await run();
  } finally {
    const started = Date.now();
    let stableFor = 0;
    let previous = -1;
    while (Date.now() - started < maxWaitMs) {
      await sample();
      if (max === previous) {
        stableFor += 25;
        if (stableFor >= idleMs) {
          break;
        }
      } else {
        stableFor = 0;
        previous = max;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    stop = true;
    await poll;
    await sample();
  }
  return max;
}
