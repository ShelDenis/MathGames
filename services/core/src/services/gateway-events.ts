type GatewayEvent = 'new_submission' | 'image_processed' | 'scoreboard_updated' | 'new_appeal' | 'appeal_resolved';

const gatewayEventsUrl = process.env.GATEWAY_EVENTS_URL ?? 'http://localhost:3001/internal/events';
const internalSecret = process.env.INTERNAL_EVENTS_SECRET ?? '';

/** Отправляет событие в единственный Socket.IO Gateway. Ошибка доставки не отменяет
 * уже сохранённую бизнес-операцию: клиенты дополнительно обновляют данные по HTTP. */
export async function publishGatewayEvent(event: GatewayEvent, payload: unknown): Promise<void> {
  if (!internalSecret) {
    console.error('INTERNAL_EVENTS_SECRET не задан: realtime-событие не отправлено');
    return;
  }

  try {
    const response = await fetch(gatewayEventsUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-events-secret': internalSecret,
      },
      body: JSON.stringify({ event, payload }),
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) {
      console.error(`Gateway отклонил событие ${event}: HTTP ${response.status}`);
    }
  } catch (error) {
    console.error(`Не удалось отправить событие ${event} в Gateway:`, error);
  }
}
