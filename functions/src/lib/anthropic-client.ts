/**
 * Anthropic 비밀 키와 요강 해석용 모델 클라이언트 (챗봇 chatbot.ts와 요강 함수 rulebook.ts가 함께 쓴다).
 */
import Anthropic from "@anthropic-ai/sdk";
import { defineSecret } from "firebase-functions/params";
import type { RulebookModelClient } from "./rulebook-interpret";
import { TESTER_MODELS } from "../chatbot-tester";

export const anthropicApiKey = defineSecret("ANTHROPIC_API_KEY");

/** 관리자: Opus(정교한 처리) + Haiku 폴백, 테스터(T1 공개 테스트 비용): Haiku 하나 — chatbot.ts와 같다 */
export const ADMIN_RULEBOOK_MODELS = ["claude-opus-5-5", "claude-haiku-5-5"] as const;

export function rulebookModelsFor(tester: boolean): { models: readonly string[]; effort: "high" | "medium" } {
  return tester ? { models: TESTER_MODELS, effort: "medium" } : { models: ADMIN_RULEBOOK_MODELS, effort: "high" };
}

/** 긴 요강·생각이 길어질 수 있어 스트리밍으로 받고 끝난 메시지만 쓴다 */
export function anthropicRulebookClient(apiKey: string): RulebookModelClient {
  const client = new Anthropic({ apiKey });
  return { create: params => client.messages.stream(params).finalMessage() };
}
