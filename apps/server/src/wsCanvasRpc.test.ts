// FILE: wsCanvasRpc.test.ts
// Purpose: The `canvas.*` RPCs and the canvas event stream serve without Synara Pro.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type CanvasStreamEvent, WS_METHODS, WsRpcError } from "@synara/contracts";
import { Effect, Fiber, Schema, Stream } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerProEntitlement } from "./proEntitlementRegistry";
import { makeCanvasRpcHandlers } from "./wsCanvasRpc";

const directories: string[] = [];
afterEach(async () => {
  registerProEntitlement(undefined);
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function setup() {
  const stateDir = await mkdtemp(path.join(tmpdir(), "synara-canvas-rpc-"));
  directories.push(stateDir);
  const handlers = makeCanvasRpcHandlers({
    stateDir,
    projectExists: () => Effect.succeed(true),
    guardEventStream: (_clientId, stream) => stream,
    toRpcError: (cause, fallbackMessage) =>
      Schema.is(WsRpcError)(cause) ? cause : new WsRpcError({ message: fallbackMessage }),
  });
  return { stateDir, handlers };
}

describe("canvas RPCs", () => {
  it("cover exactly the canvas.* methods", async () => {
    const { handlers } = await setup();
    const canvasMethods = Object.values(WS_METHODS).filter((method) =>
      method.startsWith("canvas."),
    );
    expect(Object.keys(handlers).toSorted()).toEqual(canvasMethods.toSorted());
  });

  it("serve writes, reads and the event stream without Synara Pro", async () => {
    registerProEntitlement({
      current: () => ({ pro: false, reason: "not-subscribed", validUntil: null }),
      refresh: async () => {},
      signedOut: () => {},
      observe: () => {},
    });
    const { handlers } = await setup();
    const events: CanvasStreamEvent[] = [];
    const fiber = Effect.runFork(
      Stream.runForEach(
        handlers[WS_METHODS.subscribeCanvasEvents](undefined, { clientId: 1 }),
        (event) => Effect.sync(() => events.push(event)),
      ),
    );
    try {
      await vi.waitFor(() => expect(events).toEqual([{ type: "changed" }]));
      await Effect.runPromise(handlers[WS_METHODS.canvasCreate]({ id: "work", title: "Work" }));
      await vi.waitFor(() => expect(events.length).toBeGreaterThan(1));
      const listed = await Effect.runPromise(handlers[WS_METHODS.canvasList]({}));
      expect(listed.works.map((work) => work.id)).toEqual(["work"]);
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber));
    }
  });
});
