/**
 * The Claude API behind the staff assistant (AIA-01, 02; D-026, D-226). Only this server holds
 * the key; clients never call Anthropic. Tests swap in a scripted model.
 */
import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaMessage,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { env } from "../../config/env";

export type AssistantModelCall = (params: MessageCreateParamsNonStreaming) => Promise<BetaMessage>;

let override: AssistantModelCall | null = null;
let client: Anthropic | null = null;

/** Tests only: answer with a scripted model (null restores the configured one). */
export function useAssistantModelForTests(model: AssistantModelCall | null): void {
  override = model;
}

/** The configured model, or null when the server has no AI provider. */
export function assistantModel(): AssistantModelCall | null {
  if (override) return override;
  if (env.AI_PROVIDER !== "anthropic" || !env.ANTHROPIC_API_KEY) return null;
  client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const anthropic = client;
  return (params) => anthropic.beta.messages.create(params);
}

export function assistantModelId(): string {
  return env.AI_MODEL;
}
