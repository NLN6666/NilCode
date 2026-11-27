import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveRealPathWithinRoot } from "../workspace/realPathContainment";
import { listIndexedWorkspaceFiles } from "../workspaceEntries";
import { type AdvisorWorkspaceRequest } from "./advisorProtocol";

const MAX_FILE_BYTES = 16 * 1024;
const MAX_MATCHES = 16;
const MAX_GREP_FILES = 192;
const MAX_GREP_MS = 2_500;
const READ_FLAGS =
  constants.O_RDONLY |
  (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

function allowedPath(value: string): boolean {
  return (
    !/[:\\]/u.test(value) &&
    !value.includes("\0") &&
    value
      .split("/")
      .every(
        (part) =>
          part.length > 0 &&
          !part.startsWith(".") &&
          !/^(?:node_modules|credentials?(?:\.[^.]+)?|secrets?(?:\.[^.]+)?)$/iu.test(part) &&
          !/\.(?:key|pem|p12|pfx|jks|keystore)$/iu.test(part),
      )
  );
}

async function readIndexedText(root: string, relativePath: string) {
  const absolutePath = path.join(root, relativePath);
  try {
    if ((await resolveRealPathWithinRoot(root, absolutePath)) !== absolutePath) return null;
    const file = await fs.open(absolutePath, READ_FLAGS);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n) return null;
      const buffer = Buffer.allocUnsafe(Math.min(Number(before.size), MAX_FILE_BYTES));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if ((await resolveRealPathWithinRoot(root, absolutePath)) !== absolutePath) return null;
      const after = await fs.stat(absolutePath, { bigint: true });
      if (
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.size !== before.size ||
        after.ctimeNs !== before.ctimeNs ||
        after.mtimeNs !== before.mtimeNs
      )
        return null;
      const bytes = buffer.subarray(0, offset);
      if (bytes.includes(0)) return null;
      const truncated = before.size > BigInt(offset);
      return {
        text: new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated }),
        truncated,
      };
    } finally {
      await file.close();
    }
  } catch {
    // File reads may race an edit or deletion; do not return paths or raw errors.
    return null;
  }
}

/** One isolated view per review; requests cannot choose a different root or run a command. */
export function createAdvisorWorkspace(cwd: string) {
  let index: Promise<{ root: string; paths: readonly string[]; truncated: boolean }> | undefined;
  return async (request: AdvisorWorkspaceRequest, signal: AbortSignal): Promise<unknown> => {
    if (signal.aborted) return { error: "Workspace inspection cancelled." };
    if (request.tool === "read" && !allowedPath(request.path)) {
      return { error: "This path is not available to Advisors." };
    }
    const pattern =
      request.tool === "glob"
        ? request.pattern
        : request.tool === "grep"
          ? request.glob
          : undefined;
    // Simple globs: no extglob/brace expansion, absolute paths, or traversal.
    if (
      pattern &&
      (!allowedPath(pattern) ||
        /[[\]{}()!+@]/u.test(pattern) ||
        (pattern.match(/[*?]/gu)?.length ?? 0) > 8)
    ) {
      return { error: "Use a relative glob with *, **, and ? only." };
    }
    const snapshot = await (index ??= fs.realpath(cwd).then(async (root) => {
      if (root === path.parse(root).root)
        throw new Error("A mounted filesystem root is not a project.");
      const files = await listIndexedWorkspaceFiles(root);
      return { root, paths: files.paths.filter(allowedPath), truncated: files.truncated };
    })).catch(() => null);
    if (!snapshot || signal.aborted) return { error: "Project files are unavailable." };
    const { root, paths } = snapshot;
    if (request.tool === "read") {
      const file = paths.includes(request.path) ? await readIndexedText(root, request.path) : null;
      if (!file) return { error: "This path is not an indexed project text file." };
      const lines = file.text.split(/\r?\n/u);
      const startLine = request.startLine ?? 1;
      const endLine = Math.min(lines.length, startLine + 79);
      return {
        path: request.path,
        startLine,
        lines: lines.slice(startLine - 1, endLine),
        truncated: file.truncated || endLine < lines.length,
      };
    }
    const candidates = pattern
      ? paths.filter((file) => path.posix.matchesGlob(file, pattern))
      : paths;
    if (request.tool === "glob") {
      return {
        paths: candidates.slice(0, 60),
        truncated: snapshot.truncated || candidates.length > 60,
      };
    }
    const query = request.query.toLowerCase();
    const matches: Array<{ path: string; line: number; text: string }> = [];
    const deadline = Date.now() + MAX_GREP_MS;
    let scanned = 0;
    let partialFile = false;
    for (const file of candidates) {
      if (
        signal.aborted ||
        Date.now() > deadline ||
        scanned >= MAX_GREP_FILES ||
        matches.length >= MAX_MATCHES
      )
        break;
      scanned += 1;
      const content = await readIndexedText(root, file);
      if (!content) continue;
      partialFile ||= content.truncated;
      for (const [line, text] of content.text.split(/\r?\n/u).entries()) {
        if (!text.toLowerCase().includes(query)) continue;
        matches.push({ path: file, line: line + 1, text: text.slice(0, 240) });
        if (matches.length >= MAX_MATCHES) break;
      }
    }
    return {
      matches,
      truncated:
        snapshot.truncated ||
        partialFile ||
        scanned < candidates.length ||
        matches.length >= MAX_MATCHES,
    };
  };
}
