import { decisions } from './aigw.mjs';
import { withProviderRetry } from './retry.mjs';

export async function decide(agent, { state, questions, signal }) {
  if (!agent.decision_model) {
    throw new Error(
      'agent.switch() needs a decision_model — pass decision_model to Agent.factory() ' +
        '(e.g. "local:h2o-lightning-4b").',
    );
  }
  return await withProviderRetry(
    (attempt) =>
      decisions({
        model: agent.decision_model,
        state,
        questions,
        signal: attempt?.signal ?? signal ?? undefined,
        base_url: agent.base_url,
        api_key: agent.api_key,
        ca_file: agent.ca_file,
      }),
    {
      ...(agent.timeout_ms != null ? { timeoutMs: agent.timeout_ms } : {}),
      ...(signal ? { signal } : {}),
      ...(agent.retry_attempts != null ? { attempts: agent.retry_attempts } : {}),
    },
  );
}