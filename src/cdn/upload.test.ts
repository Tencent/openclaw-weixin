import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";

vi.mock("../util/logger.js", () => ({
  logger: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const { mockGetUploadUrl } = vi.hoisted(() => ({
  mockGetUploadUrl: vi.fn(),
}));

vi.mock("../api/api.js", () => ({
  getUploadUrl: mockGetUploadUrl,
}));
vi.mock("../util/random.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../util/random.js")>();
  return { ...actual, tempFileName: vi.fn(actual.tempFileName) };
});

const { mockFetch, mockFetchWithSsrFGuard, mockRelease } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockFetchWithSsrFGuard: vi.fn(),
  mockRelease: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  fetchWithSsrFGuard: mockFetchWithSsrFGuard,
}));
vi.mock("openclaw/plugin-sdk/media-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/media-runtime")>()),
  maxBytesForKind: vi.fn(() => 100 * 1024 * 1024),
}));
vi.stubGlobal("fetch", mockFetch);

import {
  downloadRemoteImageToTemp,
  uploadFileToWeixin,
  uploadVideoToWeixin,
  uploadFileAttachmentToWeixin,
} from "./upload.js";
import { maxBytesForKind } from "openclaw/plugin-sdk/media-runtime";
import { tempFileName } from "../util/random.js";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("downloadRemoteImageToTemp", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "upload-test-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function mockGuardedResponse(url: string, response: Response) {
    mockFetchWithSsrFGuard.mockResolvedValueOnce({ response, finalUrl: url, release: mockRelease });
    return mockRelease;
  }

  it.each([
    ["https://example.com/photo.png", "image/png", ".png"],
    ["https://example.com/clip", "video/mp4", ".mp4"],
    ["https://example.com/voice", "audio/mpeg", ".mp3"],
    ["https://example.com/report.pdf", "application/pdf", ".pdf"],
    ["https://example.com/notes.zip?sig=test", "application/octet-stream", ".zip"],
  ])("downloads and saves %s", async (url, contentType, extension) => {
    const bytes = Buffer.from([0, 0xff, 0x80, 0x41]);
    const release = mockGuardedResponse(
      url,
      new Response(bytes, { headers: { "content-type": contentType } }),
    );
    const filePath = await downloadRemoteImageToTemp(url, tmpDir);

    expect(mockFetchWithSsrFGuard).toHaveBeenCalledWith({
      url,
      signal: expect.any(AbortSignal),
    });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(filePath).toContain(tmpDir);
    expect(path.extname(filePath)).toBe(extension);
    expect(await fs.readFile(filePath)).toEqual(bytes);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([404, 503])("rejects HTTP status %s and releases the Core guard", async (status) => {
    const url = `https://example.com/status-${status}`;
    const release = mockGuardedResponse(url, new Response("ignored", { status }));
    await expect(downloadRemoteImageToTemp(url, tmpDir)).rejects.toThrow(
      `remote media download failed: ${status}`,
    );
    expect(release).toHaveBeenCalledOnce();
    expect(await fs.readdir(tmpDir)).toEqual([]);
  });

  it("re-throws network errors from the Core guard", async () => {
    const networkError = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    mockFetchWithSsrFGuard.mockRejectedValueOnce(networkError);
    await expect(
      downloadRemoteImageToTemp("https://example.com/photo.png", tmpDir),
    ).rejects.toThrow("connection reset");
    expect(await fs.readdir(tmpDir)).toEqual([]);
  });

  it("does not write a file or fall back to global fetch after Core rejects the URL", async () => {
    const rejection = new Error("blocked by Core policy");
    mockFetchWithSsrFGuard.mockRejectedValueOnce(rejection);
    await expect(downloadRemoteImageToTemp("https://example.com/blocked", tmpDir)).rejects.toBe(
      rejection,
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockRelease).not.toHaveBeenCalled();
    expect(await fs.readdir(tmpDir)).toEqual([]);
  });

  it("rejects an oversized response before writing a temporary file", async () => {
    vi.mocked(maxBytesForKind).mockReturnValueOnce(4);
    const url = "https://example.com/large.pdf";
    const release = mockGuardedResponse(
      url,
      new Response("12345", { headers: { "content-length": "5" } }),
    );
    await expect(downloadRemoteImageToTemp(url, tmpDir)).rejects.toThrow(
      "exceeds maximum size of 4 bytes",
    );
    expect(await fs.readdir(tmpDir)).toEqual([]);
    expect(release).toHaveBeenCalledOnce();
  });

  it("cancels a streamed body when Core's response limit is exceeded", async () => {
    const cancelled = vi.fn();
    vi.mocked(maxBytesForKind).mockReturnValueOnce(4);
    const url = "https://example.com/large";
    const release = mockGuardedResponse(
      url,
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("12345"));
          },
          cancel: cancelled,
        }),
      ),
    );
    await expect(downloadRemoteImageToTemp(url, tmpDir)).rejects.toThrow(/Content too large/);
    expect(cancelled).toHaveBeenCalled();
    expect(await fs.readdir(tmpDir)).toEqual([]);
    expect(release).toHaveBeenCalledOnce();
  });

  it("preserves an existing same-name file when exclusive creation fails", async () => {
    const existingPath = path.join(tmpDir, "weixin-remote-fixed.png");
    vi.mocked(tempFileName).mockReturnValueOnce("weixin-remote-fixed.png");
    await fs.writeFile(existingPath, "keep-existing");
    mockGuardedResponse(
      "https://example.com/photo.png",
      new Response("replacement", { headers: { "content-type": "image/png" } }),
    );
    await expect(
      downloadRemoteImageToTemp("https://example.com/photo.png", tmpDir),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(existingPath, "utf8")).toBe("keep-existing");
  });

  it("closes and removes a newly created file when writing is cancelled", async () => {
    const controller = new AbortController();
    const realOpen = fs.open.bind(fs);
    let openedHandle: Awaited<ReturnType<typeof fs.open>> | undefined;
    const cancellationReason = new Error("cancelled during write");
    vi.mocked(tempFileName).mockReturnValueOnce("weixin-remote-fixed.pdf");
    mockGuardedResponse(
      "https://example.com/report.pdf",
      new Response("cancel after create", {
        headers: { "content-type": "application/pdf" },
      }),
    );
    vi.spyOn(fs, "open").mockImplementationOnce(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      openedHandle = handle;
      const writeFile = handle.writeFile.bind(handle);
      vi.spyOn(handle, "writeFile").mockImplementation(async (data, options) => {
        await writeFile(Buffer.from("partial"));
        controller.abort(cancellationReason);
        return await writeFile(data, options);
      });
      return handle;
    });
    await expect(
      downloadRemoteImageToTemp("https://example.com/report.pdf", tmpDir, {
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError", cause: cancellationReason });
    expect(openedHandle?.fd).toBe(-1);
    expect(await fs.readdir(tmpDir)).toEqual([]);
  });
});

