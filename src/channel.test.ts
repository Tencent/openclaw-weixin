import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripChannelTargetPrefix } from "openclaw/plugin-sdk/core";

import { weixinPlugin } from "./channel.js";

const state = vi.hoisted(() => ({ account: vi.fn(), send: vi.fn(), mediaSend: vi.fn() }));
vi.mock("./auth/accounts.js", async (original) => ({
  ...(await original()),
  resolveWeixinAccount: state.account,
}));
vi.mock("./messaging/send.js", async (original) => ({
  ...(await original()),
  sendMessageWeixin: state.send,
}));
vi.mock("./messaging/send-media.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./messaging/send-media.js")>()),
  sendWeixinMediaFile: state.mediaSend,
}));
vi.mock("./messaging/outbound-hooks.js", () => ({
  applyWeixinMessageSendingHook: async ({ text }: { text: string }) => ({ text }),
  emitWeixinMessageSent: () => {},
}));
vi.mock("./util/logger.js", () => ({
  logger: { debug() {}, withAccount: () => ({ debug() {}, info() {}, warn() {}, error() {} }) },
}));

beforeEach(() => {
  vi.clearAllMocks();
  state.account.mockReturnValue({
    accountId: "test-account",
    configured: true,
    baseUrl: "https://offline.invalid",
  });
  state.send.mockResolvedValue({ messageId: "sent" });
  state.mediaSend.mockResolvedValue({ messageId: "media-sent" });
});

it("suppresses a core-recovered error notice when notifications are disabled", async () => {
  await expect(
    weixinPlugin.outbound!.sendText!({
      cfg: {},
      to: "owner@im.wechat",
      text: "old failure notice",
      accountId: "test-account",
      deliveryQueueId: "weixin-error-pending",
    }),
  ).resolves.toMatchObject({ outcome: "not_sent", messageId: "" });
  expect(state.account).not.toHaveBeenCalled();
  expect(state.send).not.toHaveBeenCalled();
});

it("checks persisted notice sender metadata when core omits the queue ID", async () => {
  await expect(
    weixinPlugin.outbound!.sendText!({
      cfg: {},
      to: "owner@im.wechat",
      text: "queued failure notice",
      accountId: "test-account",
      identity: { name: "openclaw-weixin:error-notice" },
    }),
  ).resolves.toMatchObject({ outcome: "not_sent" });
  expect(state.send).not.toHaveBeenCalled();
});

it("limits proactive local media to host-authorized roots", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "weixin-send-media-"));
  const allowedDir = path.join(root, "allowed");
  const allowed = path.join(allowedDir, "allowed.png");
  const denied = path.join(root, "denied.bin");
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a2cAAAAASUVORK5CYII=",
    "base64",
  );
  const readFile = vi.fn(async () => bytes);
  await fs.mkdir(allowedDir);
  await fs.writeFile(allowed, Buffer.from("different disk bytes"));
  await fs.writeFile(denied, bytes);
  state.account.mockReturnValue({
    accountId: "test-account",
    configured: true,
    baseUrl: "https://offline.invalid",
    cdnBaseUrl: "https://offline.invalid",
  });
  try {
    await expect(
      weixinPlugin.outbound!.sendMedia!({
        cfg: {},
        to: "owner@im.wechat",
        mediaUrl: "allowed.png",
        mediaAccess: { localRoots: [allowedDir], workspaceDir: allowedDir, readFile },
        accountId: "test-account",
      } as any),
    ).resolves.toMatchObject({ messageId: "media-sent" });
    expect(state.mediaSend).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: allowed,
        mediaSource: { kind: "local", buffer: bytes },
      }),
    );
    expect(readFile).toHaveBeenCalledOnce();

    state.mediaSend.mockClear();
    await expect(
      weixinPlugin.outbound!.sendMedia!({
        cfg: {},
        to: "owner@im.wechat",
        mediaUrl: "allowed.png",
        mediaAccess: {
          localRoots: [allowedDir],
          workspaceDir: allowedDir,
          readFile: async () => {
            throw new Error("reader rejected");
          },
        },
        accountId: "test-account",
      } as any),
    ).rejects.toThrow("reader rejected");
    expect(state.mediaSend).not.toHaveBeenCalled();

    await expect(
      weixinPlugin.outbound!.sendMedia!({
        cfg: {},
        to: "owner@im.wechat",
        mediaUrl: denied,
        mediaLocalRoots: [allowedDir],
        accountId: "test-account",
      } as any),
    ).rejects.toMatchObject({ code: "path-not-allowed" });
    expect(state.mediaSend).not.toHaveBeenCalled();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(["ordinary", "enabled notice"])("still sends %s messages", async (kind) => {
  await expect(
    weixinPlugin.outbound!.sendText!({
      cfg: { channels: { "openclaw-weixin": { errorNotices: kind === "enabled notice" } } },
      to: "owner@im.wechat",
      text: "message",
      accountId: "test-account",
      ...(kind === "enabled notice" ? { identity: { name: "openclaw-weixin:error-notice" } } : {}),
    }),
  ).resolves.toMatchObject({ messageId: "sent" });
  expect(state.send).toHaveBeenCalledTimes(1);
});

describe("Weixin target chat type", () => {
  it.each(["Alice@im.wechat", "wxid_123-abc@im.wechat", " Alice@im.wechat "])(
    "classifies direct recipient %s",
    (to) => {
      expect(weixinPlugin.messaging?.inferTargetChatType?.({ to })).toBe("direct");
    },
  );

  it("classifies a channel-qualified owner after host prefix normalization", () => {
    const to = stripChannelTargetPrefix("openclaw-weixin:Alice@im.wechat", "openclaw-weixin");

    expect(to).toBe("Alice@im.wechat");
    expect(weixinPlugin.messaging?.inferTargetChatType?.({ to })).toBe("direct");
  });

  it.each([
    "",
    "owner",
    "Alice",
    "@im.wechat",
    "Alice@other",
    "Alice@im.wechat@im.wechat",
    "Alice Bob@im.wechat",
    "group:Alice@im.wechat",
    "channel:Alice@im.wechat",
    "telegram:Alice@im.wechat",
  ])("leaves unsupported target %s unclassified", (to) => {
    expect(weixinPlugin.messaging?.inferTargetChatType?.({ to })).toBeUndefined();
  });
});
