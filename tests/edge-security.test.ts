import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { slackIdentity } from "../src/slack-identity.js";
import { verifySlackRequest } from "../worker/slack-signature.js";
import { deliveryFailed, postTurnReply, slackDeliveryRetryable } from "../worker/slack-delivery.js";
import { decryptTurnPayload, encryptTurnPayload } from "../worker/turn-envelope.js";

test("Slack request verification binds body, timestamp, and signing secret", async () => {
  const secret = "slack-signing-secret";
  const timestamp = 1_750_000_000;
  const body = new TextEncoder().encode('{"type":"url_verification","challenge":"proof"}');
  const signature = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${new TextDecoder().decode(body)}`).digest("hex")}`;
  const headers = new Headers({ "x-slack-request-timestamp": String(timestamp), "x-slack-signature": signature });
  assert.equal(await verifySlackRequest(headers, body, secret, timestamp * 1000), true);
  assert.equal(await verifySlackRequest(headers, new TextEncoder().encode("tampered"), secret, timestamp * 1000), false);
  assert.equal(await verifySlackRequest(headers, body, "wrong-secret", timestamp * 1000), false);
  assert.equal(await verifySlackRequest(headers, body, secret, (timestamp + 301) * 1000), false);
});

test("turn payload encryption binds ciphertext to one job", async () => {
  const key = randomBytes(32).toString("base64url");
  const envelope = await encryptTurnPayload(key, "job-1", { prompt: "private prompt" });
  assert.doesNotMatch(envelope, /private prompt/u);
  assert.deepEqual(await decryptTurnPayload(key, "job-1", envelope), { prompt: "private prompt" });
  await assert.rejects(decryptTurnPayload(key, "job-2", envelope), /could not be decrypted/u);
});

test("Slack identity falls back to the signed workspace user without profile enrichment", () => {
  assert.deepEqual(slackIdentity("U012345"), { label: "U012345" });
});

test("Slack delivery retry policy terminates permanent errors", () => {
  assert.equal(slackDeliveryRetryable(429, "ratelimited"), true);
  assert.equal(slackDeliveryRetryable(503), true);
  assert.equal(slackDeliveryRetryable(200, "internal_error"), true);
  assert.equal(slackDeliveryRetryable(200, "channel_not_found"), false);
  assert.equal(slackDeliveryRetryable(401, "invalid_auth"), false);
});

test("turn replies preserve thread routing and stop retrying permanent Slack errors", async (t) => {
  t.mock.method(console, "error", () => {});
  const source = { surface: "slack" as const, workspaceId: "T1", channelId: "C2", threadTs: "3.4" };
  const send: typeof fetch = async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), {
      channel: "C2", thread_ts: "3.4", text: "reply", unfurl_links: false, unfurl_media: false,
    });
    return Response.json({ ok: false, error: "channel_not_found" });
  };
  await assert.rejects(postTurnReply(send, "test", source, "reply"), (error) => {
    assert.match(String(error), /channel_not_found/);
    return deliveryFailed("job", 1, error);
  });
  assert.equal(deliveryFailed("job", 4, new Error("timeout")), false);
  assert.equal(deliveryFailed("job", 5, new Error("timeout")), true);
});
