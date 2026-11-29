import type { Image, Link, Parent, Root } from "mdast";
import { decodeString } from "micromark-util-decode-string";

const WINDOWS_DRIVE_DESTINATION_PATTERN = /^[A-Za-z]:\\/;
// Parentheses and angle brackets are the escapes a destination genuinely
// needs (`report\(final\).png`); `<>` cannot occur in Windows file names.
const DESTINATION_ESCAPE_CHARACTERS = "()<>";
const ASCII_PUNCTUATION_PATTERN = /[!-/:-@[-`{-~]/;

function findLabelEnd(source: string, labelStart: number, end: number): number {
  let depth = 0;
  for (let cursor = labelStart; cursor < end; cursor += 1) {
    const character = source[cursor];
    if (character === "\\") {
      cursor += 1;
    } else if (character === "[") {
      depth += 1;
    } else if (character === "]") {
      depth -= 1;
      if (depth === 0) return cursor;
    }
  }
  return -1;
}

// Returns the destination exactly as written in an inline `[..](dest)` or
// `![..](dest)`; reference links, autolinks and unparseable spans return null.
function rawInlineDestination(source: string, node: Link | Image): string | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined || source[end - 1] !== ")") return null;
  const labelStart = source[start] === "!" ? start + 1 : start;
  if (source[labelStart] !== "[") return null;
  const labelEnd = findLabelEnd(source, labelStart, end);
  if (labelEnd === -1 || source[labelEnd + 1] !== "(") return null;
  const inner = source.slice(labelEnd + 2, end - 1).replace(/^[ \t]*(?:\r?\n[ \t]*)?/, "");
  if (inner.startsWith("<")) {
    const closing = inner.indexOf(">");
    return closing === -1 ? null : inner.slice(1, closing);
  }
  return /^\S*/.exec(inner)![0];
}

// Doubles each lone backslash that CommonMark would read as an escape, so
// decoding keeps it as a path separator. `\\` stays an escaped backslash, and
// destination escapes such as `\(` keep their CommonMark meaning.
function protectPathSeparators(destination: string): string {
  let result = "";
  for (let index = 0; index < destination.length; index += 1) {
    const character = destination[index]!;
    if (character === "\\") {
      const next = destination[index + 1];
      if (next === "\\") {
        result += "\\\\";
        index += 1;
        continue;
      }
      if (
        next !== undefined &&
        ASCII_PUNCTUATION_PATTERN.test(next) &&
        !DESTINATION_ESCAPE_CHARACTERS.includes(next)
      ) {
        result += "\\\\";
        continue;
      }
    }
    result += character;
  }
  return result;
}

function visit(node: Parent, source: string): void {
  for (const child of node.children) {
    if (child.type === "link" || child.type === "image") {
      const destination = rawInlineDestination(source, child);
      if (destination !== null && WINDOWS_DRIVE_DESTINATION_PATTERN.test(destination)) {
        const protectedDestination = protectPathSeparators(destination);
        if (protectedDestination !== destination) {
          child.url = decodeString(protectedDestination);
        }
      }
    }
    if ("children" in child) visit(child, source);
  }
}

// Models write native Windows paths such as `C:\Users\me\.synara\proof.png`
// into link and image destinations. CommonMark treats `\.` as an escape and
// yields `C:\Users\me.synara\proof.png`, a different file. Inside a
// drive-letter destination every backslash is a path separator.
export function remarkWindowsPathDestinations() {
  return (tree: Root, file: { value: unknown }) => visit(tree, String(file.value));
}
