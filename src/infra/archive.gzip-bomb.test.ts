import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractArchive } from "./archive.js";

let fixtureRoot = "";
let fixtureCount = 0;

const PAYLOAD_BYTES = 1024 * 1024;
const EXTRACTED_BUDGET_BYTES = 64 * 1024;

beforeAll(async () => {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-archive-gzip-bomb-"));
});

afterAll(async () => {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
});

async function makeTempDir(prefix: string) {
  const dir = path.join(fixtureRoot, `${prefix}-${fixtureCount++}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(name.length, 100), "utf8");
  header.write("0000644\0", 100);
  header.write("0001750\0", 108);
  header.write("0001750\0", 116);
  header.write(size.toString(8).padStart(11, "0"), 124);
  header.write("00000000000", 136);
  header.fill(0x20, 148, 156);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  let checksum = 0;
  for (let i = 0; i < 512; i++) {
    checksum += header[i] ?? 0;
  }
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

function gzipBomb(name: string, body: Buffer): Buffer {
  const header = tarHeader(name, body.length);
  const pad = (512 - (body.length % 512)) % 512;
  const tail = Buffer.alloc(pad + 1024, 0);
  return zlib.gzipSync(Buffer.concat([header, body, tail]), { level: 9 });
}

async function expectBoundedRejection(params: {
  archivePath: string;
  destDir: string;
  archiveBytes: number;
  stripComponents: number;
}) {
  let thrown = "";
  try {
    await extractArchive({
      archivePath: params.archivePath,
      destDir: params.destDir,
      timeoutMs: 15_000,
      kind: "tar",
      stripComponents: params.stripComponents,
      tarGzip: true,
      limits: {
        maxExtractedBytes: EXTRACTED_BUDGET_BYTES,
        maxEntryBytes: EXTRACTED_BUDGET_BYTES,
      },
    });
  } catch (err) {
    thrown = err instanceof Error ? err.message : String(err);
  }
  const written = await directoryFileBytes(params.destDir);
  expect(
    written,
    `extracted ${written} bytes from a ${params.archiveBytes}-byte gzip archive`,
  ).toBeLessThanOrEqual(EXTRACTED_BUDGET_BYTES);
  expect(thrown).toMatch(/archive (entry )?extracted size exceeds limit/);
}

async function directoryFileBytes(root: string): Promise<number> {
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) {
      continue;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (entry.isFile()) {
        const stat = await fs.stat(full);
        total += stat.size;
      }
    }
  }
  return total;
}

async function writeBomb(name: string, body: Buffer) {
  const workDir = await makeTempDir("bomb");
  const archivePath = path.join(workDir, "skill.tar.gz");
  const archive = gzipBomb(name, body);
  await fs.writeFile(archivePath, archive);
  const destDir = path.join(workDir, "out");
  await fs.mkdir(destDir);
  return { archivePath, destDir, archive };
}

describe("tar gzip bomb extraction bounds", () => {
  it("keeps a dot-segment entry inside the extracted-byte budget when strip leaves a file", async () => {
    const { archivePath, destDir, archive } = await writeBomb(
      "./bomb.bin",
      Buffer.alloc(PAYLOAD_BYTES, 0),
    );
    expect(archive.length).toBeLessThan(EXTRACTED_BUDGET_BYTES);
    await expectBoundedRejection({
      archivePath,
      destDir,
      archiveBytes: archive.length,
      stripComponents: 1,
    });
  });

  it("keeps a nested dot-segment entry inside the extracted-byte budget", async () => {
    const { archivePath, destDir, archive } = await writeBomb(
      "pkg/./bomb.bin",
      Buffer.alloc(PAYLOAD_BYTES, 0),
    );
    expect(archive.length).toBeLessThan(EXTRACTED_BUDGET_BYTES);
    await expectBoundedRejection({
      archivePath,
      destDir,
      archiveBytes: archive.length,
      stripComponents: 2,
    });
  });

  it("counts an entry that strips to an empty path against the extracted-byte budget", async () => {
    const { archivePath, destDir, archive } = await writeBomb(
      "bomb.bin",
      Buffer.alloc(PAYLOAD_BYTES, 0),
    );
    expect(archive.length).toBeLessThan(EXTRACTED_BUDGET_BYTES);
    await expectBoundedRejection({
      archivePath,
      destDir,
      archiveBytes: archive.length,
      stripComponents: 1,
    });
  });

  it("still extracts a small dot-segment archive inside the budget", async () => {
    const { archivePath, destDir } = await writeBomb("./hello.txt", Buffer.from("hi"));

    await extractArchive({
      archivePath,
      destDir,
      timeoutMs: 15_000,
      kind: "tar",
      stripComponents: 1,
      tarGzip: true,
      limits: { maxExtractedBytes: EXTRACTED_BUDGET_BYTES, maxEntryBytes: EXTRACTED_BUDGET_BYTES },
    });

    await expect(fs.readFile(path.join(destDir, "hello.txt"), "utf8")).resolves.toBe("hi");
  });

  it("rejects an over-budget gzip entry when strip components is zero", async () => {
    const { archivePath, destDir, archive } = await writeBomb(
      "package/bomb.bin",
      Buffer.alloc(PAYLOAD_BYTES, 0),
    );
    expect(archive.length).toBeLessThan(EXTRACTED_BUDGET_BYTES);
    await expectBoundedRejection({
      archivePath,
      destDir,
      archiveBytes: archive.length,
      stripComponents: 0,
    });
  });
});
