const PENDING_VISITOR_KEY = "ledger.pendingVisitorId";

/**
 * The visitor id Pendo is started with before anyone has signed in.
 *
 * Starting Pendo with an empty id makes the sign-up page's visitor anonymous,
 * and `signUp` then identifies a different, brand-new id. Pendo keeps those
 * two as separate visitors, so every funnel that runs from Sign Up through
 * Create Account to Workspace Setup and the Dashboard loses the visitor at the
 * hand-over and can never complete. Reusing one id on both sides of sign-up
 * keeps it a single visitor.
 *
 * Kept out of `analytics.ts` on purpose: the bot typechecks that file without
 * the DOM lib, and this one needs `localStorage`.
 */
export function getPendingVisitorId(): string {
  let id = localStorage.getItem(PENDING_VISITOR_KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(PENDING_VISITOR_KEY, id);
  }
  return id;
}

/** Hand the pending id to the new user, and forget it so the next sign-up gets its own. */
export function takePendingVisitorId(): string {
  const id = getPendingVisitorId();
  localStorage.removeItem(PENDING_VISITOR_KEY);
  return id;
}
