import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PDFDocument, PDFArray, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { seal, sha256 } from '../../config/ops/images/dev-runtime/profile.mjs';
import { decodeJwtPayload } from '../utils/jwt.js';
import { renderPreview } from './dev-label-render-probe.cjs';
import { checkExistingPolicies, inspect, proofSlot, requireMatch, withSlotLock } from './dev-slot-journeys.mjs';
import { uuid } from './dev-sweep-users.mjs';

const labelType = 'shipping';
const labelRead = 'label_design.read';

function labelFixture({ slotId, systemIdentifier, release, attemptId, expected, gateway }) {
  const sender = expected.identities.find(u => u.accountKey === 'sender_user');
  const shipment = expected.shipments.find(s => s.sender_id === expected.receipt.senderId);
  requireMatch(sender.scope === 'sender' && sender.scopeId === shipment.sender_id
    && shipment.tracking_number === expected.receipt.reference);
  // Strengthen this proof's primary identity only, leaving the shared sweep policy intact.
  sender.required = [...sender.required, labelRead];
  const binding = seal([slotId, systemIdentifier, release, sha256(gateway.bytes), attemptId, sender.id, shipment.id]);
  const draft = {
    id: attemptId, organization_id: expected.organizationId, scope_type: sender.scope, scope_id: sender.scopeId,
    label_type: labelType, created_by: sender.id, draft_name: 'dev-label/' + binding,
    draft_value: { version: 'draft', templates: { [labelType]: {
      template_key: labelType, label_type: labelType,
      page: { width_inch: 4, height_inch: 6, dpi: 203, orientation: 'portrait' },
      blocks: ['job.id', 'tracking_number'].map((value_path, i) => ({
        type: 'text', value_path, x: 20, y: 24 + i * 32, width: 248, height: 24, font_size: 9,
      })),
    } } },
  };
  // Unique to one login, even when retrying the same attempt.
  const agent = 'dev-label/' + randomUUID();
  return { sender, shipment, draft, agent, gateway };
}

function draftValues(draft) {
  return [draft.id, draft.organization_id, draft.scope_type, draft.scope_id, draft.label_type,
    draft.created_by, draft.draft_name, draft.draft_value];
}

async function ownedDraft(query, { draft }) {
  const rows = await query(`SELECT id, organization_id, scope_type, scope_id, label_type, created_by, draft_name, draft_value,
      status = 'draft' AND created_at = updated_at AND ROW(published_settings_version_id, published_at,
        archived_at, archived_by, archive_reason) IS NULL AS pristine
    FROM public.label_design_drafts WHERE id = $1 OR (organization_id = $2 AND draft_name LIKE 'dev-label/%')
    LIMIT 2 FOR UPDATE`, [draft.id, draft.organization_id]);
  requireMatch(!rows.length || isDeepStrictEqual(rows, [{ ...draft, pristine: true }]));
  return rows.length === 1;
}

async function removeDraft(query, fixture) {
  const { draft } = fixture;
  requireMatch(await ownedDraft(query, fixture));
  const deleted = await query(`DELETE FROM public.label_design_drafts WHERE id = $1 AND organization_id = $2
    AND scope_type = $3 AND scope_id = $4 AND label_type = $5 AND created_by = $6
    AND draft_name = $7 AND draft_value = $8 AND status = 'draft' RETURNING id`, draftValues(draft));
  requireMatch(deleted.length === 1 && deleted[0].id === draft.id && !await ownedDraft(query, fixture));
  const [effects] = await query(`SELECT current_setting('track_counts') = 'on'
    AND sum(n_tup_del) = 1 AND sum(n_tup_upd) = 0 AS exact
    FROM pg_catalog.pg_stat_xact_user_tables WHERE schemaname = 'public'`);
  requireMatch(effects?.exact === true);
}

