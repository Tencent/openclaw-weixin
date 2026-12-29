import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { downloadPlainCdnBuffer } from "./pic-decrypt.js";
import { downloadRemoteImageToTemp } from "./upload.js";

vi.mock("../util/logger.js", () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const url = "https://offline.invalid/media";
const temporaryDirectories: string[] = [];
const { mockFetchWithSsrFGuard } = vi.hoisted(() => ({
  mockFetchWithSsrFGuard: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  fetchWithSsrFGuard: mockFetchWithSsrFGuard,
}));

function controlledResponse() {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const cancelled = vi.fn();
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
      cancel: cancelled,
    }),
  );
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
  const release = vi.fn().mockResolvedValue(undefined);
  mockFetchWithSsrFGuard.mockResolvedValue({
    response,
    finalUrl: url,
    release,
  });
  return { body, cancelled, release };
}

function download(options = {}) {
  return downloadPlainCdnBuffer("", "https://offline.invalid", "test", url, options);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(temporaryDirectories.splice(0).map((dir) => fs.rm(dir, { recursive: true })));
});

describe("media download policy", () => {
  it("rejects an invalid outbound timeout before calling the Core guard", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "weixin-invalid-outbound-"));
    temporaryDirectories.push(dir);
    await expect(downloadRemoteImageToTemp(url, dir, { timeoutMs: -1 })).rejects.toBeInstanceOf(
      RangeError,
    );
    expect(mockFetchWithSsrFGuard).not.toHaveBeenCalled();
  });

  it.each([-1, 0.5, Number.NaN, 2_147_483_648])(
    "rejects an invalid total timeout before fetching: %s",
    async (timeoutMs) => {
      const fetchImpl = vi.fn();
      vi.stubGlobal("fetch", fetchImpl);
      await expect(download({ timeoutMs })).rejects.toBeInstanceOf(RangeError);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([0, -1, 0.5, 2_147_483_648])(
    "rejects an invalid inactivity timeout before fetching: %s",
    async (idleTimeoutMs) => {
      const fetchImpl = vi.fn();
      vi.stubGlobal("fetch", fetchImpl);
      await expect(download({ idleTimeoutMs })).rejects.toBeInstanceOf(RangeError);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each(["inbound", "outbound"] as const)(
    "does not treat empty %s body chunks as download progress",
    async (direction) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "weixin-empty-chunk-"));
      temporaryDirectories.push(dir);
      const { body, cancelled, release } = controlledResponse();
      const pending = (
        direction === "inbound"
          ? download({ idleTimeoutMs: 1000 })
          : downloadRemoteImageToTemp(url, dir, { idleTimeoutMs: 1000 })
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(800);
      body.enqueue(new Uint8Array());
      await vi.advanceTimersByTimeAsync(201);
      expect(await pending).toMatchObject({ name: "TimeoutError" });
      expect(cancelled).toHaveBeenCalledOnce();
      if (direction === "outbound") {
        expect(release).toHaveBeenCalledOnce();
        expect(await fs.readdir(dir)).toEqual([]);
      }
    },
  );

  it.each(["inbound", "outbound"])(
    "allows a progressing %s download to take longer than 30 seconds by default",
    async (direction) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "weixin-download-policy-"));
      temporaryDirectories.push(dir);
      const { body } = controlledResponse();
      const pending = (
        direction === "inbound" ? download() : downloadRemoteImageToTemp(url, dir)
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      for (let index = 0; index < 4; index++) {
        await vi.advanceTimersByTimeAsync(20_000);
        body.enqueue(new TextEncoder().encode("part"));
        await vi.advanceTimersByTimeAsync(0);
      }
      body.close();
      const result = await pending;
      expect(result).not.toHaveProperty("error");
      if ("value" in result) {
        const content = Buffer.isBuffer(result.value)
          ? result.value
          : await fs.readFile(result.value);
        expect(content.toString()).toBe("partpartpartpart");
      }
    },
  );

  it("bounds a stalled response header wait without a total deadline", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    let failure: unknown;
    const pending = download({ idleTimeoutMs: 1000, abortSignal: controller.signal }).catch(
      (error: unknown) => {
        failure = error;
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(1001);
      expect(failure).toMatchObject({ name: "TimeoutError" });
    } finally {
      controller.abort();
      await pending;
    }
  });

  it("resets the idle deadline when bytes arrive and cancels a stalled reader", async () => {
    const { body, cancelled } = controlledResponse();
    const controller = new AbortController();
    let failure: unknown;
    const pending = download({ idleTimeoutMs: 1000, abortSignal: controller.signal }).catch(
      (error: unknown) => {
        failure = error;
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(900);
      body.enqueue(new TextEncoder().encode("part"));
      await vi.advanceTimersByTimeAsync(900);
      expect(failure).toBeUndefined();
      await vi.advanceTimersByTimeAsync(101);
      expect(failure).toMatchObject({ name: "TimeoutError" });
      expect(cancelled).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      await pending;
    }
  });

  it("enforces an explicitly configured total deadline despite continued progress", async () => {
    const { body } = controlledResponse();
    const pending = download({ timeoutMs: 2500, idleTimeoutMs: 1500 }).catch(
      (error: unknown) => error,
    );
    for (let index = 0; index < 2; index++) {
      await vi.advanceTimersByTimeAsync(1000);
      body.enqueue(new TextEncoder().encode("part"));
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(501);
    expect(await pending).toMatchObject({ name: "TimeoutError" });
  });

  it("allows an explicit zero total deadline while retaining progress checks", async () => {
    const { body } = controlledResponse();
    const pending = download({ timeoutMs: 0, idleTimeoutMs: 1000 }).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(500);
    body.enqueue(new TextEncoder().encode("done"));
    body.close();
    expect(await pending).toEqual(Buffer.from("done"));
  });

  it("cancels an active reader immediately with the caller's exact reason", async () => {
    const { body, cancelled } = controlledResponse();
    const controller = new AbortController();
    const reason = new Error("channel stopped");
    const pending = download({ abortSignal: controller.signal }).catch((error: unknown) => error);
    body.enqueue(new TextEncoder().encode("part"));
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    expect(await pending).toBe(reason);
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it("passes external cancellation through the Core guard and cancels the outbound body", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "weixin-outbound-cancel-"));
    temporaryDirectories.push(dir);
    const { cancelled } = controlledResponse();
    const controller = new AbortController();
    const reason = new Error("channel stopped");
    const pending = downloadRemoteImageToTemp(url, dir, { abortSignal: controller.signal }).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    expect(await pending).toBe(reason);
    expect(mockFetchWithSsrFGuard.mock.calls[0]?.[0]).toMatchObject({
      url,
      signal: expect.objectContaining({ aborted: true }),
    });
    expect(cancelled).toHaveBeenCalled();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it.each([
    { timeoutMs: 0, idleTimeoutMs: 100 },
    { timeoutMs: 100, idleTimeoutMs: 1000 },
  ])("does not apply download timers while releasing the guard: %o", async (options) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "weixin-slow-release-"));
    temporaryDirectories.push(dir);
    const release = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 250)));
    mockFetchWithSsrFGuard.mockResolvedValueOnce({
      response: new Response("downloaded"),
      finalUrl: url,
      release,
    });

    const pending = downloadRemoteImageToTemp(url, dir, options).then(
      (filePath) => ({ filePath }),
      (error: unknown) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(251);
    const result = await pending;
    expect(result).toHaveProperty("filePath");
    expect(release).toHaveBeenCalledOnce();
    if ("filePath" in result) {
      expect(await fs.readFile(result.filePath, "utf8")).toBe("downloaded");
    }
  });
});
