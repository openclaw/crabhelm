export type GrantRegistration = {
  invocationId: string;
  jti: string;
  argumentsDigest: string;
  expiresAt: number;
};

export type SlackTurnSource = {
  surface: "slack";
  workspaceId: string;
  channelId: string;
  threadTs: string;
};

export type EnqueueTurnInput = {
  id: string;
  eventId: string;
  clawId: string;
  requesterId: string;
  personaId: string;
  prompt: string;
  turnToken: string;
  source: SlackTurnSource;
  expiresAt: number;
};

export type RuntimeAttachment = {
  runtimeId: string;
  clawId: string;
  refreshJti: string;
  disabled?: true;
};

export function slackSessionId(source: SlackTurnSource): string {
  return `crabhelm-slack-${source.workspaceId}-${source.channelId}-${source.threadTs}`
    .replace(/[^A-Za-z0-9._-]/gu, "-")
    .slice(0, 180);
}
