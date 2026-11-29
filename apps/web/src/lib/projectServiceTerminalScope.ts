// FILE: projectServiceTerminalScope.ts
// Purpose: Derive the project-wide terminal scope that long-running services run in.
// Layer: Terminal scope helpers
// Exports: the id factory and the one rule deciding which
//          terminal scope a project action runs in.
//
// A service declares a port, and a port is a project-level singleton: two chats in the
// same project cannot each own `erp-seed` on :5173. So the service terminal is keyed by
// the project rather than by the chat that happened to start it — every thread in the
// project then reads the same running state, drives the same Stop button, and looks at
// the same terminal. Mirrors `dockTerminalScope`: a synthetic ThreadId flows through
// every existing `threadId` slot (store, runtime registry, server session) unchanged.

import type { ProjectId, ThreadId } from "@synara/contracts";
import {
  PROJECT_SERVICE_TERMINAL_SCOPE_PREFIX,
  projectActionTerminalScopeId,
} from "@synara/shared/terminalThreads";

export function projectServiceTerminalThreadId(projectId: ProjectId): ThreadId {
  return `${PROJECT_SERVICE_TERMINAL_SCOPE_PREFIX}${projectId}` as ThreadId;
}

/**
 * Which terminal scope a project action runs in — the single source of this rule, shared by
 * the runner (start), the action buttons (status + stop), and the Dock footer (display), so
 * they can never disagree about where a service lives.
 *
 * A service runs project-wide; a test or build run belongs to the chat that asked for it. A
 * projectless chat has nowhere shared to put anything, so it keeps its own scope.
 *
 * A project that shares one browser across its chats shares its actions too: the preview the
 * browser shows is fed by whatever action started it, so every chat must see and stop the same
 * run even when the action declares no port.
 *
 * Precedence: a service is always project-wide, since its port is a project singleton. Browser
 * sharing widens only portless runs, and never a worktree setup run — that prepares one chat's
 * checkout, so another chat's setup must not count as a duplicate of it.
 */
export function resolveProjectScriptTerminalScope(input: {
  isService: boolean;
  sharedAcrossProject?: boolean;
  worktreeSetup?: boolean;
  projectId: ProjectId | null;
  threadId: ThreadId | null;
}): ThreadId | null {
  const shared = input.sharedAcrossProject === true && input.worktreeSetup !== true;
  if ((input.isService || shared) && input.projectId !== null) {
    return projectServiceTerminalThreadId(input.projectId);
  }
  return input.threadId === null
    ? null
    : (projectActionTerminalScopeId(input.threadId) as ThreadId);
}
