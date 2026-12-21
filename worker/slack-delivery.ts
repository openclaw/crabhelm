import type { SlackTurnSource } from "../src/turn.js";

const retryableCodes = new Set(["fatal_error", "internal_error", "ratelimited", "request_timeout", "service_unavailable"]);

export function slackDeliveryRetryable(status: number, code?: string): boolean {
  return status === 429 || status >= 500 || retryableCodes.has(code ?? "");
}

export async function postTurnReply(
  send: typeof globalThis.fetch,
  token: string,
  source: SlackTurnSource,
  text: string,
): Promise<void> {
  const response = await send("https://slack.com/api/chat.postMessage", {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({
      channel: source.channelId,
      thread_ts: source.threadTs,
      text,
      unfurl_links: false,
      unfurl_media: false,
    }),
  });
  const result = await boundedSlackResponse(response);
  if (!response.ok || result.ok !== true) {
    throw new SlackDeliveryError(response.status, result.error);
  }
}

export function deliveryFailed(jobId: string, attempts: number, error: unknown): boolean {
  const terminal = (error instanceof SlackDeliveryError && !error.retryable) || attempts >= 5;
  console.error(JSON.stringify({
    event: "slack_turn_delivery_failed",
    jobId,
    attempt: attempts,
    terminal,
    error: error instanceof Error ? error.message : String(error),
  }));
  return terminal;
}

async function boundedSlackResponse(response: Response): Promise<{ ok?: boolean; error?: string }> {
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > 128 * 1024) throw new Error("Slack delivery response is too large");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > 128 * 1024) throw new Error("Slack delivery response is too large");
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as { ok?: boolean; error?: string };
  } catch {
    throw new Error(`Slack delivery returned invalid JSON (${response.status})`);
  }
}

class SlackDeliveryError extends Error {
  readonly retryable: boolean;

  constructor(status: number, code?: string) {
    super(`Slack delivery failed: ${code ?? status}`);
    this.retryable = slackDeliveryRetryable(status, code);
  }
}
