import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as ProcessRunner from "../processRunner";
import { searchWorkspaceEntries } from "../workspaceEntries";
import { createAdvisorWorkspace } from "./advisorWorkspace";

it("keeps project reads and search results inside the permitted file set", async () => {
  const parent = await mkdtemp(join(tmpdir(), "synara-advisor-workspace-"));
  try {
    const root = join(parent, "project");
    const outside = join(parent, "private");
    await mkdir(root);
    await mkdir(outside);
    await ProcessRunner.runProcess("git", ["init", "--quiet"], { cwd: root });
    await writeFile(join(root, "ordinary.txt"), "needle visible");
    await writeFile(join(root, ".env"), "needle hidden");
    await writeFile(join(root, "credentials.json"), "needle private");
    await writeFile(join(outside, "outside.txt"), "needle outside");
    await symlink(
      outside,
      join(root, "redirect"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await link(join(outside, "outside.txt"), join(root, "hardlink.txt"));
    const inspect = createAdvisorWorkspace(root);
    const { signal } = new AbortController();
    for (const path of [
      "../private/outside.txt",
      ".env",
      "credentials.json",
      "redirect/outside.txt",
      "hardlink.txt",
    ]) {
      expect(await inspect({ tool: "read", path }, signal)).toEqual({
        error: expect.any(String),
      });
    }
    expect(await inspect({ tool: "grep", query: "needle" }, signal)).toEqual({
      matches: [{ path: "ordinary.txt", line: 1, text: "needle visible" }],
      truncated: false,
    });
    expect(await inspect({ tool: "glob", pattern: "**/*.json" }, signal)).toEqual({
      paths: [],
      truncated: false,
    });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

it("excludes newly ignored tracked files even after both indexes saw them", async () => {
  const root = await mkdtemp(join(tmpdir(), "synara-advisor-ignore-"));
  try {
    await ProcessRunner.runProcess("git", ["init", "--quiet"], { cwd: root });
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "nested", "notes.txt"), "needle off limits");
    await writeFile(join(root, "nested", "public.txt"), "needle visible");
    await ProcessRunner.runProcess("git", ["add", "nested/notes.txt"], { cwd: root });
    const inspect = createAdvisorWorkspace(root);
    const { signal } = new AbortController();
    const glob = { tool: "glob", pattern: "**/*.txt" } as const;
    expect(
      (await searchWorkspaceEntries({ cwd: root, query: "notes", limit: 10 })).entries,
    ).toEqual([expect.objectContaining({ path: "nested/notes.txt" })]);
    expect(await inspect(glob, signal)).toMatchObject({
      paths: ["nested/notes.txt", "nested/public.txt"],
    });

    await writeFile(join(root, "nested", ".gitignore"), "*.txt\n!public.txt\n");
    expect(await inspect(glob, signal)).toEqual({ paths: ["nested/public.txt"], truncated: false });
    expect(await inspect({ tool: "grep", query: "needle" }, signal)).toEqual({
      matches: [{ path: "nested/public.txt", line: 1, text: "needle visible" }],
      truncated: false,
    });
    expect(await inspect({ tool: "read", path: "nested/notes.txt" }, signal)).toEqual({
      error: expect.any(String),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["warning", "error", "truncated"] as const)(
  "withholds files when the Git ignore check returns %s",
  async (failure) => {
    const root = await mkdtemp(join(tmpdir(), "synara-advisor-ignore-error-"));
    const runProcess = ProcessRunner.runProcess;
    try {
      await runProcess("git", ["init", "--quiet"], { cwd: root });
      await writeFile(join(root, "notes.txt"), "needle off limits");
      await runProcess("git", ["add", "notes.txt"], { cwd: root });
      const spy = vi.spyOn(ProcessRunner, "runProcess");
      spy.mockImplementation((command, args, options) =>
        args.includes("check-ignore")
          ? Promise.resolve({
              code: failure === "error" ? 128 : 1,
              stderr: failure === "warning" ? "warning: cannot open ignore file" : "",
              stdout: "",
              stdoutTruncated: failure === "truncated",
              signal: null,
              timedOut: false,
            })
          : runProcess(command, args, options),
      );
      const inspect = createAdvisorWorkspace(root);
      const { signal } = new AbortController();
      expect(await inspect({ tool: "glob", pattern: "**/*.txt" }, signal)).toEqual({
        error: expect.any(String),
      });
      expect(await inspect({ tool: "grep", query: "needle" }, signal)).toEqual({
        error: expect.any(String),
      });
      expect(await inspect({ tool: "read", path: "notes.txt" }, signal)).toEqual({
        error: expect.any(String),
      });
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("does not offer a filesystem fallback when Git visibility cannot be verified", async () => {
  const root = await mkdtemp(join(tmpdir(), "synara-advisor-plain-folder-"));
  try {
    await writeFile(join(root, ".gitignore"), "notes.txt\n");
    await writeFile(join(root, "notes.txt"), "needle off limits");
    const inspect = createAdvisorWorkspace(root);
    expect(
      await inspect({ tool: "read", path: "notes.txt" }, new AbortController().signal),
    ).toEqual({
      error: expect.any(String),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
