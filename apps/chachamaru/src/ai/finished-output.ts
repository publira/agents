import type { FinishReason } from "ai";

/** What {@link finishedOutput} reads of a `generateText` result. */
interface StructuredResult<Output> {
  finishReason: FinishReason;
  rawFinishReason: string | undefined;
  readonly output: Output;
}

/**
 * The structured output of a call the model finished. The AI SDK also parses
 * the text of a response that ended for another reason, such as
 * `schema_enforcement_failed`, whose output the provider says to discard, so
 * such a response is thrown as a failed model call even when its text would
 * pass the schema.
 */
export const finishedOutput = <Output>(
  result: StructuredResult<Output>
): Output => {
  if (result.finishReason !== "stop") {
    throw new Error(
      `The model did not finish its answer: ${result.rawFinishReason ?? result.finishReason}`
    );
  }

  return result.output;
};
