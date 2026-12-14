// FILE: localServerMonitor.test.ts
// Purpose: Covers localhost listener parsing, dev-server filtering, and page-title enrichment.
// Layer: Server unit tests for localServerMonitor.ts.
// Depends on: Vitest and exported local server monitor helpers.

import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadId } from "@synara/contracts";

import { registerLocalProcessOwner } from "./localProcessOwnership";
import {
  buildLocalServerProcesses,
  enrichLocalServerProcessesWithPageTitles,
  extractLocalServerPageTitle,
  isIgnoredLocalServerProcess,
  listLocalServers,
  stopLocalServer,
  detectDevServerKindFromText,
  parseProcessInfo,
  parseLsofCwdOutput,
  parseLsofTcpListenOutput,
  type LocalServerProcessInfo,
} from "./localServerMonitor";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile,
}));

type FetchInput = Parameters<typeof globalThis.fetch>[0];
type FetchInit = Parameters<typeof globalThis.fetch>[1];

async function withMockedFetch<T>(
  fetchMock: typeof globalThis.fetch,
  run: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function buildServerForCommand(commandLine: string, port: number) {
  const processInfo = new Map<number, LocalServerProcessInfo>([[123, { ppid: 1, commandLine }]]);
  return buildLocalServerProcesses(
    parseLsofTcpListenOutput(["p123", "cnode", "PTCP", `n127.0.0.1:${port}`].join("\n")),
    processInfo,
  );
}

describe("localServerMonitor", () => {
  it.each([
    "node --conditions node /repo/node_modules/vitest/dist/workers/forks.js",
    "node /repo/node_modules/.bin/vitest run",
    "node C:\\repo\\node_modules\\vitest\\dist\\workers\\threads.js",
  ])("omits a Vitest listener from the list and title checks under Turbo (%s)", async (worker) => {
    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput("p123\ncnode\nPTCP\nn127.0.0.1:5173"),
      parseProcessInfo(`123 456 ${worker}\n456 1 turbo run test`),
    );
    const fetchTitle = vi.fn(async () => "Unexpected probe");
    await enrichLocalServerProcessesWithPageTitles(servers, fetchTitle);
    expect(fetchTitle).not.toHaveBeenCalled();
    expect(servers).toEqual([]);
  });

  it("keeps a Vite server under Turbo even when the project is named vitest", async () => {
    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput("p123\ncnode\nPTCP\nn127.0.0.1:5173"),
      parseProcessInfo(
        "123 456 node /repo/vitest/node_modules/vite/bin/vite.js /repo/vitest\n456 1 turbo run dev",
      ),
    );
    const fetchTitle = vi.fn(async () => "Preview");
    const enriched = await enrichLocalServerProcessesWithPageTitles(servers, fetchTitle);
    expect(enriched).toMatchObject([{ pid: 123, pageTitle: "Preview" }]);
    expect(fetchTitle).toHaveBeenCalledOnce();
  });

  it("parses lsof listener records into local endpoints", () => {
    const listeners = parseLsofTcpListenOutput(
      [
        "p123",
        "cnode",
        "f12",
        "PTCP",
        "n127.0.0.1:5173",
        "f13",
        "PTCP",
        "n[::1]:5173",
        "p456",
        "cPython",
        "f9",
        "PTCP",
        "n*:8000",
      ].join("\n"),
    );

    expect(listeners).toEqual([
      { pid: 123, command: "node", protocol: "tcp", host: "127.0.0.1", port: 5173, family: "tcp4" },
      { pid: 123, command: "node", protocol: "tcp", host: "::1", port: 5173, family: "tcp6" },
      { pid: 456, command: "Python", protocol: "tcp", host: "*", port: 8000, family: "tcp" },
    ]);
  });

  it("extracts a readable title from local server HTML", () => {
    expect(
      extractLocalServerPageTitle(`
        <!doctype html>
        <html>
          <head>
            <meta property="og:title" content="Customer &amp; Admin">
            <title>Fallback</title>
          </head>
        </html>
      `),
    ).toBe("Customer & Admin");

    expect(extractLocalServerPageTitle("<title>\n  Vite + React&nbsp;Dashboard\n</title>")).toBe(
      "Vite + React Dashboard",
    );
  });

  it("keeps dev servers and ignores Electron/Synara-style application listeners", () => {
    expect(
      detectDevServerKindFromText({
        command: "node",
        args: "node ./node_modules/.bin/vite --host 127.0.0.1",
        ports: [5173],
      }),
    ).toBe("Vite");
    expect(
      isIgnoredLocalServerProcess({
        command: "Electron",
        args: "/Applications/Synara.app/Contents/MacOS/Synara",
        ports: [61449],
      }),
    ).toBe(true);
    expect(
      isIgnoredLocalServerProcess({
        command: "Synara",
        args: "/Applications/Synara.app/Contents/MacOS/Synara",
        ports: [61449],
      }),
    ).toBe(true);
    expect(
      detectDevServerKindFromText({
        command: "node",
        args: "node /Users/emanueledipietro/Developer/synara/apps/web/node_modules/.bin/vite",
        ports: [5733],
      }),
    ).toBe("Vite");
    expect(
      detectDevServerKindFromText({
        command: "bun",
        args: "bun run electron:dev",
        ports: [5733],
      }),
    ).toBe("Dev Server");
  });

  it("ignores Chromium/Electron app helpers that hold a dev-range port (e.g. Discord on :6463)", () => {
    const discordRenderer = {
      command: "Discord Helper (Renderer)",
      args: "/Applications/Discord.app/Contents/Frameworks/Discord Helper (Renderer).app/Contents/MacOS/Discord Helper (Renderer) --type=renderer --enable-sandbox",
      ports: [6463],
    };
    expect(isIgnoredLocalServerProcess(discordRenderer)).toBe(true);

    // Filtered by the helper name alone, even without the full Chromium arg list.
    expect(
      isIgnoredLocalServerProcess({
        command: "Slack Helper (GPU)",
        args: "Slack Helper (GPU)",
        ports: [6463],
      }),
    ).toBe(true);

    // A real dev server on the same port range stays visible.
    expect(
      detectDevServerKindFromText({
        command: "node",
        args: "node ./node_modules/.bin/vite --port 6006",
        ports: [6006],
      }),
    ).toBe("Vite");
  });

  it("does not promote databases or port-only listeners to local dev servers", () => {
    expect(
      detectDevServerKindFromText({
        command: "mongod",
        args: "mongod --config /opt/homebrew/etc/mongod.conf",
        ports: [27017],
      }),
    ).toBe(null);
    expect(
      detectDevServerKindFromText({
        command: "go",
        args: "go run ./cmd/web",
        ports: [8080],
      }),
    ).toBe("Go");

    const processInfo = new Map<number, LocalServerProcessInfo>([
      [123, { ppid: 1, commandLine: "node server.js" }],
    ]);
    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(["p123", "cnode", "PTCP", "n127.0.0.1:5733"].join("\n")),
      processInfo,
    );

    expect(servers).toHaveLength(0);
  });

  it("treats custom electron dev scripts as dev context without showing Electron helpers", () => {
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [
        123,
        {
          ppid: 1,
          commandLine: "bun run electron:dev",
        },
      ],
      [
        456,
        {
          ppid: 123,
          commandLine: "Electron Helper (Renderer) --type=renderer",
        },
      ],
    ]);
    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(
        [
          "p123",
          "cbun",
          "PTCP",
          "n127.0.0.1:5733",
          "p456",
          "cElectron Helper (Renderer)",
          "PTCP",
          "n127.0.0.1:6463",
        ].join("\n"),
      ),
      processInfo,
    );

    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({
      displayName: "Dev Server",
      ports: [5733],
    });
  });

  it("uses parent command lines when a dev-tool child owns the listening port", () => {
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [
        12095,
        {
          ppid: 12094,
          commandLine: "next-server (v16.2.3)",
        },
      ],
      [
        12094,
        {
          ppid: 12064,
          commandLine:
            "node /Users/emanueledipietro/Developer/synara-website/node_modules/.bin/next dev",
        },
      ],
      [
        12064,
        {
          ppid: 10212,
          commandLine: "npm run dev",
        },
      ],
    ]);

    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(["p12095", "cnode", "PTCP", "n*:3000"].join("\n")),
      processInfo,
    );

    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({
      pid: 12095,
      ppid: 12094,
      displayName: "Next.js",
      args: "next-server (v16.2.3)",
      ports: [3000],
    });
  });

  it("groups one process with multiple listener addresses into one row", () => {
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [123, { ppid: 1, commandLine: "node ./node_modules/.bin/vite" }],
    ]);

    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(
        ["p123", "cnode", "PTCP", "n127.0.0.1:5173", "PTCP", "n*:5173"].join("\n"),
      ),
      processInfo,
    );

    expect(servers).toHaveLength(1);
    expect(servers[0]?.displayName).toBe("Vite");
    expect(servers[0]?.ports).toEqual([5173]);
    expect(servers[0]?.addresses.map((address) => address.url)).toEqual([
      "http://localhost:5173",
      "http://127.0.0.1:5173",
    ]);
  });

  it.each([
    ["Expo CLI", "node ./node_modules/@expo/cli/build/bin/cli start", "Expo"],
    ["standalone Metro", "node ./node_modules/metro/src/index.js", "Metro"],
    ["React Native CLI", "react-native start", "Metro"],
  ])("keeps %s visible without probing it", async (_case, commandLine, displayName) => {
    const servers = buildServerForCommand(commandLine, 8081);
    const fetchTitle = vi.fn(async () => "Unexpected browser title");

    const enriched = await enrichLocalServerProcessesWithPageTitles(servers, fetchTitle);

    expect(enriched[0]).toMatchObject({
      displayName,
      ports: [8081],
    });
    expect(fetchTitle).not.toHaveBeenCalled();
  });

  it("allows page-title probing when Expo is explicitly started for web", async () => {
    const servers = buildServerForCommand(
      "node ./node_modules/@expo/cli/build/bin/cli start --web",
      8081,
    );
    const fetchTitle = vi.fn(async () => "Expo Web");

    const enriched = await enrichLocalServerProcessesWithPageTitles(servers, fetchTitle);

    expect(enriched[0]).toMatchObject({
      displayName: "Expo",
      pageTitle: "Expo Web",
    });
    expect(fetchTitle).toHaveBeenCalledOnce();
  });

  it("uses parent process arguments to recognize Expo web mode", async () => {
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [123, { ppid: 456, commandLine: "node generic-listener.js" }],
      [456, { ppid: 1, commandLine: "bunx expo start --web" }],
    ]);
    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(["p123", "cnode", "PTCP", "n127.0.0.1:8081"].join("\n")),
      processInfo,
    );
    const fetchTitle = vi.fn(async () => "Expo Web");

    const enriched = await enrichLocalServerProcessesWithPageTitles(servers, fetchTitle);

    expect(enriched[0]).toMatchObject({ displayName: "Expo", pageTitle: "Expo Web" });
    expect(fetchTitle).toHaveBeenCalledOnce();
  });

  it("classifies from raw lineage context while returning only redacted arguments", () => {
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [123, { ppid: 456, commandLine: "node generic-listener.js" }],
      [
        456,
        {
          ppid: 1,
          commandLine: "sh -c APP_PASSWORD=[redacted]",
          rawCommandLine: "sh -c APP_PASSWORD=secret npm run dev",
        },
      ],
    ]);

    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(["p123", "cnode", "PTCP", "n127.0.0.1:5173"].join("\n")),
      processInfo,
    );

    expect(servers).toHaveLength(1);
    expect(servers[0]?.args).toBe("node generic-listener.js");
    expect(JSON.stringify(servers[0])).not.toContain("secret");
  });

  it("keeps full raw lineage context beyond the bounded display arguments", () => {
    const secret = "s".repeat(1_100);
    const processInfo = parseProcessInfo(
      ["123 456 node generic-listener.js", `456 1 sh -c AUTH_TOKEN=${secret} npm run dev`].join(
        "\n",
      ),
    );

    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(["p123", "cnode", "PTCP", "n127.0.0.1:5173"].join("\n")),
      processInfo,
    );

    expect(servers).toHaveLength(1);
    expect(JSON.stringify(servers[0])).not.toContain(secret);
  });

  it("does not classify browser servers from project directory names", async () => {
    const servers = buildServerForCommand(
      "node /projects/expo-app/node_modules/vite/bin/vite.js",
      5173,
    );
    const fetchTitle = vi.fn(async () => "Vite App");

    const enriched = await enrichLocalServerProcessesWithPageTitles(servers, fetchTitle);

    expect(enriched[0]).toMatchObject({ displayName: "Vite", pageTitle: "Vite App" });
    expect(fetchTitle).toHaveBeenCalledOnce();
  });

  it("keeps page-title redirects on local/private hosts", async () => {
    const port = 59173;
    const startUrl = `http://127.0.0.1:${port}`;
    const redirectedUrl = `http://127.0.0.1:${port}/app`;
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [123, { ppid: 1, commandLine: "node ./node_modules/.bin/vite" }],
    ]);
    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(["p123", "cnode", "PTCP", `n127.0.0.1:${port}`].join("\n")),
      processInfo,
    );
    const fetchedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: FetchInput) => {
      const url = input.toString();
      fetchedUrls.push(url);
      if (url === startUrl) {
        return new Response(null, { status: 302, headers: { location: "/app" } });
      }
      return new Response("<title>Local Redirect</title>", {
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof globalThis.fetch;

    const enriched = await withMockedFetch(fetchMock, () =>
      enrichLocalServerProcessesWithPageTitles(servers),
    );

    expect(fetchedUrls).toEqual([startUrl, redirectedUrl]);
    expect(enriched[0]?.pageTitle).toBe("Local Redirect");
  });

  it("does not follow page-title redirects to external hosts", async () => {
    const port = 59174;
    const startUrl = `http://127.0.0.1:${port}`;
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [123, { ppid: 1, commandLine: "node ./node_modules/.bin/vite" }],
    ]);
    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(["p123", "cnode", "PTCP", `n127.0.0.1:${port}`].join("\n")),
      processInfo,
    );
    const fetchedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: FetchInput, init?: FetchInit) => {
      const url = input.toString();
      fetchedUrls.push(url);
      if (url === startUrl) {
        if (init?.redirect === "follow") {
          fetchedUrls.push("https://example.com/");
          return new Response("<title>External Redirect</title>", {
            headers: { "content-type": "text/html" },
          });
        }
        return new Response(null, {
          status: 302,
          headers: { location: "https://example.com/" },
        });
      }
      return new Response("<title>External Redirect</title>", {
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof globalThis.fetch;

    const enriched = await withMockedFetch(fetchMock, () =>
      enrichLocalServerProcessesWithPageTitles(servers),
    );

    expect(fetchedUrls).toEqual([startUrl]);
    expect(enriched[0]?.pageTitle).toBeUndefined();
  });

  it("keeps the first cwd line and ignores malformed records", () => {
    const cwdByPid = parseLsofCwdOutput(
      ["px", "n/ignored", "p789", "n/Users/dev/web", "n/Users/dev/other"].join("\n"),
    );

    expect(cwdByPid.get(789)).toBe("/Users/dev/web");
    expect(cwdByPid.size).toBe(1);
  });

  it("attaches a resolved cwd to the built server row", () => {
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [123, { ppid: 1, commandLine: "vite" }],
    ]);
    const cwdByPid = new Map<number, string>([[123, "/Users/dev/app"]]);
    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(["p123", "cnode", "PTCP", "n127.0.0.1:5173"].join("\n")),
      processInfo,
      cwdByPid,
    );

    expect(servers).toHaveLength(1);
    expect(servers[0]?.cwd).toBe("/Users/dev/app");
  });

  it("falls back to an ancestor cwd when the listening child has none", () => {
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [456, { ppid: 123, commandLine: "node child" }],
      [123, { ppid: 1, commandLine: "bun run dev" }],
    ]);
    const cwdByPid = new Map<number, string>([[123, "/Users/dev/monorepo"]]);
    const servers = buildLocalServerProcesses(
      parseLsofTcpListenOutput(["p456", "cnode", "PTCP", "n127.0.0.1:5173"].join("\n")),
      processInfo,
      cwdByPid,
    );

    expect(servers).toHaveLength(1);
    expect(servers[0]?.cwd).toBe("/Users/dev/monorepo");
  });

  it("attributes same-cwd listeners to their nearest managed process owner", () => {
    const listeners = parseLsofTcpListenOutput(
      [
        "p101",
        "cnode",
        "PTCP",
        "n127.0.0.1:6101",
        "p102",
        "cnode",
        "PTCP",
        "n127.0.0.1:6102",
        "p103",
        "cnode",
        "PTCP",
        "n127.0.0.1:6103",
      ].join("\n"),
    );
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [101, { ppid: 201, commandLine: "node ./node_modules/.bin/vite" }],
      [201, { ppid: 301, commandLine: "npm run dev" }],
      [301, { ppid: 1, commandLine: "node npm" }],
      [102, { ppid: 202, commandLine: "node ./node_modules/.bin/vite" }],
      [202, { ppid: 302, commandLine: "npm run dev" }],
      [302, { ppid: 1, commandLine: "node npm" }],
      [103, { ppid: 203, commandLine: "node ./node_modules/.bin/vite" }],
      [203, { ppid: 1, commandLine: "npm run dev" }],
    ]);
    const sharedCwd = "/Users/dev/monorepo";
    const servers = buildLocalServerProcesses(
      listeners,
      processInfo,
      new Map([
        [101, sharedCwd],
        [102, sharedCwd],
        [103, sharedCwd],
      ]),
      [
        { pid: 301, threadId: ThreadId.makeUnsafe("thread-a") },
        { pid: 302, threadId: ThreadId.makeUnsafe("thread-b") },
      ],
    );

    expect(servers.map(({ pid, cwd, threadId }) => ({ pid, cwd, threadId }))).toEqual([
      { pid: 101, cwd: sharedCwd, threadId: "thread-a" },
      { pid: 102, cwd: sharedCwd, threadId: "thread-b" },
      { pid: 103, cwd: sharedCwd, threadId: undefined },
    ]);
  });

  it("uses the nearest live owner across deep ancestry and leaves unknown chains unassigned", () => {
    const listeners = parseLsofTcpListenOutput(
      [
        "p501",
        "cnode",
        "PTCP",
        "n127.0.0.1:6201",
        "p601",
        "cnode",
        "PTCP",
        "n127.0.0.1:6202",
        "p701",
        "cnode",
        "PTCP",
        "n127.0.0.1:6203",
        "p801",
        "cnode",
        "PTCP",
        "n127.0.0.1:6204",
      ].join("\n"),
    );
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [501, { ppid: 502, commandLine: "node ./node_modules/.bin/vite" }],
      [502, { ppid: 503, commandLine: "shell" }],
      [503, { ppid: 504, commandLine: "npm" }],
      [504, { ppid: 505, commandLine: "node" }],
      [505, { ppid: 506, commandLine: "shell" }],
      [506, { ppid: 507, commandLine: "provider" }],
      [507, { ppid: 1, commandLine: "node provider" }],
      [601, { ppid: 602, commandLine: "node ./node_modules/.bin/vite" }],
      [602, { ppid: 603, commandLine: "shell" }],
      [603, { ppid: 604, commandLine: "npm" }],
      [604, { ppid: 605, commandLine: "node" }],
      [605, { ppid: 606, commandLine: "shell" }],
      [606, { ppid: 607, commandLine: "provider" }],
      [607, { ppid: 1, commandLine: "node provider" }],
      [701, { ppid: 702, commandLine: "node ./node_modules/.bin/vite" }],
      [702, { ppid: 703, commandLine: "unknown parent" }],
      [703, { ppid: 702, commandLine: "cycle" }],
      [801, { ppid: 802, commandLine: "node ./node_modules/.bin/vite" }],
    ]);
    const servers = buildLocalServerProcesses(
      listeners,
      processInfo,
      new Map(),
      [
        { pid: 507, threadId: ThreadId.makeUnsafe("deep-owner") },
        { pid: 606, threadId: ThreadId.makeUnsafe("far-owner") },
        { pid: 604, threadId: ThreadId.makeUnsafe("nearest-owner") },
        { pid: 802, threadId: ThreadId.makeUnsafe("exited-owner") },
      ],
    );

    expect(servers.map(({ pid, threadId }) => ({ pid, threadId }))).toEqual([
      { pid: 501, threadId: "deep-owner" },
      { pid: 601, threadId: "nearest-owner" },
      { pid: 701, threadId: undefined },
      { pid: 801, threadId: undefined },
    ]);
  });

  it("keeps shared process ownership ambiguous until only one conversation retains it", () => {
    const listeners = parseLsofTcpListenOutput(
      ["p901", "cnode", "PTCP", "n127.0.0.1:6301"].join("\n"),
    );
    const processes = new Map([[901, { ppid: 1, commandLine: "vite" }]]);
    const owner = () => buildLocalServerProcesses(listeners, processes)[0]?.threadId;
    const releaseA = registerLocalProcessOwner(901, ThreadId.makeUnsafe("thread-a"));
    const releaseDuplicateA = registerLocalProcessOwner(901, ThreadId.makeUnsafe("thread-a"));
    const releaseB = registerLocalProcessOwner(901, ThreadId.makeUnsafe("thread-b"));
    try {
      expect(owner()).toBeUndefined();
      releaseB();
      expect(owner()).toBe("thread-a");
      releaseA();
      expect(owner()).toBe("thread-a");
      releaseDuplicateA();
      expect(owner()).toBeUndefined();
    } finally {
      releaseA();
      releaseDuplicateA();
      releaseB();
    }
  });

  it("returns the exact managed terminal only after its descendant listener stops", async () => {
    const pid = 903;
    const port = 6303;
    const host = ThreadId.makeUnsafe("thread-action-owner");
    const actionTerminal = {
      threadId: ThreadId.makeUnsafe(`project-action:${host}`),
      terminalId: "web-terminal",
    };
    const release = registerLocalProcessOwner(905, host, actionTerminal);
    const releaseConflict = registerLocalProcessOwner(905, host, {
      ...actionTerminal,
      terminalId: "different-terminal",
    });
    let listening = true;
    const kill = vi.spyOn(process, "kill").mockImplementation((targetPid, signal) => {
      if (targetPid !== pid || (signal === 0 && !listening)) throw new Error("No such process");
      return true;
    });
    const listeners = parseLsofTcpListenOutput(
      [`p${pid}`, "cnode", "PTCP", `n127.0.0.1:${port}`].join("\n"),
    );
    const processes = new Map([
      [pid, { ppid: 904, commandLine: "vite" }],
      [904, { ppid: 905, commandLine: "npm run dev" }],
      [905, { ppid: 1, commandLine: "pwsh" }],
    ]);
    const detected = () => buildLocalServerProcesses(listeners, processes)[0]!;
    vi.useFakeTimers();
    try {
      expect(detected().actionTerminal).toBeUndefined();
      releaseConflict();
      const server = detected();
      expect(server).toMatchObject({ threadId: host, actionTerminal });
      const rejected = stopLocalServer({ pid, port }, server);
      await vi.runAllTimersAsync();
      const rejectedResult = await rejected;
      expect(rejectedResult).toMatchObject({ stopped: false });
      expect(rejectedResult).not.toHaveProperty("actionTerminal");

      const stopped = stopLocalServer({ pid, port }, server);
      listening = false;
      await vi.runAllTimersAsync();
      expect(await stopped).toMatchObject({ pid, stopped: true, actionTerminal });
    } finally {
      releaseConflict();
      release();
      kill.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not let repeated cleanup erase a later owner of a reused process id", () => {
    const listeners = parseLsofTcpListenOutput(
      ["p902", "cnode", "PTCP", "n127.0.0.1:6302"].join("\n"),
    );
    const processes = new Map([[902, { ppid: 1, commandLine: "vite" }]]);
    const releaseOld = registerLocalProcessOwner(902, ThreadId.makeUnsafe("thread-old"));
    releaseOld();
    const releaseNew = registerLocalProcessOwner(902, ThreadId.makeUnsafe("thread-new"));
    try {
      releaseOld();
      expect(buildLocalServerProcesses(listeners, processes)[0]?.threadId).toBe("thread-new");
    } finally {
      releaseNew();
    }
  });
});

