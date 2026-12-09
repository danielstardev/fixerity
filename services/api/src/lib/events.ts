import { randomUUID } from 'node:crypto';
import type { Topic } from '@fixerity/contracts';
import type { Ctx, Tx } from './db.js';

/**
 * Transactional outbox: the event row is written in the same transaction as the state change.
 * A separate publisher (services/worker) ships rows to Kafka; consumers dedupe by event_id.
 * Payloads carry ids and non-personal facts only — no PII.
 */
export async function emit(
  tx: Tx,
  ctx: Ctx,
  now: Date,
  event: { topic: Topic; type: string; key: string; payload: Record<string, unknown>; schemaVersion?: number },
): Promise<string> {
  const eventId = randomUUID();
  await tx.query(
    `INSERT INTO outbox (event_id, topic, partition_key, event_type, schema_version, correlation_id, payload, occurred_at, next_attempt_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
    [eventId, event.topic, event.key, event.type, event.schemaVersion ?? 1, ctx.correlationId ?? randomUUID(), JSON.stringify(event.payload), now],
  );
  return eventId;
}

export async function audit(
  tx: Tx,
  ctx: Ctx,
  now: Date,
  entry: { action: string; entityType: string; entityId: string | null; detail?: Record<string, unknown> },
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_log (occurred_at, actor_identity, actor_role, action, entity_type, entity_id, detail, request_id, correlation_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [now, ctx.identityId, ctx.role, entry.action, entry.entityType, entry.entityId, JSON.stringify(entry.detail ?? {}), ctx.requestId ?? null, ctx.correlationId ?? null],
  );
}

export async function notify(
  tx: Tx,
  now: Date,
  n: { identityId: string; kind: string; title: string; body: string; entityType?: string; entityId?: string; dedupeKey?: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO notifications (identity_id, kind, title, body, entity_type, entity_id, dedupe_key, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (dedupe_key) DO NOTHING`,
    [n.identityId, n.kind, n.title, n.body, n.entityType ?? null, n.entityId ?? null, n.dedupeKey ?? null, now],
  );
}

/** Notify the login identity that belongs to a customer or shop. */
export async function notifyParty(
  tx: Tx,
  now: Date,
  party: { customerId?: string; shopId?: string },
  n: { kind: string; title: string; body: string; entityType?: string; entityId?: string; dedupeKey?: string },
): Promise<void> {
  const r = await tx.query(
    party.customerId ? 'SELECT identity_id FROM identities WHERE customer_id = $1' : 'SELECT identity_id FROM identities WHERE shop_id = $1',
    [party.customerId ?? party.shopId],
  );
  for (const row of r.rows as { identity_id: string }[]) {
    await notify(tx, now, { ...n, identityId: row.identity_id, dedupeKey: n.dedupeKey ? `${n.dedupeKey}:${row.identity_id}` : undefined });
  }
}

/** Open an Operations queue item; a second open item of the same type for the same subject is a no-op. */
export async function openOpsItem(
  tx: Tx,
  now: Date,
  item: { type: string; subjectType: string; subjectId: string; priority?: number; payload?: Record<string, unknown>; slaMinutes?: number },
): Promise<void> {
  await tx.query(
    `INSERT INTO ops_queue_items (type, priority, subject_type, subject_id, payload, sla_due_at, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (type, subject_id) WHERE status = 'OPEN' DO NOTHING`,
    [
      item.type,
      item.priority ?? 3,
      item.subjectType,
      item.subjectId,
      JSON.stringify(item.payload ?? {}),
      item.slaMinutes ? new Date(now.getTime() + item.slaMinutes * 60_000) : null,
      now,
    ],
  );
}
