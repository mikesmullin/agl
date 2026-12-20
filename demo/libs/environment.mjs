export function applySop(runbook, state, sopId) {
  const healthy = runbook.causeToSop[state.root_cause] === sopId;
  return {
    ...state,
    action: sopId,
    healthy,
    applied_sops: [...(state.applied_sops || []), sopId],
  };
}