describe("uploadFileToWeixin", () => {
  it("uploads authorized buffer bytes without rereading the local path", async () => {
    const plaintext = Buffer.from([0, 255, 1, 128, 42]);
    const filePath = path.join(os.tmpdir(), "weixin-authorized-buffer-does-not-exist.png");
    mockGetUploadUrl.mockResolvedValueOnce({ upload_param: "up-buffer" });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ "x-encrypted-param": "dl-buffer" }),
    });

    const uploaded = await uploadFileToWeixin({
      filePath,
      mediaSource: { kind: "local", buffer: plaintext },
      toUserId: "user-buffer",
      opts: { baseUrl: "https://api.com" },
      cdnBaseUrl: "https://cdn.com",
    });

    expect(uploaded.fileSize).toBe(plaintext.length);
    expect(mockGetUploadUrl).toHaveBeenCalledWith(
      expect.objectContaining({ rawsize: plaintext.length }),
    );
  });

  it("uploads image file and returns info", async () => {
    const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "upload-img-test-"));
    try {
      const filePath = path.join(tmpDir, "test.png");
      await fs.writeFile(filePath, "fake-image-data");

      mockGetUploadUrl.mockResolvedValueOnce({ upload_param: "up-param" });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "x-encrypted-param": "dl-param" }),
      });

      const result = await uploadFileToWeixin({
        filePath,
        mediaSource: { kind: "downloaded-temp" },
        toUserId: "user1",
        opts: { baseUrl: "https://api.com", token: "tok" },
        cdnBaseUrl: "https://cdn.com",
      });

      expect(result.filekey).toBeDefined();
      expect(result.downloadEncryptedQueryParam).toBe("dl-param");
      expect(result.fileSize).toBe(15);
      expect(result.fileSizeCiphertext).toBe(16);
    } finally {
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("uploads via upload_full_url when upload_param is absent", async () => {
    const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "upload-fullurl-test-"));
    try {
      const filePath = path.join(tmpDir, "test.png");
      await fs.writeFile(filePath, "fake-image-data");

      const fullUrl = "http://cdn.example/c2c/upload?encrypted_query_param=x&filekey=y";
      mockGetUploadUrl.mockResolvedValueOnce({ upload_full_url: fullUrl });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "x-encrypted-param": "dl-full" }),
      });

      const result = await uploadFileToWeixin({
        filePath,
        mediaSource: { kind: "downloaded-temp" },
        toUserId: "user1",
        opts: { baseUrl: "https://api.com", token: "tok" },
        cdnBaseUrl: "https://ignored-cdn.com",
      });

      expect(result.downloadEncryptedQueryParam).toBe("dl-full");
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toBe(fullUrl);
    } finally {
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws when getUploadUrl returns neither upload_full_url nor upload_param", async () => {
    const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "upload-fail-test-"));
    try {
      const filePath = path.join(tmpDir, "test.txt");
      await fs.writeFile(filePath, "data");

      mockGetUploadUrl.mockResolvedValueOnce({});

      await expect(
        uploadFileToWeixin({
          filePath,
          mediaSource: { kind: "downloaded-temp" },
          toUserId: "user1",
          opts: { baseUrl: "https://api.com" },
          cdnBaseUrl: "https://cdn.com",
        }),
      ).rejects.toThrow("no upload URL");
    } finally {
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("retries CDN upload on server error then succeeds", async () => {
    const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "upload-retry-test-"));
    try {
      const filePath = path.join(tmpDir, "data.bin");
      await fs.writeFile(filePath, "some data for upload");

      mockGetUploadUrl.mockResolvedValueOnce({ upload_param: "up" });

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: new Headers({ "x-error-message": "server busy" }),
        text: () => Promise.resolve("server busy"),
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "x-encrypted-param": "dl-retry" }),
      });

      const result = await uploadFileToWeixin({
        filePath,
        mediaSource: { kind: "downloaded-temp" },
        toUserId: "user1",
        opts: { baseUrl: "https://api.com" },
        cdnBaseUrl: "https://cdn.com",
      });
      expect(result.downloadEncryptedQueryParam).toBe("dl-retry");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws immediately on CDN client error (4xx)", async () => {
    const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "upload-4xx-test-"));
    try {
      const filePath = path.join(tmpDir, "data.bin");
      await fs.writeFile(filePath, "data");

      mockGetUploadUrl.mockResolvedValueOnce({ upload_param: "up" });
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: new Headers({ "x-error-message": "forbidden" }),
        text: () => Promise.resolve("forbidden"),
      });

      await expect(
        uploadFileToWeixin({
          filePath,
          mediaSource: { kind: "downloaded-temp" },
          toUserId: "user1",
          opts: { baseUrl: "https://api.com" },
          cdnBaseUrl: "https://cdn.com",
        }),
      ).rejects.toThrow("client error");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws when CDN returns no x-encrypted-param after all retries", async () => {
    const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "upload-no-param-test-"));
    try {
      const filePath = path.join(tmpDir, "data.bin");
      await fs.writeFile(filePath, "data");

      mockGetUploadUrl.mockResolvedValueOnce({ upload_param: "up" });

      for (let i = 0; i < 3; i++) {
        mockFetch.mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({}),
        });
      }

      await expect(
        uploadFileToWeixin({
          filePath,
          mediaSource: { kind: "downloaded-temp" },
          toUserId: "user1",
          opts: { baseUrl: "https://api.com" },
          cdnBaseUrl: "https://cdn.com",
        }),
      ).rejects.toThrow("x-encrypted-param");
    } finally {
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("uploadVideoToWeixin", () => {
  it("uploads video file", async () => {
    const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "upload-vid-test-"));
    try {
      const filePath = path.join(tmpDir, "clip.mp4");
      await fs.writeFile(filePath, "fake-video-content");

      mockGetUploadUrl.mockResolvedValueOnce({ upload_param: "up-vid" });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "x-encrypted-param": "dl-vid" }),
      });

      const result = await uploadVideoToWeixin({
        filePath,
        mediaSource: { kind: "downloaded-temp" },
        toUserId: "user1",
        opts: { baseUrl: "https://api.com" },
        cdnBaseUrl: "https://cdn.com",
      });

      expect(result.filekey).toBeDefined();
      expect(result.downloadEncryptedQueryParam).toBe("dl-vid");
    } finally {
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("uploadFileAttachmentToWeixin", () => {
  it("uploads file attachment", async () => {
    const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "upload-att-test-"));
    try {
      const filePath = path.join(tmpDir, "doc.pdf");
      await fs.writeFile(filePath, "pdf-content");

      mockGetUploadUrl.mockResolvedValueOnce({ upload_param: "up" });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "x-encrypted-param": "dl" }),
      });

      const result = await uploadFileAttachmentToWeixin({
        filePath,
        mediaSource: { kind: "downloaded-temp" },
        fileName: "doc.pdf",
        toUserId: "user1",
        opts: { baseUrl: "https://api.com" },
        cdnBaseUrl: "https://cdn.com",
      });
      expect(result.filekey).toBeDefined();
      expect(result.downloadEncryptedQueryParam).toBe("dl");
    } finally {
      fsSync.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
