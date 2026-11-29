// FILE: AdvisorNoteCard.tsx
// Purpose: Renders one advisor note as its own transcript card.
// Layer: web chat feature (presentational).
//
// The note is deliberately not a user bubble and not a work-log row. It is a
// third voice in the conversation: something said *about* the work by a model
// that never touched it. A nit keeps a quiet left rail; a concern or blocker is
// framed in a severity-tinted box so the notes that can stop or redirect a turn
// stand out while scrolling. The channel line is what keeps "the advisor said
// this" honest about whether the agent ever heard it.

import type { CSSProperties } from "react";

import { EyeIcon } from "~/lib/icons";
import { useTranslation } from "~/i18n";
import type { WorkLogAdvisorNote } from "../../workLog";
import { cn } from "~/lib/utils";

// Severity is the whole point of the frame: a nit must not read as urgently as
// something that stopped the turn.
const BOX_CLASS_BY_SEVERITY = {
  concern: "border-amber-500/35 bg-amber-500/6",
  blocker: "border-destructive/35 bg-destructive/6",
} as const;

const SEVERITY_TEXT_CLASS = {
  nit: "text-muted-foreground",
  concern: "text-amber-600 dark:text-amber-400",
  blocker: "text-destructive",
} as const;

export function AdvisorNoteCard({
  message,
  note,
  chatTypographyStyle,
}: {
  message: string;
  note: WorkLogAdvisorNote;
  chatTypographyStyle?: CSSProperties;
}) {
  const { t } = useTranslation();

  return (
    <div
      className={cn(
        "flex min-w-0 gap-3",
        note.severity !== "nit" &&
          cn("rounded-lg border px-3 py-2", BOX_CLASS_BY_SEVERITY[note.severity]),
      )}
    >
      {note.severity === "nit" ? (
        <div aria-hidden="true" className="w-0.5 shrink-0 rounded-full bg-border" />
      ) : null}
      <div className={cn("min-w-0 flex-1", note.severity === "nit" && "py-0.5")}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs tracking-[0.01em]">
          <span className="inline-flex items-center gap-1.5 text-muted-foreground/80">
            <EyeIcon className="size-3 shrink-0" />
            <span className="font-medium uppercase">{t("chat:advisorNoteCard_label")}</span>
            {note.advisorName ? (
              <span className="max-w-48 truncate font-medium" title={note.advisorName}>
                {note.advisorName}
              </span>
            ) : null}
          </span>
          <span className={cn("font-medium", SEVERITY_TEXT_CLASS[note.severity])}>
            {note.severity === "nit"
              ? t("chat:advisorNoteCard_severity_nit")
              : note.severity === "concern"
                ? t("chat:advisorNoteCard_severity_concern")
                : t("chat:advisorNoteCard_severity_blocker")}
          </span>
          <span className="text-muted-foreground/60">
            {note.channel === "steer"
              ? t("chat:advisorNoteCard_channel_steer")
              : note.channel === "aside"
                ? t("chat:advisorNoteCard_channel_aside")
                : t("chat:advisorNoteCard_channel_preserve")}
          </span>
        </div>
        {/* Plain text, not markdown: the protocol caps a note at one or two
            sentences, and rendering it as markdown would let advisor output
            style the transcript. */}
        <p
          className="mt-1 whitespace-pre-wrap break-words text-foreground/90"
          style={chatTypographyStyle}
        >
          {message}
        </p>
      </div>
    </div>
  );
}
