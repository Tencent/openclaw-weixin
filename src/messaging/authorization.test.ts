import { describe, expect, it } from "vitest";

import { resolveWeixinInboundAuthorization } from "./authorization.js";

const commands = {
  shouldComputeCommandAuthorized: (body: string) => body.startsWith("/"),
};

describe("resolveWeixinInboundAuthorization", () => {
  it("preserves legacy message access when no owner is stored", async () => {
    const result = await resolveWeixinInboundAuthorization({
      senderId: "sender",
      ownerId: undefined,
      rawBody: "hello",
      config: {},
      commands,
    });

    expect(result).toEqual({ senderAllowed: true, commandAuthorized: undefined });
  });

  it("does not authorize commands when no owner is stored", async () => {
    const result = await resolveWeixinInboundAuthorization({
      senderId: "sender",
      ownerId: undefined,
      rawBody: "/status",
      config: {},
      commands,
    });

    expect(result).toEqual({ senderAllowed: true, commandAuthorized: false });
  });

  it.each([
    { ownerId: undefined, senderId: "peer", rawBody: "hello", allowed: false, command: undefined },
    { ownerId: "   ", senderId: "peer", rawBody: "/status", allowed: false, command: false },
    { ownerId: "owner", senderId: "peer", rawBody: "hello", allowed: false, command: undefined },
    { ownerId: "owner", senderId: "owner", rawBody: "hello", allowed: true, command: undefined },
    { ownerId: "owner", senderId: "owner", rawBody: "/status", allowed: true, command: true },
  ])("applies requireBoundOwner to owner=$ownerId sender=$senderId body=$rawBody", async (row) => {
    const result = await resolveWeixinInboundAuthorization({
      senderId: row.senderId,
      ownerId: row.ownerId,
      rawBody: row.rawBody,
      config: { channels: { "openclaw-weixin": { requireBoundOwner: true } } },
      commands,
    });

    expect(result).toEqual({ senderAllowed: row.allowed, commandAuthorized: row.command });
  });

  it("admits the stored owner and authorizes commands", async () => {
    const result = await resolveWeixinInboundAuthorization({
      senderId: "sender",
      ownerId: "sender",
      rawBody: "/status",
      config: {},
      commands,
    });

    expect(result).toEqual({ senderAllowed: true, commandAuthorized: true });
  });

  it("rejects a sender who is not the QR-scanned account owner", async () => {
    const result = await resolveWeixinInboundAuthorization({
      senderId: "sender",
      ownerId: "owner",
      rawBody: "/status",
      config: {},
      commands,
    });

    expect(result).toEqual({ senderAllowed: false, commandAuthorized: false });
  });
});
