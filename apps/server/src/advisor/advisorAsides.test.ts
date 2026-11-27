import {
  ADVISOR_ACTIVITY_KIND,
  EventId,
  type OrchestrationThreadActivity,
} from "@synara/contracts";
import { expect, it } from "vitest";
import { appendAdvisorAsides, collectAdvisorAsides } from "./advisorAsides.ts";

it("carries only recent parked advice into an ordinary human prompt", () => {
  const note = (
    day: number,
    advisorId: string,
    summary: string,
    channel = "aside",
  ): OrchestrationThreadActivity => ({
    id: EventId.makeUnsafe(`${advisorId}-${day}`),
    kind: ADVISOR_ACTIVITY_KIND,
    tone: "info",
    createdAt: `2026-01-0${day}T00:00:00.000Z`,
    payload: { advisorId, channel },
    summary,
    turnId: null,
  });
  const asides = collectAdvisorAsides({
    latestUserMessageAt: "2026-01-02T00:00:00.000Z",
    activities: [
      note(1, "architecture", "An old note"),
      note(3, "architecture", "Superseded advice"),
      note(4, "architecture", "Reuse the shared lock"),
      note(5, "security", "Keep this visible only", "preserve"),
    ],
  });
  const prompt = appendAdvisorAsides("Update it", asides, 1_000);
  expect(prompt).toContain("Reuse the shared lock");
  expect(prompt).not.toMatch(/An old note|Superseded advice|Keep this visible only/);
  expect(appendAdvisorAsides("/compact", asides, 1_000)).toBe("/compact");
  expect(appendAdvisorAsides("Update it", asides, 20)).toBe("Update it");
});
