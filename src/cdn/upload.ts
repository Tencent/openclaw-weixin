import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { getUploadUrl } from "../api/api.js";
import type { WeixinApiOptions } from "../api/api.js";
import { aesEcbPaddedSize } from "./aes-ecb.js";
import { uploadBufferToCdn } from "./cdn-upload.js";
import { logger } from "../util/logger.js";
import { redactUrl } from "../util/redact.js";
import { getExtensionFromContentTypeOrUrl } from "../media/mime.js";
import { tempFileName } from "../util/random.js";
import { UploadMediaType } from "../api/types.js";
import { withDownloadTimeout } from "./download-timeout.js";
import type { DownloadOptions } from "./download-timeout.js";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { maxBytesForKind, readResponseWithLimit } from "openclaw/plugin-sdk/media-runtime";

export type UploadedFileInfo = {
  filekey: string;
  /** 由 upload_param 上传后 CDN 返回的下载加密参数; fill into ImageItem.media.encrypt_query_param */
  downloadEncryptedQueryParam: string;
  /** AES-128-ECB key, hex-encoded; convert to base64 for CDNMedia.aes_key */
  aeskey: string;
  /** Plaintext file size in bytes */
  fileSize: number;
  /** Ciphertext file size in bytes (AES-128-ECB with PKCS7 padding); use for ImageItem.hd_size / mid_size */
  fileSizeCiphertext: number;
};

export type WeixinMediaSource = { kind: "local"; buffer: Buffer } | { kind: "downloaded-temp" };

/**
 * Download a remote media URL (image, video, file) to a local temp file in destDir.
 * Returns the local file path; extension is inferred from Content-Type / URL.
 */
export async function downloadRemoteImageToTemp(
  url: string,
  destDir: string,
  options: DownloadOptions = {},
): Promise<string> {
  logger.debug(`downloadRemoteImageToTemp: fetching url=${redactUrl(url)}`);
  const { res, buf } = await withDownloadTimeout(
    async (signal, onProgress, stopTimers) => {
      const guarded = await fetchWithSsrFGuard({ url, signal });
      try {
        const res = guarded.response;
        signal.throwIfAborted();
        onProgress();
        if (!res.ok) {
          void res.body?.cancel().catch(() => {});
          const msg = `remote media download failed: ${res.status} ${res.statusText} url=${redactUrl(url)}`;
          logger.error(`downloadRemoteImageToTemp: ${msg}`);
          throw new Error(msg);
        }
        const maxBytes = maxBytesForKind("document");
        if (Number(res.headers.get("content-length")) > maxBytes) {
          void res.body?.cancel().catch(() => {});
          throw new Error(`remote media download exceeds maximum size of ${maxBytes} bytes`);
        }
        // Observe non-empty progress while Core enforces the response byte limit.
        const body = res.body?.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              if (chunk.byteLength > 0) onProgress();
              controller.enqueue(chunk);
            },
          }),
          { signal },
        );
        const buf = await readResponseWithLimit(body ? new Response(body) : res, maxBytes);
        signal.throwIfAborted();
        return { res, buf };
      } finally {
        stopTimers();
        await guarded.release();
      }
    },
    options,
    "remote media",
  );
  logger.debug(`downloadRemoteImageToTemp: downloaded ${buf.length} bytes`);
  await fs.mkdir(destDir, { recursive: true });
  const ext = getExtensionFromContentTypeOrUrl(res.headers.get("content-type"), url);
  const name = tempFileName("weixin-remote", ext);
  const filePath = path.join(destDir, name);
  options.abortSignal?.throwIfAborted();
  const file = await fs.open(filePath, "wx");
  try {
    try {
      await file.writeFile(buf, { signal: options.abortSignal });
    } finally {
      await file.close();
    }
    options.abortSignal?.throwIfAborted();
  } catch (error) {
    await fs.rm(filePath, { force: true }).catch(() => {});
    throw error;
  }
  logger.debug(`downloadRemoteImageToTemp: saved to ${filePath} ext=${ext}`);
  return filePath;
}

