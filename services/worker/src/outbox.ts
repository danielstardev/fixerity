import type { Producer } from 'kafkajs';
import type { ApiClient } from '@fixerity/agent-runtime';

export interface ClaimedEvent {
  topic: string;
  envelope: { event_id: string; event_type: string; schema_version: number; correlation_id: string; occurred_at: string; partition_key: string; payload: Record<string, unknown> };
}

/**
 * Publishes one batch of outbox rows in creation order. Delivery is at-least-once: a row is only
 * marked published after Kafka acknowledged it, and consumers deduplicate by event id. Events
 * for one entity share a partition key (job id / JSR id), so their order is preserved.
 */
export async function publishOutboxOnce(api: ApiClient, producer: Pick<Producer, 'send'>, topicPrefix: string, limit = 100): Promise<number> {
  const { events } = await api.post<{ events: ClaimedEvent[] }>('/internal/outbox/claim', { limit });
  if (events.length === 0) return 0;
  const published: string[] = [];
  const failed: { event_id: string; error: string }[] = [];
  const blockedKeys = new Set<string>(); // keep per-key order: once a key fails, hold back its later events
  for (const e of events) {
    const key = `${e.topic}:${e.envelope.partition_key}`;
    if (blockedKeys.has(key)) continue;
    try {
      await producer.send({
        topic: `${topicPrefix}${e.topic}`,
        acks: -1,
        messages: [
          {
            key: e.envelope.partition_key,
            value: JSON.stringify(e.envelope),
            headers: { event_id: e.envelope.event_id, event_type: e.envelope.event_type, schema_version: String(e.envelope.schema_version), correlation_id: e.envelope.correlation_id },
          },
        ],
      });
      published.push(e.envelope.event_id);
    } catch (err) {
      blockedKeys.add(key);
      failed.push({ event_id: e.envelope.event_id, error: String((err as Error).message).slice(0, 480) });
    }
  }
  await api.post('/internal/outbox/ack', { published, failed });
  return published.length;
}
