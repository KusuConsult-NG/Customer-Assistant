/** Which cases are still open, and which are finished: one answer for every page that counts them. */
export const OPEN_TICKET_STATUSES = ['OPEN', 'IN_PROGRESS', 'PENDING_CUSTOMER'] as const;
export const FINISHED_TICKET_STATUSES = ['RESOLVED', 'CLOSED'] as const;
