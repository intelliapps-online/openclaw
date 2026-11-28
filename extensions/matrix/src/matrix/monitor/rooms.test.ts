import { describe, expect, it } from "vitest";
import { resolveMatrixRoomAliasFromDirectory, resolveMatrixRoomConfig } from "./rooms.js";

describe("resolveMatrixRoomConfig", () => {
  it("matches room IDs, not names", () => {
    const rooms = {
      "!room:example.org": { allow: true },
      "Project Room": { allow: true },
    };

    const byId = resolveMatrixRoomConfig({
      rooms,
      roomId: "!room:example.org",
    });
    expect(byId.allowed).toBe(true);
    expect(byId.matchKey).toBe("!room:example.org");

    const byName = resolveMatrixRoomConfig({
      rooms: { "Project Room": { allow: true } },
      roomId: "!different:example.org",
    });
    expect(byName.allowed).toBe(false);
    expect(byName.config).toBeUndefined();
  });

  it("matches alias keys only for the room ID the directory resolved", async () => {
    const rooms = { "#bound:example.org": { allow: true } };
    const client = {
      resolveRoom: async (alias: string) => {
        if (alias === "#bound:example.org") {
          return "!bound:example.org";
        }
        throw new Error("M_NOT_FOUND");
      },
    };

    expect(resolveMatrixRoomConfig({ rooms, roomId: "!bound:example.org" }).config).toBeUndefined();

    await expect(resolveMatrixRoomAliasFromDirectory(client, "#bound:example.org")).resolves.toBe(
      "!bound:example.org",
    );
    const bound = resolveMatrixRoomConfig({ rooms, roomId: "!bound:example.org" });
    expect(bound.allowed).toBe(true);
    expect(bound.matchKey).toBe("#bound:example.org");

    expect(resolveMatrixRoomConfig({ rooms, roomId: "!spoof:attacker.example" }).config).toBe(
      undefined,
    );

    await expect(
      resolveMatrixRoomAliasFromDirectory(client, "#missing:example.org"),
    ).resolves.toBeNull();
  });
});
