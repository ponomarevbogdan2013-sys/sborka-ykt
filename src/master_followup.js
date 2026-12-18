import { createHash } from "node:crypto";
import { q } from "./db.js";

export const MASTER_FOLLOWUP = "master_order_followup";

export async function masterFollowupOrders(query = q, masterId = null, orderIds = null) {
  const { rows } = await query(
    `SELECT m.id AS master_id, m.name AS master_name, m.status = 'active' AND NOT m.messenger_off AS enabled,
            o.id, CASE WHEN o.status = 'assigned' THEN 'agreement'
                       WHEN o.commission_due_at IS NULL THEN 'legacy' ELSE 'commission' END AS kind,
            CASE WHEN o.status = 'done' THEN coalesce(o.commission_override_rub, o.commission_rub) END AS fee
       FROM orders o LEFT JOIN masters m ON m.id = o.assigned_master_id
      WHERE coalesce(o.name, '') !~* '(тест|test)'
        AND ($1::bigint IS NULL OR o.assigned_master_id = $1)
        AND ($2::bigint[] IS NULL OR o.id = ANY($2))
        AND ((o.status = 'assigned' AND o.scheduled_at IS NULL
              AND coalesce(o.contact_revealed_at, o.created_at) <= now() - interval '1 hour')
          OR (o.status = 'done' AND o.commission_paid_at IS NULL
              AND coalesce(o.commission_override_rub, o.commission_rub) > 0))
      ORDER BY m.id, o.id`,
    [masterId, orderIds],
  );
  return rows;
}

function messageText(name, orders) {
  const agreements = orders.filter(o => o.kind === "agreement");
  const charges = orders.filter(o => o.kind !== "agreement");
  const legacy = charges.filter(o => o.kind === "legacy");
  const numbers = list => list.map(o => `№${o.id}`).join(", ");
  const lines = [`Здравствуйте, ${name}! Это «Дом мастеров».`];
  if (agreements.length) {
    lines.push(`По заявкам ${numbers(agreements)} нужно обновить статус в разделе «Мои заказы».`,
      "Если работа уже выполнена, откройте заявку, нажмите «Работа уже выполнена», укажите фактические дату и время работ и итоговую сумму.",
      "Если выезд ещё впереди, нажмите «Договорились» и укажите дату, время и сумму. Если заказ сорвался, сообщите администратору номер заявки и причину.");
  }
  if (charges.length) {
    lines.push("", "По следующим выполненным заказам в сервисе пока нет отметки об оплате комиссии:");
    for (const o of charges) lines.push(`№${o.id} — ${o.fee.toLocaleString("ru-RU")} ₽`);
    if (legacy.length) lines.push(`По старым заказам ${numbers(legacy)} сначала проверьте прежние переводы.`);
    lines.push("Если ещё не переводили, пожалуйста, переведите указанную сумму по реквизитам администратора. Если уже переводили, повторно платить не нужно.",
      "Сообщите администратору номер заявки и дату перевода для сверки. Если реквизитов нет, запросите их у администратора.");
  }
  return lines.join("\n");
}

export async function masterFollowupPreview(query = q) {
  const [orders, recent] = await Promise.all([
    masterFollowupOrders(query),
    query(`SELECT DISTINCT recipient_id FROM notifications
            WHERE template = $1 AND recipient_type = 'master'
              AND (status = 'queued' OR (status = 'sent' AND sent_at > now() - interval '24 hours'))`, [MASTER_FOLLOWUP]),
  ]);
  const cooldown = new Set(recent.rows.map(row => row.recipient_id));
  const messages = new Map(), skipped = [];
  for (const row of orders) {
    const reason = !row.master_id ? "Мастер не указан" : !row.enabled ? "Рассылка мастеру недоступна" :
      cooldown.has(row.master_id) ? "Уже в очереди или отправлено за последние 24 часа" : null;
    if (reason) {
      skipped.push({ id: row.id, name: row.master_name, reason });
      continue;
    }
    if (!messages.has(row.master_id)) messages.set(row.master_id, { master_id: row.master_id, name: row.master_name, orders: [] });
    messages.get(row.master_id).orders.push({ id: row.id, kind: row.kind, fee: row.fee });
  }
  const drafts = [];
  for (const { master_id, name, orders } of messages.values()) {
    let batch = [], text = "";
    for (const order of orders) {
      const next = messageText(name, [...batch, order]);
      if (next.length > 2000 && batch.length) {
        drafts.push({ master_id, name, orders: batch, text });
        batch = [order];
        text = messageText(name, batch);
      } else {
        batch.push(order);
        text = next;
      }
    }
    drafts.push({ master_id, name, orders: batch, text });
  }
  const version = createHash("sha256").update(JSON.stringify(drafts)).digest("hex");
  return { drafts, skipped, version };
}

export async function masterFollowupStillValid(notification) {
  const expected = notification.payload?.orders;
  if (!Array.isArray(expected) || !expected.length) return false;
  const rows = await masterFollowupOrders(q, notification.recipient_id, expected.map(o => o.id));
  return rows.length === expected.length && rows.every((row, i) =>
    row.enabled && row.id === expected[i].id && row.kind === expected[i].kind && row.fee === expected[i].fee);
}
