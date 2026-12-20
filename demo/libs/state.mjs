export function initialState(incident) {
  return {
    incident: incident.id,
    node: 'assess',
    severity: null,
    seen: [],
    target: null,
    stopped: false,
    analysis: null,
    analysis_ms: null,
    analysis_model: null,
    possible_causes: [],
    root_cause: null,
    action: null,
    healthy: null,
    applied_sops: [],
    check: null,
    comm: null,
    closeout: null,
  };
}
