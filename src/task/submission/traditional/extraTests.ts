import { CanceledError } from "@/error";

import { SubmissionStatus } from "..";

const ATTEMPTS = 3;

async function checkExtraTest(id: number, evaluate: (id: number) => Promise<SubmissionStatus>) {
  /* eslint-disable no-await-in-loop */
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const verdict = await evaluate(id);
      if (verdict === SubmissionStatus.JudgementFailed) throw new Error("Extra test checker failed");
      if (verdict !== SubmissionStatus.TimeLimitExceeded) return verdict;

      const confirmation = await evaluate(id);
      if ([SubmissionStatus.Accepted, SubmissionStatus.TimeLimitExceeded].includes(confirmation)) return confirmation;
      throw new Error("Extra test time limit failure was not reproducible");
    } catch (error) {
      if (error instanceof CanceledError || attempt === ATTEMPTS) throw error;
    }
  }
  /* eslint-enable no-await-in-loop */
  return undefined;
}

export async function evaluateExtraTests(caseIds: number[], evaluate: (id: number) => Promise<SubmissionStatus>) {
  for (const id of caseIds) {
    // eslint-disable-next-line no-await-in-loop
    const verdict = await checkExtraTest(id, evaluate);
    if (verdict !== SubmissionStatus.Accepted) return { failedCaseId: id, verdict };
  }
  return null;
}
