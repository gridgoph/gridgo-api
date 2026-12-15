// Expiry is derived at read time. Deals, Admin intake and file holds must
// agree even when no request has written a terminal state.
export function orderFlowStatus(row, at) {
  if (row.bigOrder?.status === 'closed' || row.replacedBy) return 'declined';
  if (row.status === 'ordered' || row.status === 'declined') return row.status;
  return Date.parse(row.expiresAt) <= Date.parse(at) ? 'expired' : row.status;
}

export const activeOrderFlowRequest = (row, at) =>
  ['waiting', 'discussing', 'agreed'].includes(orderFlowStatus(row, at));
