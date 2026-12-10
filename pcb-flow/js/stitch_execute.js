async (a) => {
  window.__pcbFlowStitchTransactions ||= Object.create(null);
  return dispatchStitchExecution(r, a, window.__pcbFlowStitchTransactions);
}