async function session(query, { sender }) {
  const rows = await query(`SELECT id, user_agent FROM auth.sessions
    WHERE user_id = $1 AND user_agent LIKE 'dev-label/%' LIMIT 2 FOR UPDATE`, [sender.id]);
  requireMatch(!rows.length || (rows.length === 1 && uuid.test(rows[0].id)));
  return rows[0];
}

function sessionDigest({ draft }, row) {
  return seal([draft.draft_name, row.id, row.user_agent]);
}

// Only the private slot can attest to the session originally observed at sign-in.
// An Auth client can copy a user agent, including the per-login nonce.
async function pendingSession(query, fixture) {
  const rows = await query('SELECT digest FROM masarx_dev_slot.label_session LIMIT 2 FOR UPDATE');
  const row = await session(query, fixture);
  requireMatch(row ? rows.length === 1 && rows[0].digest === sessionDigest(fixture, row) : !rows.length);
  return row;
}

async function recordLogin(query, fixture, sessionId, reply) {
  const row = await session(query, fixture);
  if (!row) {
    requireMatch(!sessionId);
    return;
  }
  requireMatch(row.user_agent === fixture.agent);
  if (row.id !== sessionId) {
    // Only the active login can recover a lost reply. Require the original
    // issuance transaction. A conflicting reply also needs independent token proof.
    requireMatch(!reply || (typeof reply.refresh_token === 'string' && reply.refresh_token.length > 0));
    const digest = reply ? sha256(reply.refresh_token) : null;
    const [issued] = await query(`SELECT r.session_id FROM auth.refresh_tokens r JOIN auth.sessions s ON s.id = r.session_id
      WHERE s.user_id = $1 AND r.user_id = $1::uuid::text AND s.id = $2 AND s.xmin = r.xmin AND NOT r.revoked
        AND ($3::text IS NULL OR 'sha256:' || encode(sha256(convert_to(r.token, 'UTF8')), 'hex') = $3) LIMIT 1`,
    [fixture.sender.id, row.id, digest]);
    requireMatch(issued?.session_id === row.id);
  }
  await query('INSERT INTO masarx_dev_slot.label_session (digest) VALUES ($1)', [sessionDigest(fixture, row)]);
  fixture.sessionId = row.id;
}

async function revoke(query, fixture, row) {
  if (!row) {
    requireMatch(!fixture.sessionId);
    return;
  }
  const { id } = row;
  requireMatch(!fixture.sessionId || fixture.sessionId === id);
  // Use the application's targeted revocation path so the access JWT is denied
  // immediately as well as removing the session and its refresh tokens.
  const [result] = await query('SELECT request_guard.end_user_sessions_v1($1::uuid, $2::uuid) AS ended',
    [fixture.sender.id, id]);
  requireMatch(result?.ended === 1);
  const [check] = await query(`SELECT NOT EXISTS (SELECT FROM auth.sessions WHERE id = $1::uuid)
    AND NOT EXISTS (SELECT FROM auth.refresh_tokens WHERE session_id = $1::uuid)
    AND request_guard.session_revoked_v1($1::uuid::text) AS revoked`, [id]);
  requireMatch(check?.revoked === true);
  const digest = sessionDigest(fixture, row);
  const removed = await query('DELETE FROM masarx_dev_slot.label_session WHERE digest = $1 RETURNING digest', [digest]);
  requireMatch(removed.length === 1 && removed[0].digest === digest);
}

async function prepare(query, expected, fixture) {
  const { sender, shipment } = fixture;
  // Recovery must recognize both markers before reading any stored password hash.
  const recovering = await ownedDraft(query, fixture);
  await query(`CREATE TABLE IF NOT EXISTS masarx_dev_slot.label_session (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), digest text NOT NULL)`);
  const interruptedSession = await pendingSession(query, fixture);
  requireMatch(!(await inspect(query, expected, false)).needsSeed);
  await checkExistingPolicies(query, expected.identities);
  // The payload view left joins boxes. This seed has exactly one unboxed sample.
  const samples = await query(`SELECT shipment_id, organization_id, client_id, sender_id, tracking_number, shipment_box_id
    FROM public.shipment_label_payload_v WHERE shipment_id = $1 LIMIT 2`, [shipment.id]);
  requireMatch(isDeepStrictEqual(samples, [{ shipment_id: shipment.id, organization_id: expected.organizationId,
    client_id: expected.clientId, sender_id: sender.scopeId, tracking_number: shipment.tracking_number, shipment_box_id: null }]));
  await revoke(query, fixture, interruptedSession);
  return recovering;
}

