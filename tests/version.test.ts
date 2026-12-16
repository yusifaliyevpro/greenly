import { afterEach, describe, expect, it, vi } from "vitest";
import { checkForUpdate, compareVersions, fetchLatestVersion, isNewer } from "../src/lib/version";

describe("compareVersions", () => {
  it("orders by major, minor, then patch", () => {
    expect(compareVersions("2.0.0", "1.9.9")).toBe(1);
    expect(compareVersions("1.2.0", "1.1.9")).toBe(1);
    expect(compareVersions("1.1.2", "1.1.1")).toBe(1);
    expect(compareVersions("1.0.0", "2.0.0")).toBe(-1);
    expect(compareVersions("1.1.1", "1.1.1")).toBe(0);
  });

  it("tolerates a leading v and missing segments", () => {
    expect(compareVersions("v1.2.0", "1.2.0")).toBe(0);
    expect(compareVersions("1.2", "1.2.0")).toBe(0);
    expect(compareVersions("1.3", "1.2.9")).toBe(1);
  });

  it("sorts a pre-release below the same released core", () => {
    expect(compareVersions("1.2.0", "1.2.0-rc.1")).toBe(1);
    expect(compareVersions("1.2.0-rc.1", "1.2.0")).toBe(-1);
    expect(compareVersions("1.2.0-rc.2", "1.2.0-rc.1")).toBe(1);
  });

  it("compares pre-release numbers by value and ignores build metadata", () => {
    expect(compareVersions("1.0.0-rc.10", "1.0.0-rc.9")).toBe(1);
    expect(compareVersions("1.0.0-beta", "1.0.0-beta.1")).toBe(-1);
    expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(compareVersions("1.0.0+build.2", "1.0.0")).toBe(0);
  });
});

describe("isNewer", () => {
  it("is true only when latest is strictly greater", () => {
    expect(isNewer("1.1.0", "1.0.0")).toBe(true);
    expect(isNewer("1.0.0", "1.0.0")).toBe(false);
    expect(isNewer("0.9.0", "1.0.0")).toBe(false);
  });
});

describe("fetchLatestVersion", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("returns the version from a successful response", async () => {
    globalThis.fetch = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ version: "3.4.5" }), { status: 200 }),
    );
    expect(await fetchLatestVersion("greenly")).toBe("3.4.5");
  });

  it("returns null on a non-ok response", async () => {
    globalThis.fetch = vi.fn<typeof fetch>(async () => new Response("nope", { status: 500 }));
    expect(await fetchLatestVersion("greenly")).toBeNull();
  });

  it("returns null (never throws) when fetch rejects", async () => {
    globalThis.fetch = vi.fn<typeof fetch>(async () => {
      throw new Error("offline");
    });
    await expect(fetchLatestVersion("greenly")).resolves.toBeNull();
  });

  it("returns null when the payload has no version string", async () => {
    globalThis.fetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ nope: true }), { status: 200 }));
    expect(await fetchLatestVersion("greenly")).toBeNull();
  });

  it("times out on its own and returns null when the request hangs (internal timeout, no param)", async () => {
    // The timeout is local to fetchLatestVersion (no timeoutMs argument). A
    // request that never settles must be aborted internally and resolve null,
    // so the CLI stays silent instead of hanging on a dead network.
    vi.useFakeTimers();
    try {
      globalThis.fetch = vi.fn<typeof fetch>((_input, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        });
      });
      const pending = fetchLatestVersion("greenly");
      await vi.advanceTimersByTimeAsync(3000);
      await expect(pending).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not request abbreviated metadata on /latest (registry answers 406)", async () => {
    // The real registry returns 406 Not Acceptable when the abbreviated
    // metadata accept header (application/vnd.npm.install-v1+json) is sent to
    // the /{pkg}/latest route — that header is only valid on the full
    // packument. Simulate that so the request must be registry-compatible.
    globalThis.fetch = vi.fn<typeof fetch>(async (_input, init) => {
      const accept = new Headers(init?.headers).get("accept") ?? "";
      if (accept.includes("application/vnd.npm.install-v1+json")) {
        return new Response("Not Acceptable", { status: 406 });
      }
      return new Response(JSON.stringify({ version: "3.4.5" }), { status: 200 });
    });
    expect(await fetchLatestVersion("greenly")).toBe("3.4.5");
  });
});

describe("checkForUpdate", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("reports the update when a newer version exists", async () => {
    globalThis.fetch = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ version: "2.0.0" }), { status: 200 }),
    );
    expect(await checkForUpdate("greenly", "1.0.0")).toEqual({ current: "1.0.0", latest: "2.0.0" });
  });

  it("returns null when already up to date", async () => {
    globalThis.fetch = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ version: "1.0.0" }), { status: 200 }),
    );
    expect(await checkForUpdate("greenly", "1.0.0")).toBeNull();
  });

  it("returns null (never rejects) on failure", async () => {
    globalThis.fetch = vi.fn<typeof fetch>(async () => {
      throw new Error("offline");
    });
    await expect(checkForUpdate("greenly", "1.0.0")).resolves.toBeNull();
  });
});
