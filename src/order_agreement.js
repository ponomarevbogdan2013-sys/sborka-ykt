import { q } from "./db.js";

export const AGREEMENT_REMINDER = "order_agreement_reminder";

export function agreementReminderText(orderId) {
  return `Заявка №${orderId}: укажите дату, время выезда и итоговую стоимость в разделе «Мои заказы».`;
}

export async function queueAgreementReminders(includeMessenger) {
  // Отметка и обе записи очереди создаются одним запросом, в том числе при повторном запуске воркера.
  await q(
    `WITH overdue AS (
       UPDATE orders o SET agreement_reminder_at = now()
         FROM masters m
        WHERE o.assigned_master_id = m.id AND m.status = 'active'
          AND o.status = 'assigned' AND o.scheduled_at IS NULL
          AND o.agreement_reminder_at IS NULL AND o.contact_revealed_at <= now() - interval '1 hour'
        RETURNING o.id, o.assigned_master_id, o.agreement_reminder_at, m.messenger_off
     )
     INSERT INTO notifications (channel, recipient_type, recipient_id, template, payload)
     SELECT channel, 'master', assigned_master_id, $1,
            jsonb_build_object('order_id', id, 'reminded_at', agreement_reminder_at)
       FROM overdue CROSS JOIN (VALUES ('push'), ('messenger')) AS channels(channel)
      WHERE channel = 'push' OR ($2 AND NOT messenger_off)`,
    [AGREEMENT_REMINDER, includeMessenger],
  );
}

export async function agreementStillPending(notification) {
  const { order_id: orderId, reminded_at: remindedAt } = notification.payload || {};
  const { rowCount } = await q(
    `SELECT 1 FROM orders
      WHERE id = $1 AND assigned_master_id = $2 AND status = 'assigned'
        AND scheduled_at IS NULL AND agreement_reminder_at = $3::timestamptz`,
    [orderId, notification.recipient_id, remindedAt],
  );
  return rowCount > 0;
}
