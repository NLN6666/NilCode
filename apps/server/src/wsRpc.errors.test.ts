import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { MateServiceError } from "./mates/Services/MateService";
import { ChatRecapServiceError } from "./chatRecaps/Services/ChatRecapService";
import { createPresentableLocalPreviewGrant, toWsRpcError } from "./wsRpc";
import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  OrchestrationCommandTimeoutError,
  ProviderDeliveryRecoveryError,
} from "./orchestration/Errors";

describe("Alto access errors", () => {
  it.each([
    ["billing-pending", "BILLING_PENDING", true],
    ["billing-unavailable", "BILLING_UNAVAILABLE", true],
    ["sign-in-required", "SIGN_IN_REQUIRED", false],
    ["subscription-required", "SUBSCRIPTION_REQUIRED", false],
  ] as const)("preserves %s for Mates and Inbox", (code, wireCode, retryable) => {
    for (const ServiceError of [MateServiceError, ChatRecapServiceError]) {
      const error = new ServiceError({ code, message: "Access check" });
      expect(toWsRpcError(error, "Failed")).toMatchObject({ code: wireCode, retryable });
    }
  });
});

describe("orchestration RPC rejection evidence", () => {
  it.each([
    ["stop-required", "PROVIDER_DELIVERY_STOP_REQUIRED"],
    ["stop-unconfirmed", "PROVIDER_DELIVERY_STOP_UNCONFIRMED"],
  ] as const)("preserves the %s recovery refusal for native clients", (reason, code) => {
    const error = new ProviderDeliveryRecoveryError({ reason });
    expect(toWsRpcError(error, "Recovery failed")).toMatchObject({
      code,
      message: error.message,
      retryable: false,
    });
  });
  it.each([
    new OrchestrationCommandInvariantError({
      commandType: "thread.turn.start",
      detail: "Task is unavailable",
    }),
    new OrchestrationCommandPreviouslyRejectedError({
      commandId: "compact",
      detail: "Task was unavailable",
    }),
  ])("reports a proven rejection for $name", (error) => {
    expect(toWsRpcError(error, "Dispatch failed")).toMatchObject({
      code: "ORCHESTRATION_COMMAND_REJECTED",
      retryable: false,
    });
  });
  it.each([
    new OrchestrationCommandTimeoutError({
      commandId: "compact",
      commandType: "thread.turn.start",
      timeoutMs: 1000,
    }),
  ])("does not turn ambiguous errors into rejection evidence: $name", (error) => {
    expect(toWsRpcError(error, "Dispatch failed").code).toBeUndefined();
  });
});

describe("local preview grant failures", () => {
  it("tells the client why the grant was refused", async () => {
    const missing = path.join(tmpdir(), `synara-missing-${randomUUID()}.png`);
    const failure = await Effect.runPromise(
      Effect.flip(createPresentableLocalPreviewGrant({ requestedPath: missing })),
    );

    expect(toWsRpcError(failure, "Failed to create local file preview grant").message).toBe(
      "Preview file not found.",
    );
  });

  it("does not expose other promise rejections, which may carry host paths", async () => {
    const failure = await Effect.runPromise(
      Effect.flip(
        Effect.tryPromise(() => Promise.reject(new Error("ENOENT: C:\\host\\secret.json"))),
      ),
    );

    expect(toWsRpcError(failure, "Failed to read").message).not.toContain("secret");
  });
});
