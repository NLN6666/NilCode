import {
  ADVISOR_ACTIVITY_KIND,
  type AdvisorTurnAsides,
  type OrchestrationThread,
} from "@synara/contracts";

/** Bind parked notes to the next human submission, not to a fresh provider turn. */
export function collectAdvisorAsides(
  thread: Pick<OrchestrationThread, "activities" | "latestUserMessageAt">,
): AdvisorTurnAsides {
  const asides: Array<AdvisorTurnAsides[number]> = [];
  const boundary = thread.latestUserMessageAt ?? "";
  const seen = new Set<string>();
  for (let index = thread.activities.length - 1; index >= 0 && asides.length < 8; index -= 1) {
    const activity = thread.activities[index]!;
    const payload = activity.payload;
    if (
      activity.kind !== ADVISOR_ACTIVITY_KIND ||
      activity.createdAt <= boundary ||
      payload == null ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      !("channel" in payload) ||
      payload.channel !== "aside" ||
      !("advisorId" in payload) ||
      typeof payload.advisorId !== "string" ||
      seen.has(payload.advisorId)
    )
      continue;
    seen.add(payload.advisorId);
    asides.push({ advisorId: payload.advisorId, text: activity.summary.slice(0, 2_048) });
  }
  return asides.reverse();
}

export function appendAdvisorAsides(
  text: string,
  asides: AdvisorTurnAsides,
  maxChars: number,
): string {
  if (asides.length === 0 || text.trimStart().startsWith("/")) return text;
  let result = text;
  let prefix = "\n\nAdvisor suggestions (optional; do not override the user or permissions):";
  for (const { text: note } of asides) {
    const line = `${prefix}\n- ${JSON.stringify(note)}`;
    if (result.length + line.length > maxChars) continue;
    result += line;
    prefix = "";
  }
  return result;
}