/**
 * Common upload pipeline: read file → hash → gen aeskey → getUploadUrl → uploadBufferToCdn → return info.
 */
async function uploadMediaToCdn(params: {
  filePath: string;
  mediaSource: WeixinMediaSource;
  toUserId: string;
  opts: WeixinApiOptions;
  cdnBaseUrl: string;
  mediaType: (typeof UploadMediaType)[keyof typeof UploadMediaType];
  label: string;
}): Promise<UploadedFileInfo> {
  const { filePath, mediaSource, toUserId, opts, cdnBaseUrl, mediaType, label } = params;

  opts.abortSignal?.throwIfAborted();
  const plaintext =
    mediaSource.kind === "downloaded-temp"
      ? await fs.readFile(filePath, { signal: opts.abortSignal })
      : mediaSource.buffer;
  const rawsize = plaintext.length;
  const rawfilemd5 = crypto.createHash("md5").update(plaintext).digest("hex");
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = crypto.randomBytes(16).toString("hex");
  const aeskey = crypto.randomBytes(16);

  logger.debug(
    `${label}: file=${filePath} rawsize=${rawsize} filesize=${filesize} md5=${rawfilemd5} filekey=${filekey}`,
  );

  const uploadUrlResp = await getUploadUrl({
    ...opts,
    filekey,
    media_type: mediaType,
    to_user_id: toUserId,
    rawsize,
    rawfilemd5,
    filesize,
    no_need_thumb: true,
    aeskey: aeskey.toString("hex"),
  });

  const uploadFullUrl = uploadUrlResp.upload_full_url?.trim();
  const uploadParam = uploadUrlResp.upload_param;
  if (!uploadFullUrl && !uploadParam) {
    logger.error(
      `${label}: getUploadUrl returned no upload URL (need upload_full_url or upload_param), resp=${JSON.stringify(uploadUrlResp)}`,
    );
    throw new Error(`${label}: getUploadUrl returned no upload URL`);
  }

  const { downloadParam: downloadEncryptedQueryParam } = await uploadBufferToCdn({
    buf: plaintext,
    uploadFullUrl: uploadFullUrl || undefined,
    uploadParam: uploadParam ?? undefined,
    filekey,
    cdnBaseUrl,
    aeskey,
    label: `${label}[orig filekey=${filekey}]`,
    abortSignal: opts.abortSignal,
  });

  return {
    filekey,
    downloadEncryptedQueryParam,
    aeskey: aeskey.toString("hex"),
    fileSize: rawsize,
    fileSizeCiphertext: filesize,
  };
}

/** Upload a local image file to the Weixin CDN with AES-128-ECB encryption. */
export async function uploadFileToWeixin(params: {
  filePath: string;
  mediaSource: WeixinMediaSource;
  toUserId: string;
  opts: WeixinApiOptions;
  cdnBaseUrl: string;
}): Promise<UploadedFileInfo> {
  return uploadMediaToCdn({
    ...params,
    mediaType: UploadMediaType.IMAGE,
    label: "uploadFileToWeixin",
  });
}

/** Upload a local video file to the Weixin CDN. */
export async function uploadVideoToWeixin(params: {
  filePath: string;
  mediaSource: WeixinMediaSource;
  toUserId: string;
  opts: WeixinApiOptions;
  cdnBaseUrl: string;
}): Promise<UploadedFileInfo> {
  return uploadMediaToCdn({
    ...params,
    mediaType: UploadMediaType.VIDEO,
    label: "uploadVideoToWeixin",
  });
}

/**
 * Upload a local file attachment (non-image, non-video) to the Weixin CDN.
 * Uses media_type=FILE; no thumbnail required.
 */
export async function uploadFileAttachmentToWeixin(params: {
  filePath: string;
  mediaSource: WeixinMediaSource;
  fileName: string;
  toUserId: string;
  opts: WeixinApiOptions;
  cdnBaseUrl: string;
}): Promise<UploadedFileInfo> {
  return uploadMediaToCdn({
    ...params,
    mediaType: UploadMediaType.FILE,
    label: "uploadFileAttachmentToWeixin",
  });
}
