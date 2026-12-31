import path from "node:path";
import type { WeixinApiOptions } from "../api/api.js";
import { logger } from "../util/logger.js";
import { getMimeFromFilename } from "../media/mime.js";
import { sendFileMessageWeixin, sendImageMessageWeixin, sendVideoMessageWeixin } from "./send.js";
import {
  uploadFileAttachmentToWeixin,
  uploadFileToWeixin,
  uploadVideoToWeixin,
  type WeixinMediaSource,
} from "../cdn/upload.js";
import { loadWebMediaRaw } from "openclaw/plugin-sdk/web-media";
import { buildOutboundMediaLoadOptions } from "openclaw/plugin-sdk/media-runtime";

/**
 * Upload a local file and send it as a weixin message, routing by MIME type:
 *   video/*  → uploadVideoToWeixin        + sendVideoMessageWeixin
 *   image/*  → uploadFileToWeixin         + sendImageMessageWeixin
 *   else     → uploadFileAttachmentToWeixin + sendFileMessageWeixin
 *
 * Used by both the auto-reply deliver path (monitor.ts) and the outbound
 * sendMedia path (channel.ts) so they stay in sync.
 */
export async function sendWeixinMediaFile(params: {
  filePath: string;
  mediaSource: WeixinMediaSource;
  to: string;
  text: string;
  opts: WeixinApiOptions & { contextToken?: string; runId?: string; accountId?: string };
  cdnBaseUrl: string;
}): Promise<{ messageId: string }> {
  const { filePath, mediaSource, to, text, opts, cdnBaseUrl } = params;
  const mime = getMimeFromFilename(filePath);
  opts.abortSignal?.throwIfAborted();
  const uploadOpts: WeixinApiOptions = {
    baseUrl: opts.baseUrl,
    token: opts.token,
    timeoutMs: opts.timeoutMs,
    abortSignal: opts.abortSignal,
  };

  if (mime.startsWith("video/")) {
    logger.info(`[weixin] sendWeixinMediaFile: uploading video filePath=${filePath} to=${to}`);
    const uploaded = await uploadVideoToWeixin({
      filePath,
      mediaSource,
      toUserId: to,
      opts: uploadOpts,
      cdnBaseUrl,
    });
    logger.info(
      `[weixin] sendWeixinMediaFile: video upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
    );
    return sendVideoMessageWeixin({ to, text, uploaded, opts, filePath, mediaMime: mime });
  }

  if (mime.startsWith("image/")) {
    logger.info(`[weixin] sendWeixinMediaFile: uploading image filePath=${filePath} to=${to}`);
    const uploaded = await uploadFileToWeixin({
      filePath,
      mediaSource,
      toUserId: to,
      opts: uploadOpts,
      cdnBaseUrl,
    });
    logger.info(
      `[weixin] sendWeixinMediaFile: image upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
    );
    return sendImageMessageWeixin({ to, text, uploaded, opts, filePath, mediaMime: mime });
  }

  // File attachment: pdf, doc, zip, etc.
  const fileName = path.basename(filePath);
  logger.info(
    `[weixin] sendWeixinMediaFile: uploading file attachment filePath=${filePath} name=${fileName} to=${to}`,
  );
  const uploaded = await uploadFileAttachmentToWeixin({
    filePath,
    mediaSource,
    fileName,
    toUserId: to,
    opts: uploadOpts,
    cdnBaseUrl,
  });
  logger.info(
    `[weixin] sendWeixinMediaFile: file upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
  );
  return sendFileMessageWeixin({ to, text, fileName, uploaded, opts, filePath, mediaMime: mime });
}

/** Read local outbound media through the host's validated media access policy. */
export async function loadWeixinLocalMedia(
  filePath: string,
  params: Parameters<typeof buildOutboundMediaLoadOptions>[0],
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const result = await loadWebMediaRaw(filePath, buildOutboundMediaLoadOptions(params));
  signal?.throwIfAborted();
  return result.buffer;
}
