import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  setTempStateDir,
  writeDownloadSkill,
} from "../agents/skills-install.download-test-utils.js";
import { installSkill } from "../agents/skills-install.js";
import { extractSignalCliArchive } from "../commands/signal-install.js";
import {
  createGzipBombArchive,
  createPlainTarArchive,
  maxFileSizeDuring,
} from "../test-utils/gzip-bomb-archive.js";
import { DEFAULT_MAX_ENTRY_BYTES, extractArchive } from "./archive.js";

const fetchWithSsrFGuardMock = vi.fn();

vi.mock("./net/fetch-guard.js", () => ({
  fetchWithSsrFGuard: (...args: unknown[]) => fetchWithSsrFGuardMock(...args),
}));

const EXPLICIT_ENTRY_LIMIT = 32 * 1024;
const EXPLICIT_PAYLOAD_BYTES = 4 * 1024 * 1024;
const OVER_DEFAULT_ENTRY_BYTES = DEFAULT_MAX_ENTRY_BYTES + 64 * 1024;

let fixtureRoot = "";
let smallGzip: { archivePath: string; compressedBytes: number; payloadBytes: number };
let smallPlain: { archivePath: string; payloadBytes: number };
let defaultGzip: { archivePath: string; compressedBytes: number; payloadBytes: number };

function bombFile(root: string): string {
  return path.join(root, "package", "bomb.txt");
}

async function assertOverBudgetEntryNotWritten(
  root: string,
  run: () => Promise<void>,
): Promise<void> {
  const observed = await maxFileSizeDuring(
    () =>
      fs.stat(bombFile(root)).then(
        (stat) => (stat.isFile() ? stat.size : 0),
        () => 0,
      ),
    run,
  );
  const leftBehind = await fs.stat(bombFile(root)).then(
    (stat) => (stat.isFile() ? stat.size : 0),
    () => 0,
  );
  expect(observed).toBe(0);
  expect(leftBehind).toBe(0);
}

beforeAll(async () => {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gzip-bomb-"));
  const smallDir = path.join(fixtureRoot, "small");
  const plainDir = path.join(fixtureRoot, "plain");
  const defaultDir = path.join(fixtureRoot, "default");
  await fs.mkdir(smallDir);
  await fs.mkdir(plainDir);
  await fs.mkdir(defaultDir);
  smallGzip = await createGzipBombArchive({
    directory: smallDir,
    fileName: "bomb.tar.gz",
    payloadBytes: EXPLICIT_PAYLOAD_BYTES,
  });
  smallPlain = await createPlainTarArchive({
    directory: plainDir,
    fileName: "bomb.tar",
    payloadBytes: EXPLICIT_PAYLOAD_BYTES,
  });
  defaultGzip = await createGzipBombArchive({
    directory: defaultDir,
    fileName: "bomb.tar.gz",
    payloadBytes: OVER_DEFAULT_ENTRY_BYTES,
  });
  expect(smallGzip.compressedBytes * 100).toBeLessThan(smallGzip.payloadBytes);
  expect(defaultGzip.compressedBytes * 100).toBeLessThan(defaultGzip.payloadBytes);
  expect(defaultGzip.compressedBytes).toBeLessThan(1024 * 1024);
}, 180_000);