async function post(fixture, path, body, jwt) {
  const { gateway, agent } = fixture;
  const headers = { apikey: gateway.key, 'content-type': 'application/json', 'user-agent': agent };
  if (jwt) headers.authorization = 'Bearer ' + jwt;
  if (path.startsWith('/rest/')) headers['content-profile'] = 'api';
  const response = await fetch(gateway.origins.kong + path, {
    method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
    redirect: 'error', cache: 'no-store',
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    requireMatch(size <= 256 * 1024);
    chunks.push(chunk);
  }
  return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
}

async function signIn(fixture, apply) {
  const { sender } = fixture;
  let reply, claims;
  try {
    const login = await post(fixture, '/auth/v1/token?grant_type=password', { email: sender.email, password: sender.password });
    requireMatch(login.status === 200);
    reply = JSON.parse(await login.text());
    claims = decodeJwtPayload(reply.access_token);
  } finally {
    await apply(query => recordLogin(query, fixture, claims?.session_id, reply));
  }
  const { access_token: jwt, user } = reply;
  requireMatch(typeof jwt === 'string' && claims?.role === 'authenticated' && claims.sub === sender.id
    && fixture.sessionId === claims.session_id
    && typeof claims.session_id === 'string' && uuid.test(claims.session_id) && user?.id === sender.id
    && user.email === sender.email && isDeepStrictEqual(user.app_metadata, sender.metadata));
  return jwt;
}

async function verifySender(fixture, jwt) {
  const { sender, shipment } = fixture;
  const rpc = async (name, body = {}) => {
    const result = await post(fixture, '/rest/v1/rpc/' + name, body, jwt);
    requireMatch(result.status === 200);
    return result.json();
  };
  const me = await rpc('ui_me_v1');
  requireMatch(me?.user?.id === sender.id && me.user.user_type === sender.key && me.org?.id === sender.organizationId
    && me.access_scope?.scope_type === sender.scope && me.access_scope.scope_id === sender.scopeId
    && me.support_session == null && Array.isArray(me.capabilities)
    && sender.required.every(cap => me.capabilities.includes(cap))
    && me.capabilities.every(cap => sender.required.includes(cap) || sender.optional.includes(cap)));
  const who = await rpc('label_designer_whoami');
  requireMatch(who?.ok === true && who.user_id === sender.id && who.organization_id === sender.organizationId
    && who.can_read === true && who.can_write === false);
  const sample = await rpc('label_designer_get_sample_payload', { p_shipment_id: shipment.id, p_shipment_box_id: null });
  const payload = sample?.payload;
  requireMatch(sample?.ok === true && payload?.shipment_id === shipment.id && payload.shipment_box_id === null
    && payload.organization_id === sender.organizationId && payload.client_id === shipment.client_id
    && payload.sender_id === sender.scopeId && payload.tracking_number === shipment.tracking_number);
}

async function verifyPdf({ draft, shipment }, { renderer_metadata: meta, validation, pdf_base64: encoded }) {
  requireMatch(validation?.ok === true && isDeepStrictEqual(validation.errors, [])
    && meta?.preview === true && meta.renderer === 'edge/label-renderer' && meta.template_key === labelType
    && meta.rendered_blocks === 2 && meta.assets_missing_count === 0
    && isDeepStrictEqual(meta.assets_missing_refs, []) && isDeepStrictEqual(meta.assets_unknown_refs, []));
  const bytes = Buffer.from(encoded, 'base64');
  requireMatch(/startxref\s+\d+\s+%%EOF\s*$/.test(bytes.subarray(-128).toString('ascii')));
  const doc = await PDFDocument.load(bytes, { throwOnInvalidObject: true, updateMetadata: false });
  const [page] = doc.getPages();
  const { page: layout } = draft.draft_value.templates[labelType];
  requireMatch(doc.getPageCount() === 1 && page.getWidth() === layout.width_inch * 72
    && page.getHeight() === layout.height_inch * 72);
  // Both plain ASCII fields use the renderer's built-in Helvetica text operator.
  const streams = page.node.Contents();
  requireMatch(streams instanceof PDFArray && streams.size() === 1);
  const commands = Buffer.from(decodePDFRawStream(streams.lookup(0, PDFRawStream)).decode()).toString('ascii');
  const fields = Array.from(commands.matchAll(/<([0-9a-f]+)> Tj/gi), m => Buffer.from(m[1], 'hex').toString('latin1'));
  requireMatch(isDeepStrictEqual(fields, [draft.id, shipment.tracking_number]));
}

export async function verifyDevSlotLabel(db, target, inputs) {
  let stage = 'configuration';
  try {
    requireMatch(Object.keys(inputs).sort().join(',') === 'attemptId,manifest,passwords,profile');
    const slot = proofSlot(db, target, inputs);
    const fixture = labelFixture(slot);
    const { draft, shipment } = fixture;
    stage = 'lock';
    return await withSlotLock(db, slot, async apply => {
      stage = 'ownership';
      const recovering = await apply(query => prepare(query, slot.expected, fixture));
      // A failed removal must never roll back a verified revocation.
      if (recovering) await apply(async query => {
        requireMatch(!await pendingSession(query, fixture));
        await inspect(query, slot.expected, true);
        await checkExistingPolicies(query, slot.expected.identities);
        await removeDraft(query, fixture);
      });
      let inserted = false;
      let pdfBytes;
      try {
        stage = 'authentication';
        const jwt = await signIn(fixture, apply);
        stage = 'sender';
        await verifySender(fixture, jwt);
        stage = 'draft';
        await apply(async query => {
          await inspect(query, slot.expected, true);
          await checkExistingPolicies(query, slot.expected.identities);
          requireMatch(!await ownedDraft(query, fixture));
          await query(`INSERT INTO public.label_design_drafts
            (id, organization_id, scope_type, scope_id, label_type, created_by, draft_name, draft_value)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, draftValues(draft));
          requireMatch(await ownedDraft(query, fixture));
          inserted = true;
        });
        stage = 'preview';
        const result = await renderPreview(() => post(fixture, '/functions/v1/label-renderer', {
          mode: 'designer_preview', user_jwt: jwt, label_type: labelType, draft_id: draft.id, shipment_id: shipment.id,
        }, jwt), undefined, body => verifyPdf(fixture, body));
        requireMatch(result.code === 0);
        pdfBytes = result.pdfBytes;
      } finally {
        const previous = stage;
        stage = 'cleanup';
        try {
          await apply(async query => revoke(query, fixture, await pendingSession(query, fixture)));
        } finally {
          if (inserted) await apply(query => removeDraft(query, fixture));
        }
        stage = previous;
      }
      // Commit cleanup independently so permission drift can never restore a temporary draft.
      stage = 'readback';
      await apply(async query => {
        requireMatch(!await ownedDraft(query, fixture) && !await pendingSession(query, fixture));
        await inspect(query, slot.expected, true);
        await checkExistingPolicies(query, slot.expected.identities);
      });
      stage = 'unlock';
      return { authenticated: true, pdfBytes, cleaned: true };
    });
  } catch {
    throw new Error(`Synthetic DEV label proof refused at ${stage}`);
  }
}
