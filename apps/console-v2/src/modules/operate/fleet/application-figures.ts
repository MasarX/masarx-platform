// application-figures.ts: document counts and waiting time of a driver application.
export interface ApplicationFacts {
  created_at?: string | null;
  age_seconds?: number | null;
  verification_documents?: Array<{ type: string; status: string }> | null;
  verification_documents_count?: number;
  missing_document_count?: number;
}

const DAY_SECONDS = 86_400;

export function applicationDocuments(application: ApplicationFacts): {
  total: number;
  missing: number;
  missingTypes: string[];
} {
  const documents = Array.isArray(application.verification_documents)
    ? application.verification_documents
    : [];
  const missingTypes = documents
    .filter((document) => document.status === 'missing')
    .map((document) => document.type);
  return {
    total: application.verification_documents_count ?? documents.length,
    missing: application.missing_document_count ?? missingTypes.length,
    missingTypes,
  };
}

/** Whole days since the application was sent, or null when the record has no usable date. */
export function applicationWaitDays(application: ApplicationFacts, now: Date): number | null {
  if (typeof application.age_seconds === 'number') return Math.floor(application.age_seconds / DAY_SECONDS);
  const sent = application.created_at ? new Date(application.created_at).getTime() : Number.NaN;
  return Number.isNaN(sent) ? null : Math.floor((now.getTime() - sent) / 1000 / DAY_SECONDS);
}
