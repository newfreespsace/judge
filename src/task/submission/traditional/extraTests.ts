import { CanceledError } from "@/error";

import { SubmissionStatus } from "..";

const ATTEMPTS = 3;

async function checkExtraTest<Result extends { status: string }>(
  id: number,
  evaluate: (id: number) => Promise<Result>
) {
  /* eslint-disable no-await-in-loop */
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const result = await evaluate(id);
      if (result.status === SubmissionStatus.JudgementFailed) throw new Error("Extra test checker failed");
      if (result.status !== SubmissionStatus.TimeLimitExceeded) return result;

      const confirmation = await evaluate(id);
      if (
        confirmation.status === SubmissionStatus.Accepted ||
        confirmation.status === SubmissionStatus.TimeLimitExceeded
      )
        return confirmation;
      throw new Error("Extra test time limit failure was not reproducible");
    } catch (error) {
      if (error instanceof CanceledError || attempt === ATTEMPTS) throw error;
    }
  }
  /* eslint-enable no-await-in-loop */
  return undefined;
}

export async function evaluateExtraTests<Result extends { status: string }>(
  caseIds: number[],
  evaluate: (id: number) => Promise<Result>,
  onProgress: (index: number, result: Result | "Running") => void
) {
  for (const [index, id] of caseIds.entries()) {
    onProgress(index, "Running");
    // eslint-disable-next-line no-await-in-loop
    const result = await checkExtraTest(id, evaluate);
    onProgress(index, result);
    if (result.status !== SubmissionStatus.Accepted) return { failedCaseId: id, verdict: result.status };
  }
  return null;
}
