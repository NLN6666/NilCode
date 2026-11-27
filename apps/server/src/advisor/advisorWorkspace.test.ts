import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createAdvisorWorkspace } from "./advisorWorkspace";

it("keeps project reads and search results inside the permitted file set", async () => {
  const parent = await mkdtemp(join(tmpdir(), "synara-advisor-workspace-"));
  try {
    const root = join(parent, "project");
    const outside = join(parent, "private");
    await mkdir(root);
    await mkdir(outside);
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
