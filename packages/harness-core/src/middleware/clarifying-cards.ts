import { tool } from "@langchain/core/tools";
import { interrupt } from "@langchain/langgraph";
import { createMiddleware } from "langchain";
import { z } from "zod";
import {
  normalizeClarifyingQuestions,
  type ClarifyingQuestion
} from "@tracking-harness/protocol";

const ClarifyingInputSchema = z.object({
  title: z.string().describe("Short heading for the clarifying card"),
  description: z.string().optional().describe("Why this clarification is needed"),
  questions: z
    .array(
      z.object({
        id: z.string(),
        question: z.string(),
        multiSelect: z.boolean().default(false),
        allowFreeText: z.boolean().default(true),
        options: z
          .array(
            z.object({
              id: z.string(),
              label: z.string(),
              description: z.string().optional(),
              recommended: z.boolean().optional()
            })
          )
          .min(1)
      })
    )
    .min(1)
});

/** 暂停执行后展示给用户的澄清卡片，答案会原样恢复给模型。 */
export interface ClarificationInterruptPayload {
  kind: "clarification";
  title: string;
  description?: string;
  questions: ClarifyingQuestion[];
}

/**
 * 注册由 LangGraph `interrupt()` 支持的 `request_clarification` 工具，
 * 以便在执行含糊的多步骤任务前展示结构化 Clarifying Cards。
 */
export function createClarifyingCardMiddleware() {
  const requestClarificationTool = tool(
    async (input) => {
      const payload: ClarificationInterruptPayload = {
        kind: "clarification",
        title: input.title,
        description: input.description,
        questions: normalizeClarifyingQuestions(input.questions)
      };
      const answers = interrupt(payload);
      return JSON.stringify({
        status: "clarified",
        answers
      });
    },
    {
      name: "request_clarification",
      description:
        "Present structured single-select or multi-select clarifying questions to the user when intent or constraints are ambiguous before taking irreversible actions.",
      schema: ClarifyingInputSchema
    }
  );

  return createMiddleware({
    name: "ClarifyingCardMiddleware",
    tools: [requestClarificationTool]
  });
}