describe.skipIf(process.platform === "win32")("local server scan ownership", () => {
  afterEach(() => {
    execFile.mockReset();
  });

  it("shares simultaneous list requests but never reuses their scan for a stop", async () => {
    execFile.mockImplementation((_command, _args, _options, done) => done(null, ""));
    const [, , result] = await Promise.all([
      listLocalServers(),
      listLocalServers(),
      stopLocalServer({ pid: 999999, port: 5198 }),
    ]);
    expect(result.stopped).toBe(false);
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it("never probes unrelated page titles while rechecking a stop", async () => {
    execFile.mockImplementation((command, args, _options, done) => {
      if (command === "ps") return done(null, "123 1 node /repo/node_modules/vite/bin/vite.js");
      done(null, args.includes("-iTCP") ? "p123\ncnode\nPTCP\nn127.0.0.1:59197" : "");
    });
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response("<title>Preview</title>"));
    await withMockedFetch(fetchMock, async () => {
      const result = await stopLocalServer({ pid: 999999, port: 5198 });
      expect(result.stopped).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("reads a new listener snapshot after completion and rechecks a stale stop", async () => {
    execFile.mockImplementation((_command, _args, _options, done) => done(null, ""));
    await listLocalServers();
    await listLocalServers();
    const result = await stopLocalServer({ pid: 999999, port: 5198 });
    expect(result.stopped).toBe(false);
    expect(execFile).toHaveBeenCalledTimes(3);
  });
});

it("keeps the socket family of each wildcard listener", () => {
  const fixtures = [
    "p101",
    "cnode",
    "f9",
    "tIPv6",
    "n*:3000",
    "f10",
    "tIPv4",
    "n*:3000",
    "f11",
    "n*:3001",
  ];
  expect(
    parseLsofTcpListenOutput(fixtures.join("\n")).map(({ port, family }) => [port, family]),
  ).toEqual([
    [3000, "tcp6"],
    [3000, "tcp4"],
    [3001, "tcp"],
  ]);
});