afterAll(async () => {
  if (fixtureRoot) {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

describe("extractArchive gzip bomb limits", () => {
  it("does not write a gzip bomb past the extracted-byte budget (explicit gzip)", async () => {
    const destDir = path.join(fixtureRoot, "out-gzip-explicit");
    await fs.mkdir(destDir);
    await assertOverBudgetEntryNotWritten(destDir, async () => {
      await expect(
        extractArchive({
          archivePath: smallGzip.archivePath,
          destDir,
          timeoutMs: 60_000,
          kind: "tar",
          tarGzip: true,
          limits: {
            maxEntryBytes: EXPLICIT_ENTRY_LIMIT,
            maxExtractedBytes: EXPLICIT_ENTRY_LIMIT,
          },
        }),
      ).rejects.toThrow(/archive (entry )?extracted size exceeds limit|decompression/i);
    });
  });

  it("does not write a gzip bomb past the extracted-byte budget when gzip is only sniffed", async () => {
    const destDir = path.join(fixtureRoot, "out-gzip-sniff");
    await fs.mkdir(destDir);
    const archivePath = path.join(fixtureRoot, "sniff.tgz");
    await fs.copyFile(smallGzip.archivePath, archivePath);
    await assertOverBudgetEntryNotWritten(destDir, async () => {
      await expect(
        extractArchive({
          archivePath,
          destDir,
          timeoutMs: 60_000,
          limits: {
            maxEntryBytes: EXPLICIT_ENTRY_LIMIT,
            maxExtractedBytes: EXPLICIT_ENTRY_LIMIT,
          },
        }),
      ).rejects.toThrow(/archive (entry )?extracted size exceeds limit|decompression/i);
    });
  });

  it("does not write an over-budget tar entry when the archive is not gzip-compressed", async () => {
    const destDir = path.join(fixtureRoot, "out-plain");
    await fs.mkdir(destDir);
    await assertOverBudgetEntryNotWritten(destDir, async () => {
      await expect(
        extractArchive({
          archivePath: smallPlain.archivePath,
          destDir,
          timeoutMs: 60_000,
          kind: "tar",
          limits: {
            maxEntryBytes: EXPLICIT_ENTRY_LIMIT,
            maxExtractedBytes: EXPLICIT_ENTRY_LIMIT,
          },
        }),
      ).rejects.toThrow(/archive (entry )?extracted size exceeds limit/i);
    });
  });

  it("enforces the default entry budget on a small gzip bomb", async () => {
    const destDir = path.join(fixtureRoot, "out-default");
    await fs.mkdir(destDir);
    await assertOverBudgetEntryNotWritten(destDir, async () => {
      await expect(
        extractArchive({
          archivePath: defaultGzip.archivePath,
          destDir,
          timeoutMs: 120_000,
          kind: "tar",
          tarGzip: true,
        }),
      ).rejects.toThrow(/archive (entry )?extracted size exceeds limit|decompression/i);
    });
  });
});

describe("product archive installs reject gzip bombs", () => {
  it("does not extract a third-party skill download past the default entry budget", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(fixtureRoot, "skill-"));
    const stateDir = setTempStateDir(workspaceDir);
    const targetDir = path.join(stateDir, "tools", "gzip-bomb", "target");
    const url = "https://example.invalid/bomb.tar.gz";
    const archiveBytes = await fs.readFile(defaultGzip.archivePath);
    fetchWithSsrFGuardMock.mockResolvedValue({
      response: new Response(new Uint8Array(archiveBytes), { status: 200 }),
      release: async () => undefined,
    });
    await writeDownloadSkill({
      workspaceDir,
      name: "gzip-bomb",
      installId: "dl",
      url,
      archive: "tar.gz",
      targetDir,
    });

    let result: Awaited<ReturnType<typeof installSkill>> | undefined;
    const observed = await maxFileSizeDuring(
      () =>
        fs.stat(bombFile(targetDir)).then(
          (stat) => (stat.isFile() ? stat.size : 0),
          () => 0,
        ),
      async () => {
        result = await installSkill({
          workspaceDir,
          skillName: "gzip-bomb",
          installId: "dl",
          timeoutMs: 120_000,
        });
      },
    );

    expect(result?.ok).toBe(false);
    const downloaded = path.join(targetDir, "bomb.tar.gz");
    const downloadedStat = await fs.stat(downloaded);
    expect(downloadedStat.size).toBeLessThan(1024 * 1024);
    expect(downloadedStat.size * 100).toBeLessThan(defaultGzip.payloadBytes);
    expect(observed).toBe(0);
  });

  it("does not extract a signal-cli archive past the default entry budget", async () => {
    const archivePath = path.join(fixtureRoot, "signal-bomb.tar.gz");
    await fs.copyFile(defaultGzip.archivePath, archivePath);
    const installRoot = path.join(fixtureRoot, "signal-root");
    await fs.mkdir(installRoot);
    await assertOverBudgetEntryNotWritten(installRoot, async () => {
      await expect(extractSignalCliArchive(archivePath, installRoot, 120_000)).rejects.toThrow(
        /archive (entry )?extracted size exceeds limit|decompression/i,
      );
    });
  });
});
