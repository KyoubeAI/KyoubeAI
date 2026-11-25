// Asking the core's decision about many tasks or projects at once, for the restricted search and the
// restricted Inbox (core-entry.ts, attention.ts). No dependencies: bundled into decide.mjs.

/** How many questions go to the core's decision at once. */
export const DECISION_CONCURRENCY = 8;

/** One question for the core's decision: an action on a task or project. */
export type Subject = { key: string; action: string; resource: Record<string, unknown> };

/**
 * Asks the core's decision about each subject, at most DECISION_CONCURRENCY at once, in order. A
 * failure rejects, and no further decision starts after it.
 */
export async function decideEach(subjects: Subject[], decide: (action: string, resource: Record<string, unknown>) => Promise<{ allowed: boolean }>): Promise<Map<string, boolean>> {
  const answers = new Map<string, boolean>();
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < subjects.length) {
      const subject = subjects[next]!;
      next += 1;
      try {
        answers.set(subject.key, (await decide(subject.action, subject.resource))?.allowed === true);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DECISION_CONCURRENCY, subjects.length) }, worker));
  return answers;
}
