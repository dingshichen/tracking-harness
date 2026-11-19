import { tool } from "@langchain/core/tools";
import { interrupt } from "@langchain/langgraph";
import { createMiddleware } from "langchain";
import { z } from "zod";
import type { ClarifyingQuestion } from "@tracking-harness/protocol";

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

export interface ClarificationInterruptPayload {
  kind: "clarification";
  title: string;
  description?: string;
  questions: ClarifyingQuestion[];
}

/**
 * Registers the `request_clarification` tool backed by LangGraph `interrupt()`,
 * enabling structured Clarifying Cards before executing ambiguous multi-step tasks.
 */
export function createClarifyingCardMiddleware() {
  const requestClarificationTool = tool(
    async (input) => {
      const payload: ClarificationInterruptPayload = {
        kind: "clarification",
        title: input.title,
        description: input.description,
        questions: input.questions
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
