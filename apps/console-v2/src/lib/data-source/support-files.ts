// Files on support cases. The server says who may add and see each one; files on internal notes stay with staff.
import {
  liveBackendUnavailableError,
  liveRpc,
  liveRpcTarget,
  readFunctionErrorMessage,
  resolve_resource_download_url_v1,
  seed,
  sleep,
} from '../data-source';
import { SEED_MODE_ENABLED } from '../seed-loader';
import { getSupabaseClient } from '../supabase';

export interface SupportCaseFile {
  message_id: string;
  file_name: string;
  size_bytes: number | null;
  staff_only: boolean;
  created_at: string;
}

export interface NewSupportCaseFile {
  caseId: string;
  file: File;
  note: string;
  staffOnly: boolean;
  idempotencyKey: string;
}

interface SeedMessage {
  id: string;
  support_case_id: string;
  direction: string;
  sent_at: string;
  attachments?: Array<{ id: string; name: string }>;
}

/** Files added while the demo data is in use. */
const demoFiles = new Map<string, SupportCaseFile[]>();

export async function listSupportCaseFiles(caseId: string): Promise<SupportCaseFile[]> {
  const live = await liveRpc<SupportCaseFile[]>('support_case_files_v1', { p_support_case_id: caseId });
  if (live) return Array.isArray(live.data) ? live.data : [];
  await sleep(40);
  const messages = ((seed as Record<string, unknown>).support_messages ?? []) as SeedMessage[];
  return [
    ...messages
      .filter((message) => message.support_case_id === caseId)
      .flatMap((message) =>
        (message.attachments ?? []).map((file) => ({
          message_id: file.id,
          file_name: file.name,
          size_bytes: null,
          staff_only: message.direction === 'internal',
          created_at: message.sent_at,
        })),
      ),
    ...(demoFiles.get(caseId) ?? []),
  ];
}

export async function sendSupportCaseFile(input: NewSupportCaseFile): Promise<void> {
  const client = getSupabaseClient();
  if (!client) {
    if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('support-case-files');
    await sleep(40);
    demoFiles.set(input.caseId, [
      ...(demoFiles.get(input.caseId) ?? []),
      {
        message_id: input.idempotencyKey,
        file_name: input.file.name,
        size_bytes: input.file.size,
        staff_only: input.staffOnly,
        created_at: new Date().toISOString(),
      },
    ]);
    return;
  }
  const form = new FormData();
  form.set('support_case_id', input.caseId);
  form.set('idempotency_key', input.idempotencyKey);
  form.set('body', input.note);
  form.set('internal', String(input.staffOnly));
  form.set('file', input.file, input.file.name);
  const { data, error } = await client.functions.invoke<{ ok?: boolean }>('support-case-files', {
    body: form,
  });
  if (error) throw new Error(await readFunctionErrorMessage(error, 'support_file_failed'));
  if (data?.ok !== true) throw new Error('support_file_failed');
}

const SAMPLE_FILE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 300"><rect width="480" height="300" rx="16" fill="white"/><path d="M60 80h360M60 130h300M60 180h340" stroke="black" stroke-width="8"/></svg>';

/** The server checks again, then signs a link that works for two minutes. */
export async function supportCaseFileUrl(messageId: string): Promise<string> {
  if (!liveRpcTarget()) {
    if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('ui-resource-download');
    return URL.createObjectURL(new Blob([SAMPLE_FILE], { type: 'image/svg+xml' }));
  }
  return (await resolve_resource_download_url_v1({ resource: 'support_case_file', id: messageId })).url;
}
