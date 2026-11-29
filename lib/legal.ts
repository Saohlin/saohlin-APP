import { router } from 'expo-router';

import { isLegalDocId, type LegalDocId } from './legalDocuments';

export type LegalDoc = LegalDocId;

/**
 * Opens one of the Legal & Privacy pages inside the app (`app/legal/[doc].tsx`).
 * Claudia, 20 Nov 2026: no redirect to an external website. The route is public,
 * so registration and the paywall can link here before an account exists.
 */
export function openLegal(doc: LegalDoc) {
  router.push({ pathname: '/legal/[doc]', params: { doc } });
}

export { isLegalDocId };
