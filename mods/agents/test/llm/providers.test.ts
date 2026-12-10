/**
 * Copyright (C) 2026 by Mikro SRL. MIT License.
 *
 * What createChatModel sends to Anthropic. Claude Sonnet 5.5 answers a
 * non-default `temperature` or a forced tool choice with a 400, so neither may
 * reach it; older Claude models keep both.
 */
import { expect } from "chai";
import sinon from "sinon";
import { z } from "zod";
import { HumanMessage } from "@langchain/core/messages";
import { createChatModel } from "../../src/llm/providers.js";
import { invokeTextPrompt } from "../../src/llm/invokeTextPrompt.js";
import { createInvokeLLM } from "../../src/llm/createInvokeLLM.js";
import { logger } from "../../src/logger.js";
import type { Agent } from "../../src/llm/types.js";

type RequestBody = {
  model: string;
  temperature?: number;
  tool_choice?: { type: string };
  output_config?: { effort?: string; format?: { type: string } };
};

/** Answers every Anthropic request with `content` and records the request bodies. */
function stubAnthropic(
  content: unknown[],
  stop: object = { stop_reason: "end_turn" }
): RequestBody[] {
  const bodies: RequestBody[] = [];
  sinon.stub(globalThis, "fetch").callsFake(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as RequestBody;
    bodies.push(body);
    return new Response(
      JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: body.model,
        content,
        stop_sequence: null,
        ...stop,
        usage: { input_tokens: 1, output_tokens: 1 }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  });
  return bodies;
}

const sonnet = { vendor: "anthropic" as const, apiKey: "test-key", model: "claude-sonnet-5-5" };
const opus = { ...sonnet, model: "claude-opus-4-6" };

describe("createChatModel (anthropic)", () => {
  afterEach(() => sinon.restore());

  it("sends Claude Sonnet 5.5 an effort and no temperature", async () => {
    const bodies = stubAnthropic([{ type: "text", text: "hola" }]);

    await createChatModel(sonnet, { temperature: 0.7 }).invoke([new HumanMessage("hola")]);

    expect(bodies[0].model).to.equal("claude-sonnet-5-5");
    expect(bodies[0]).to.not.have.property("temperature");
    expect(bodies[0].output_config?.effort).to.equal("low");
  });

  it("asks Claude Sonnet 5.5 for structured output as a JSON schema, not a forced tool call", async () => {
    const bodies = stubAnthropic([{ type: "text", text: '{"pass":true}' }]);

    const answer = await createChatModel(sonnet, { temperature: 0.1 })
      .withStructuredOutput(z.object({ pass: z.boolean() }))
      .invoke([new HumanMessage("¿es un saludo?")]);

    expect(answer).to.deep.equal({ pass: true });
    expect(bodies[0]).to.not.have.property("tool_choice");
    expect(bodies[0].output_config?.format?.type).to.equal("json_schema");
    expect(bodies[0].output_config?.effort).to.equal("low");
  });

  it("keeps the temperature and the forced tool call on older Claude models", async () => {
    const bodies = stubAnthropic([
      { type: "tool_use", id: "toolu_test", name: "extract", input: { pass: true } }
    ]);

    await createChatModel(opus, { temperature: 0.1 })
      .withStructuredOutput(z.object({ pass: z.boolean() }))
      .invoke([new HumanMessage("¿es un saludo?")]);

    expect(bodies[0].temperature).to.equal(0.1);
    expect(bodies[0].tool_choice?.type).to.equal("tool");
    expect(bodies[0]).to.not.have.property("output_config");
  });
});

describe("invokeTextPrompt", () => {
  afterEach(() => sinon.restore());

  it("returns the text of a reply that starts with a thinking block", async () => {
    stubAnthropic([
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "text", text: "Resumen del mes." }
    ]);

    expect(await invokeTextPrompt(sonnet, "resume")).to.equal("Resumen del mes.");
  });
});

describe("createInvokeLLM", () => {
  afterEach(() => sinon.restore());

  it("logs why there is no reply when Claude declines the turn", async () => {
    stubAnthropic([], {
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "general_harms", explanation: null }
    });
    const warn = sinon.stub(logger, "warn");
    const agent = {
      name: "María",
      systemPrompt: "Eres María.",
      allowedTools: [],
      temperature: 0.7
    } as unknown as Agent;
    const invokeLLM = createInvokeLLM(agent, [], async () => ({ success: true, message: "" }), {
      models: { model: sonnet, visionModel: sonnet }
    });

    const result = await invokeLLM([], "hola");

    expect(result.text).to.equal("");
    expect(warn.calledWith("llm declined to answer", { agent: "María", category: "general_harms" }))
      .to.be.true;
  });
});
