/**
 * Copyright (C) 2026 by Mikro SRL. MIT License.
 */
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatOpenAI } from "@langchain/openai";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { type LLMConfig, llmConfigSchema, LLM_VENDORS, type LLMVendor } from "@mikro/common";

// Re-export for backward compatibility
export { llmConfigSchema, LLM_VENDORS, type LLMConfig, type LLMVendor };

/**
 * Model registry per vendor.
 * Lists all supported models and which ones support vision.
 */
const MODEL_REGISTRY: Record<LLMVendor, { models: string[]; visionModels: string[] }> = {
  openai: {
    models: ["gpt-4o", "gpt-4o-mini", "gpt-5.2", "gpt-5-mini", "gpt-4.1"],
    visionModels: ["gpt-4o", "gpt-4o-mini", "gpt-5.2", "gpt-5-mini", "gpt-4.1"]
  },
  anthropic: {
    models: ["claude-opus-4-6", "claude-sonnet-5-5", "claude-haiku-4-5-20251001"],
    visionModels: ["claude-opus-4-6", "claude-sonnet-5-5", "claude-haiku-4-5-20251001"]
  },
  google: {
    models: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"],
    visionModels: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"]
  }
};

/**
 * Get all supported models for a vendor.
 */
export function getModelsForVendor(vendor: LLMVendor): string[] {
  return MODEL_REGISTRY[vendor].models;
}

/**
 * Get all vision-capable models for a vendor.
 */
export function getVisionModelsForVendor(vendor: LLMVendor): string[] {
  return MODEL_REGISTRY[vendor].visionModels;
}

/**
 * Check if a model supports vision for the given vendor.
 */
export function isVisionModel(vendor: LLMVendor, model: string): boolean {
  return MODEL_REGISTRY[vendor].visionModels.includes(model);
}

/**
 * Validate that a model is valid for the given vendor.
 * @throws Error if model is not valid for vendor
 */
export function validateModelForVendor(
  config: LLMConfig,
  options?: { requireVision?: boolean }
): void {
  const { vendor, model } = config;
  const registry = MODEL_REGISTRY[vendor as LLMVendor];

  if (!registry.models.includes(model)) {
    throw new Error(
      `Invalid model "${model}" for vendor "${vendor}". ` +
        `Valid models are: ${registry.models.join(", ")}`
    );
  }

  if (options?.requireVision && !registry.visionModels.includes(model)) {
    throw new Error(
      `Model "${model}" does not support vision for vendor "${vendor}". ` +
        `Vision-capable models are: ${registry.visionModels.join(", ")}`
    );
  }
}

/**
 * OpenAI models that only support the default temperature (1).
 * Passing any other temperature causes: "Only the default (1) value is supported."
 */
const OPENAI_FIXED_TEMPERATURE_MODELS = ["gpt-5.2", "gpt-5-mini", "gpt-4.1"];

/**
 * Claude models whose API takes no `temperature` (a non-default value is a 400)
 * and no forced tool choice (also a 400). They think before answering instead,
 * and `effort` sets how much.
 */
const ANTHROPIC_EFFORT_MODELS = ["claude-sonnet-5-5"];

/**
 * How hard an effort model thinks. "low" suits chat, summaries and judging: it
 * skips thinking on simple turns, so WhatsApp replies stay fast.
 */
const ANTHROPIC_EFFORT = "low";

/**
 * A Claude effort model. LangChain's structured output forces a tool call by
 * default, which these models reject, so it asks for a JSON schema reply instead.
 */
class ChatAnthropicEffort extends ChatAnthropic {
  // The base method is overloaded; this passes every overload straight through.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override withStructuredOutput(schema: any, config?: any): any {
    return super.withStructuredOutput(schema, { method: "jsonSchema", ...config });
  }
}

/**
 * Create a LangChain chat model based on configuration.
 * @param config - LLM configuration with vendor, apiKey, and model
 * @param options - Additional options for the model (`temperature` does not apply
 *   to Claude effort models, which take none)
 * @returns LangChain BaseChatModel instance
 */
export function createChatModel(
  config: LLMConfig,
  options?: { temperature?: number }
): BaseChatModel {
  const { vendor, apiKey, model } = config;
  const requestedTemp = options?.temperature ?? 0.7;

  switch (vendor) {
    case "openai": {
      // Some models only support temperature=1; use 1 for those, else requested value
      const temperature = OPENAI_FIXED_TEMPERATURE_MODELS.some(
        (m) => model === m || model.startsWith(`${m}-`)
      )
        ? 1
        : requestedTemp;
      return new ChatOpenAI({
        apiKey,
        model,
        temperature,
        // Use maxCompletionTokens so newer models (gpt-5.x) get the correct API parameter
        // instead of deprecated max_tokens which they reject
        maxCompletionTokens: 4096
      });
    }

    case "anthropic":
      if (ANTHROPIC_EFFORT_MODELS.includes(model)) {
        return new ChatAnthropicEffort({
          apiKey,
          model,
          outputConfig: { effort: ANTHROPIC_EFFORT }
        });
      }
      return new ChatAnthropic({
        apiKey,
        model,
        temperature: requestedTemp
      });

    case "google":
      return new ChatGoogleGenerativeAI({
        apiKey,
        model,
        temperature: requestedTemp
      });

    default:
      throw new Error(`Unknown vendor: ${vendor}`);
  }
}
