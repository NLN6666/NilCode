// FILE: designCanvasAccess.test.ts
// Purpose: The canvas is served on every host without Synara Pro: access is granted and the
//          library store accepts writes with no Pro entitlement registered.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  SYNARA_REMOTE_BUNDLE_ID,
  SYNARA_DESKTOP_BUNDLE_ID_ENV,
  SYNARA_PRODUCTION_BUNDLE_ID,
} from "@synara/shared/desktopIdentity";
import { afterEach, describe, expect, it, vi } from "vitest";

import { makeCanvasLibraryStore } from "./canvasLibraryStore";
import { designCanvasAccess, requireDesignCanvas } from "./designCanvasAccess";
import { registerProEntitlement } from "./proEntitlementRegistry";

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  registerProEntitlement(undefined);
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("design canvas access", () => {
  it.each([SYNARA_PRODUCTION_BUNDLE_ID, SYNARA_REMOTE_BUNDLE_ID])(
    "is granted on %s without Synara Pro",
    (bundleId) => {
      vi.stubEnv(SYNARA_DESKTOP_BUNDLE_ID_ENV, bundleId);
      registerProEntitlement({
        current: () => ({ pro: false, reason: "not-subscribed", validUntil: null }),
        refresh: async () => {},
        signedOut: () => {},
        observe: () => {},
      });
      expect(designCanvasAccess()).toEqual({ access: "granted" });
      expect(() => requireDesignCanvas()).not.toThrow();
    },
  );

  it("lets the library store write with no Pro entitlement registered", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "synara-canvas-open-"));
    directories.push(directory);
    const store = makeCanvasLibraryStore(directory);
    await store.create({ id: "work", title: "Work" });
    await store.update({ id: "work", title: "Renamed" });
    expect((await store.get("work")).title).toBe("Renamed");
  });
});
