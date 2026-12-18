// Админка владельца: страница /admin (Basic Auth) + журнал событий, заказы с откликами, лог уведомлений.
// Управление мастерами и статусами заказов — уже существующие /api/admin/masters/:id/(verify|status) и
// /api/admin/orders/:id/status; здесь только чтение.
import QRCode from "qrcode";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pool, q } from "./db.js";
import { toInt } from "./util.js";
import { messengerMode } from "./messenger.js";
import { MASTER_FOLLOWUP, masterFollowupPreview } from "./master_followup.js";

const PAGE = join(dirname(fileURLToPath(import.meta.url)), "admin_page.html");

const ORDER_COMMISSION = "COALESCE(o.commission_override_rub, o.commission_rub)";
const COMMISSION_WAITING = `o.status = 'done' AND o.commission_due_at IS NOT NULL
  AND ${ORDER_COMMISSION} > 0 AND o.commission_paid_at IS NULL`;
const BOARD_STAGE = `CASE
  WHEN o.status = 'open' THEN 'new'
  WHEN o.status IN ('assigned','agreed','en_route','working') THEN 'work'
  WHEN ${COMMISSION_WAITING} THEN 'commission'
  ELSE 'archive' END`;
const CAN_RESTORE_WORK = `EXISTS (
  SELECT 1 FROM masters m WHERE m.id = o.assigned_master_id AND m.status = 'active'
)`;
const CAN_RESTORE_COMMISSION = `o.assigned_master_id IS NOT NULL
  AND COALESCE(o.agreed_price_rub, 0) > 0 AND ${ORDER_COMMISSION} > 0`;

// Публичный адрес сайта: из PUBLIC_BASE_URL или по заголовкам запроса (как в routes_partner.js).
const PUBLIC_BASE = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
const baseUrl = (req) => PUBLIC_BASE || `${req.protocol}://${req.headers.host}`;

export default function registerAdminRoutes(app) {
  app.get("/api/admin/master-followup", { onRequest: app.basicAuth }, async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    return { ...await masterFollowupPreview(), mode: messengerMode() };
  });

  app.post("/api/admin/master-followup", { onRequest: app.basicAuth }, async (req, reply) => {
    const version = req.body?.version;
    if (typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version))
      return reply.code(400).send({ error: "Сначала проверьте тексты рассылки" });
    if (messengerMode() !== "live")
      return reply.code(409).send({ error: "Рассылка доступна в рабочем режиме WhatsApp и MAX" });
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(188069, 1)");
      const current = await masterFollowupPreview(db.query.bind(db));
      if (current.version !== version) {
        await db.query("ROLLBACK");
        return reply.code(409).send({ error: "Заявки изменились. Обновите предпросмотр и проверьте тексты ещё раз" });
      }
      const rows = current.drafts.map(({ master_id, orders, text }) => ({ master_id, payload: { orders, text } }));
      const queued = await db.query(
        `INSERT INTO notifications (channel, recipient_type, recipient_id, template, payload)
         SELECT 'messenger', 'master', master_id, $1, payload
           FROM jsonb_to_recordset($2::jsonb) AS draft(master_id bigint, payload jsonb)`,
        [MASTER_FOLLOWUP, JSON.stringify(rows)],
      );
      await db.query("COMMIT");
      return { queued: queued.rowCount };
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  });

  // Страница лежит в src/, а не в public/ — иначе статика отдала бы её без пароля.
  app.get("/admin", { onRequest: app.basicAuth }, async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    return reply.type("text/html; charset=utf-8").send(await readFile(PAGE, "utf8"));
  });

  // Приглашения мастеров: общая ссылка регистрации /m?join=<MASTER_JOIN_CODE> + адрес сайта,
  // от которого фронт строит полные ссылки для персональных приглашений (/m?invite=<токен>).
  app.get("/api/admin/master-join", { onRequest: app.basicAuth }, async (req) => {
    const base = baseUrl(req);
    const code = process.env.MASTER_JOIN_CODE || "";
    return { ok: true, base, join_url: code ? `${base}/m?join=${encodeURIComponent(code)}` : null };
  });

  // QR-код (PNG) для ссылки-приглашения, чтобы сохранить и передать мастеру. Только под админским
  // паролем и только для ссылок НАШЕГО сайта — это не общий генератор QR.
  app.get("/api/admin/qr.png", { onRequest: app.basicAuth }, async (req, reply) => {
    const u = String(req.query?.u || "");
    let ok = false;
    try {
      ok = u.length > 0 && u.length <= 400 && new URL(u).origin === new URL(baseUrl(req)).origin;
    } catch { ok = false; }
    if (!ok) return reply.code(400).send({ ok: false, error: "ссылка не с нашего сайта" });
    const png = await QRCode.toBuffer(u, {
      type: "png", width: 640, margin: 2, errorCorrectionLevel: "M",
      color: { dark: "#1b3a5b", light: "#ffffff" },
    });
    return reply.type("image/png").header("Cache-Control", "private, max-age=3600").send(png);
  });

  app.get("/api/admin/master-stats", { onRequest: app.basicAuth }, async (req) => {
    const period = ["today", "all"].includes(req.query?.period) ? req.query.period : "30";
    const cutoff = new Date(process.env.STATS_FROM || 0);
    const result = await q(
      `WITH bounds AS (
         SELECT (now() AT TIME ZONE 'Asia/Yakutsk')::date AS today
       ), cohort AS (
         SELECT o.id, o.status, o.assigned_master_id, o.chosen_offer_id,
                right(p.digits, 10) AS phone_key
           FROM orders o CROSS JOIN bounds
           CROSS JOIN LATERAL (SELECT regexp_replace(o.phone, '[^0-9]', '', 'g') AS digits) p
          WHERE o.status NOT IN ('spam','duplicate') AND coalesce(o.name,'') !~* '(тест|test)'
            AND p.digits ~ '^([78])?[0-9]{10}$' AND o.created_at >= $2::timestamptz
            AND ($1 = 'all' OR o.created_at >=
                 (CASE WHEN $1 = 'today' THEN today ELSE today - 30 END)::timestamp AT TIME ZONE 'Asia/Yakutsk')
            AND ($1 <> '30' OR o.created_at < today::timestamp AT TIME ZONE 'Asia/Yakutsk')
       ), notices AS (
         SELECT o.id, n.recipient_id AS master_id,
                bool_or(n.template = 'order_assigned') AS chosen,
                bool_or(n.template = 'order_agreed') AS agreed
           FROM cohort o JOIN notifications n ON n.payload->>'order_id' = o.id::text
          WHERE n.recipient_type = 'master' AND n.template IN ('order_assigned','order_agreed')
          GROUP BY o.id, n.recipient_id
       ), actions AS (
         SELECT o.id, e.actor_id AS master_id,
                bool_or(e.to_status IN ('agreed','en_route','working','done')) AS progressed,
                bool_or(e.to_status = 'done') AS finished
           FROM cohort o JOIN deal_events e ON e.order_id = o.id
          WHERE e.actor_type = 'master' AND e.to_status IS NOT NULL
          GROUP BY o.id, e.actor_id
       ), flags AS (
         SELECT f.master_id, o.phone_key,
                (o.chosen_offer_id = f.id OR f.status IN ('accepted','declined') OR n.chosen) AS chosen,
                (a.progressed OR n.agreed OR
                 (o.assigned_master_id = f.master_id AND o.status IN ('agreed','en_route','working'))) AS agreed,
                (a.finished OR (o.assigned_master_id = f.master_id AND o.status = 'done')) AS finished
           FROM cohort o JOIN offers f ON f.order_id = o.id
           LEFT JOIN notices n ON n.id = o.id AND n.master_id = f.master_id
           LEFT JOIN actions a ON a.id = o.id AND a.master_id = f.master_id
       ), totals AS (
         SELECT master_id, count(DISTINCT phone_key)::int AS offered,
                count(DISTINCT phone_key) FILTER (WHERE chosen OR agreed)::int AS taken,
                count(DISTINCT phone_key) FILTER (WHERE agreed)::int AS agreed,
                count(DISTINCT phone_key) FILTER (WHERE agreed AND finished)::int AS done
           FROM flags GROUP BY master_id
       )
       SELECT m.id, m.name, coalesce(t.offered,0) AS offered, coalesce(t.taken,0) AS taken,
              coalesce(t.agreed,0) AS agreed, coalesce(t.done,0) AS done,
              (SELECT count(DISTINCT phone_key)::int FROM cohort) AS clients
         FROM masters m LEFT JOIN totals t ON t.master_id = m.id`,
      [period, isNaN(cutoff) ? new Date(0) : cutoff],
    );
    return { masters: result.rows };
  });

  // Единый журнал: события заказов (заявка, отклик, выбор, статусы, отмена, отзыв, ручные правки) + новые мастера.
  app.get("/api/admin/journal", { onRequest: app.basicAuth }, async (req) => {
    const limit = Math.min(500, Math.max(1, toInt(req.query?.limit, 500) || 200));
    const orderId = toInt(req.query?.order_id, 1e12) || null;
    const masterId = toInt(req.query?.master_id, 1e12) || null;
    const r = await q(
      `SELECT * FROM (
         SELECT e.id, e.at, 'deal'::text AS kind, e.order_id, e.actor_type, e.actor_id,
                e.from_status, e.to_status, e.note,
                o.name AS client_name, o.phone AS client_phone, o.address,
                o.agreed_price_rub, o.assigned_master_id,
                am.name AS actor_master_name, mm.name AS assigned_master_name,
                mm.phone AS assigned_master_phone
           FROM deal_events e
           JOIN orders o ON o.id = e.order_id
           LEFT JOIN masters am ON e.actor_type = 'master' AND am.id = e.actor_id
           LEFT JOIN masters mm ON mm.id = o.assigned_master_id
         UNION ALL
         SELECT m.id, m.created_at, 'master_new'::text, NULL::bigint, 'master'::text, m.id,
                NULL::text, m.status, NULL::text,
                NULL::text, NULL::text, NULL::text, NULL::int, NULL::bigint,
                m.name, NULL::text, m.phone
           FROM masters m
       ) x
       WHERE ($2::bigint IS NULL OR x.order_id = $2)
         AND ($3::bigint IS NULL OR (x.kind = 'deal' AND (x.actor_id = $3 AND x.actor_type = 'master' OR x.assigned_master_id = $3))
                                 OR (x.kind = 'master_new' AND x.actor_id = $3))
       ORDER BY x.at DESC, x.id DESC
       LIMIT $1`,
      [limit, orderId, masterId],
    );
    return { events: r.rows };
  });

  // Заказы с полным списком откликов — видно, кто на что откликнулся, по какой цене, кого выбрали.
  app.get("/api/admin/orders-full", { onRequest: app.basicAuth }, async (req) => {
    const searchId = /^\d{1,17}$/.test(req.query?.id) ? req.query.id : null;
    const r = await q(
      `SELECT o.id, o.created_at, o.name, o.phone, o.address, o.district, o.status, o.budget_rub, o.category,
              o.calc_low, o.calc_high, o.agreed_price_rub, ${ORDER_COMMISSION} AS commission_rub,
              o.commission_override_rub, o.partner_commission_rub, o.ref, o.photos,
              o.preferred_date, o.preferred_time, o.scheduled_at, o.comment, o.addons, o.expires_at, o.cancel_reason, o.contact_revealed_at,
              o.commission_due_at, o.commission_paid_at, (${BOARD_STAGE}) AS board_stage,
              (${CAN_RESTORE_WORK}) AS can_restore_work, (${CAN_RESTORE_COMMISSION}) AS can_restore_commission,
              o.assigned_master_id, am.name AS master_name, am.phone AS master_phone, o.items,
              ev.at AS last_at, ev.note AS last_note, ev.to_status AS last_status,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'id', f.id, 'master_id', f.master_id, 'master_name', m.name, 'master_phone', m.phone,
                         'verified', m.verified, 'price', f.price_rub, 'status', f.status,
                         'at', f.created_at, 'note', f.note) ORDER BY f.created_at)
                  FROM offers f JOIN masters m ON m.id = f.master_id WHERE f.order_id = o.id
              ), '[]'::json) AS offers
         FROM orders o LEFT JOIN masters am ON am.id = o.assigned_master_id
         LEFT JOIN LATERAL (SELECT e.at, e.note, e.to_status FROM deal_events e
                             WHERE e.order_id = o.id ORDER BY e.at DESC, e.id DESC LIMIT 1) ev ON true
        WHERE $1::bigint IS NULL OR o.id=$1
        ORDER BY ((${BOARD_STAGE}) = 'archive'), o.created_at DESC LIMIT 500`,
      [searchId],
    );
    return { orders: r.rows };
  });

  app.post("/api/admin/orders/:id/commission-amount", { onRequest: app.basicAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    const amount = req.body?.amount_rub;
    if (!Number.isSafeInteger(id) || id <= 0 ||
        (amount !== null && (!Number.isSafeInteger(amount) || amount < 0 || amount > 9_999_999)))
      return reply.code(400).send({ ok: false, error: "Укажите комиссию целым числом от 0 до 9 999 999 ₽" });

    const r = await q(
      `WITH candidate AS (
         SELECT o.id, o.commission_paid_at, o.commission_override_rub,
                ${ORDER_COMMISSION} AS previous_amount
           FROM orders o WHERE o.id = $1 FOR UPDATE
       ), changed AS (
         UPDATE orders o SET commission_override_rub = $2::int
           FROM candidate c WHERE o.id = c.id AND c.commission_paid_at IS NULL
             AND c.commission_override_rub IS DISTINCT FROM $2::int
         RETURNING o.id, ${ORDER_COMMISSION} AS amount, c.previous_amount
       ), event AS (
         INSERT INTO deal_events (order_id, actor_type, note)
         SELECT id, 'admin',
           CASE WHEN $2::int IS NULL THEN 'Комиссия по тарифу: ' ELSE 'Комиссия вручную: ' END ||
           COALESCE(previous_amount::text || ' ₽', '—') || ' → ' || COALESCE(amount::text || ' ₽', '—')
           FROM changed
       )
       SELECT commission_paid_at FROM candidate`,
      [id, amount],
    );
    if (!r.rowCount)
      return reply.code(404).send({ ok: false, error: "Заявка не найдена" });
    if (r.rows[0].commission_paid_at)
      return reply.code(409).send({ ok: false, error: "Комиссия уже получена. Сначала верните заявку на этап «К оплате комиссии»." });
    return { ok: true };
  });

  app.post("/api/admin/orders/:id/commission", { onRequest: app.basicAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    const paid = req.body?.paid;
    const expected = req.body?.expected_rub ?? null;
    if (!Number.isSafeInteger(id) || id <= 0 || typeof paid !== "boolean" ||
        (expected !== null && (!Number.isSafeInteger(expected) || expected <= 0 || expected > 2_147_483_647)))
      return reply.code(400).send({ ok: false, error: "Укажите заявку и состояние оплаты" });

    const r = await q(
      `WITH changed AS (
         UPDATE orders o SET commission_paid_at = CASE WHEN $2 THEN now() END,
                           commission_due_at = COALESCE(commission_due_at, completed_at, now())
          WHERE id = $1 AND status = 'done' AND ${ORDER_COMMISSION} > 0 AND ($2 OR commission_due_at IS NOT NULL)
            AND ($3::int IS NULL OR ${ORDER_COMMISSION} = $3)
            AND (commission_paid_at IS NOT NULL) <> $2
          RETURNING id, commission_paid_at
       ), event AS (
         INSERT INTO deal_events (order_id, actor_type, note)
         SELECT id, 'admin', CASE WHEN $2 THEN 'Комиссия получена' ELSE 'Отметка об оплате снята' END FROM changed
       )
       SELECT * FROM changed`,
      [id, paid, expected],
    );
    if (r.rowCount) return { ok: true, commission_paid_at: r.rows[0].commission_paid_at };
    const existing = (await q(
      `SELECT commission_paid_at, ${ORDER_COMMISSION} AS amount FROM orders o
        WHERE id = $1 AND status = 'done' AND ${ORDER_COMMISSION} > 0 AND ($2 OR commission_due_at IS NOT NULL)`,
      [id, paid],
    )).rows[0];
    if (existing && expected !== null && existing.amount !== expected)
      return reply.code(409).send({ ok: false, error: "Сумма комиссии изменилась. Обновите заявки и проверьте сумму." });
    if (existing && Boolean(existing.commission_paid_at) === paid)
      return { ok: true, commission_paid_at: existing.commission_paid_at };
    return reply.code(409).send({ ok: false, error: "Для этой заявки отметка об оплате недоступна" });
  });

  app.post("/api/admin/orders/:id/restore", { onRequest: app.basicAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    const stage = req.body?.stage;
    const labels = { new: "Новые", work: "В работе", commission: "К оплате комиссии" };
    if (!Number.isSafeInteger(id) || id <= 0 || typeof stage !== "string" || !Object.hasOwn(labels, stage))
      return reply.code(400).send({ ok: false, error: "Выберите заявку и этап возврата" });

    const r = await q(
      `WITH candidate AS (
         SELECT o.id, o.status AS from_status, o.commission_paid_at AS was_paid,
                CASE
                  WHEN $2 = 'new' THEN 'open'
                  WHEN $2 = 'commission' THEN 'done'
                  WHEN o.agreed_price_rub > 0 AND (o.scheduled_at IS NOT NULL OR o.status = 'done'
                        OR o.commission_paid_at IS NOT NULL) THEN 'agreed'
                  ELSE 'assigned'
                END AS next_status
           FROM orders o
          WHERE o.id = $1 AND (${BOARD_STAGE}) = 'archive'
            AND ($2 = 'new' OR ($2 = 'work' AND ${CAN_RESTORE_WORK})
                           OR ($2 = 'commission' AND ${CAN_RESTORE_COMMISSION}))
          FOR UPDATE OF o
       ), changed AS (
         UPDATE orders o SET status = c.next_status,
           assigned_master_id = CASE WHEN $2 <> 'new' THEN o.assigned_master_id END,
           chosen_offer_id = CASE WHEN $2 <> 'new' THEN o.chosen_offer_id END,
           agreed_price_rub = CASE WHEN $2 <> 'new' THEN o.agreed_price_rub END,
           commission_rub = CASE WHEN $2 <> 'new' THEN o.commission_rub END,
           partner_commission_rub = CASE WHEN $2 <> 'new' THEN o.partner_commission_rub END,
           platform_pct_at_choice = CASE WHEN $2 <> 'new' THEN o.platform_pct_at_choice END,
           partner_pct_at_choice = CASE WHEN $2 <> 'new' THEN o.partner_pct_at_choice END,
           scheduled_at = CASE WHEN $2 <> 'new' THEN o.scheduled_at END,
           contact_revealed_at = CASE WHEN c.next_status = 'assigned' THEN now()
                                     WHEN $2 <> 'new' THEN o.contact_revealed_at END,
           agreement_reminder_at = NULL,
           expires_at = CASE WHEN $2 <> 'new' THEN o.expires_at END,
           cancelled_at = NULL, cancel_reason = NULL,
           completed_at = CASE WHEN $2 = 'commission' THEN COALESCE(o.completed_at, now()) END,
           commission_due_at = CASE WHEN $2 = 'commission' THEN COALESCE(o.commission_due_at, o.completed_at, now())
                                    WHEN $2 = 'work' THEN o.commission_due_at END,
           commission_paid_at = CASE WHEN $2 = 'work' THEN o.commission_paid_at END
          FROM candidate c WHERE o.id = c.id
          RETURNING o.id, o.status, c.from_status, c.was_paid
       ), offers_reopened AS (
         UPDATE offers f SET status = 'active'
           FROM changed c, masters m
          WHERE c.status = 'open' AND f.order_id = c.id AND m.id = f.master_id AND m.status = 'active'
            AND f.status IN ('accepted','rejected','expired')
       ), event AS (
         INSERT INTO deal_events (order_id, actor_type, from_status, to_status, note)
         SELECT id, 'admin', from_status, status,
                $3::text || CASE WHEN was_paid IS NOT NULL AND $2 <> 'work' THEN '. Отметка об оплате снята' ELSE '' END
           FROM changed
       )
       SELECT id, status FROM changed`,
      [id, stage, `Заявка возвращена из архива на этап «${labels[stage]}»`],
    );
    if (!r.rowCount)
      return reply.code(409).send({ ok: false, error: "Заявка уже на доске или для выбранного этапа не хватает данных. Обновите список." });
    return { ok: true, status: r.rows[0].status };
  });

  // Дашборд владельца. Период: ?days=7|30|90|0 (0 = за всё время).
  // Показатели считаются по заявкам, СОЗДАННЫМ в периоде (когорта) — тогда воронка и деньги
  // сходятся между собой. Спам не считаем. Сутки — по Якутску.
  // Прибыль платформы = комиссия (commission_rub) − доля партнёра (partner_commission_rub)
  // по ВЫПОЛНЕННЫМ заказам; расходы (реклама, налоги, сервер) не учитываются.
  // Тестовые заявки (в имени «тест»/«test») в статистику не идут; STATS_FROM в .env — «обнуление»:
  // заявки, созданные раньше, не считаются (данные в БД остаются).
  app.get("/api/admin/dashboard", { onRequest: app.basicAuth }, async (req) => {
    const TZ = "Asia/Yakutsk";
    const sf = new Date(process.env.STATS_FROM || 0);
    const statsFrom = isNaN(sf) ? new Date(0) : sf;
    const NOTEST = `COALESCE(o.name, '') !~* '(тест|test)'`;
    const REAL = `o.status NOT IN ('spam','duplicate') AND ${NOTEST} AND o.created_at >= '${statsFrom.toISOString()}'::timestamptz`;
    // Выбор сохраняется в истории и после возврата в поиск. Несколько выборов дают одну заявку.
    const CLIENT_CHOICE = `EXISTS (
      SELECT 1 FROM deal_events e WHERE e.order_id = o.id
        AND e.actor_type = 'client' AND e.to_status = 'assigned'
    )`;
    const raw = Number(req.query?.days);
    const days = [1, 7, 30, 90].includes(raw) ? raw : raw === 0 ? 0 : 30;

    const per = days
      ? (await q(
          `SELECT s AS start, ((now() AT TIME ZONE $2)::date - (s AT TIME ZONE $2)::date + 1)::int AS days
             FROM (SELECT (date_trunc('day', now() AT TIME ZONE $2) - ($1::int - 1) * interval '1 day') AT TIME ZONE $2 AS s) x`,
          [days, TZ],
        )).rows[0]
      : (await q(
          `SELECT s AS start, ((now() AT TIME ZONE $1)::date - (s AT TIME ZONE $1)::date + 1)::int AS days
             FROM (SELECT COALESCE((SELECT date_trunc('day', min(created_at) AT TIME ZONE $1) AT TIME ZONE $1
                                      FROM orders o WHERE ${REAL}),
                                   date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1) AS s) x`,
          [TZ],
        )).rows[0];

    if (new Date(per.start) < statsFrom) {
      per.start = statsFrom;
      per.days = Math.max(1, Math.ceil((Date.now() - statsFrom.getTime()) / 86_400_000));
    }

    const a = (await q(
      `WITH o AS (
         SELECT o.status, o.agreed_price_rub AS agreed,
                COALESCE(${ORDER_COMMISSION}, 0) AS com, COALESCE(o.partner_commission_rub, 0) AS partner,
                ${CLIENT_CHOICE} AS chosen,
                (o.chosen_offer_id IS NOT NULL OR o.status IN ('assigned','agreed','en_route','working','done')) AS is_deal,
                (SELECT count(*)::int FROM offers f WHERE f.order_id = o.id) AS n_offers,
                (SELECT min(f.created_at) FROM offers f WHERE f.order_id = o.id) - o.created_at AS to_first
           FROM orders o WHERE ${REAL} AND o.created_at >= $1
       )
       SELECT count(*)::int AS created,
              count(*) FILTER (WHERE n_offers > 0 OR chosen)::int AS with_offer,
              count(*) FILTER (WHERE chosen)::int AS selected,
              count(*) FILTER (WHERE chosen AND status = 'done')::int AS done_after_choice,
              count(*) FILTER (WHERE is_deal)::int AS deal,
              count(*) FILTER (WHERE status = 'done')::int AS done,
              count(*) FILTER (WHERE status = 'open')::int AS f_open,
              count(*) FILTER (WHERE status = 'expired')::int AS f_expired,
              count(*) FILTER (WHERE status = 'cancelled' AND NOT chosen)::int AS f_cancel_before,
              count(*) FILTER (WHERE status = 'cancelled' AND chosen)::int AS f_cancel_after,
              count(*) FILTER (WHERE status IN ('assigned','agreed','en_route','working'))::int AS f_work,
              COALESCE(sum(agreed) FILTER (WHERE status = 'done'), 0)::int AS gmv_done,
              COALESCE(sum(com - partner) FILTER (WHERE status = 'done'), 0)::float8 AS profit_done,
              COALESCE(sum(agreed) FILTER (WHERE status IN ('assigned','agreed','en_route','working')), 0)::int AS gmv_work,
              COALESCE(sum(com - partner) FILTER (WHERE status IN ('assigned','agreed','en_route','working')), 0)::float8 AS profit_work,
              count(*) FILTER (WHERE agreed IS NOT NULL AND status IN ('assigned','agreed','en_route','working','done'))::int AS deals_n,
              avg(agreed) FILTER (WHERE agreed IS NOT NULL AND status IN ('assigned','agreed','en_route','working','done')) AS avg_check,
              count(*) FILTER (WHERE n_offers = 0 AND NOT chosen)::int AS no_offer,
              avg(n_offers) AS offers_per_order,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM to_first) / 60)
                FILTER (WHERE to_first IS NOT NULL) AS median_first_min
         FROM o`,
      [per.start],
    )).rows[0];

    // Разбивка по категориям за тот же период: заявки, оборот и прибыль (выполненные и в работе).
    const byCat = (await q(
      `SELECT sc.code, sc.title, sc.commission_pct, sc.sort,
              count(o.category)::int AS orders,
              count(*) FILTER (WHERE o.status = 'done')::int AS done,
              COALESCE(sum(o.agreed_price_rub) FILTER (WHERE o.status = 'done'), 0)::int AS gmv_done,
              COALESCE(sum(COALESCE(${ORDER_COMMISSION},0) - COALESCE(o.partner_commission_rub,0)) FILTER (WHERE o.status = 'done'), 0)::float8 AS profit_done,
              COALESCE(sum(o.agreed_price_rub) FILTER (WHERE o.status IN ('assigned','agreed','en_route','working')), 0)::int AS gmv_work,
              COALESCE(sum(COALESCE(${ORDER_COMMISSION},0) - COALESCE(o.partner_commission_rub,0)) FILTER (WHERE o.status IN ('assigned','agreed','en_route','working')), 0)::float8 AS profit_work
         FROM service_categories sc
         LEFT JOIN orders o ON o.category = sc.code AND ${REAL} AND o.created_at >= $1
        GROUP BY sc.code ORDER BY sc.sort, sc.code`,
      [per.start],
    )).rows.map((r) => ({ ...r, commission_pct: Number(r.commission_pct) }));

    const extra = (await q(
      `SELECT (SELECT count(*)::int FROM orders o WHERE ${REAL}) AS orders_all,
              (SELECT count(*)::int FROM masters WHERE status = 'active') AS masters_active,
              (SELECT count(DISTINCT f.master_id)::int FROM offers f JOIN orders o ON o.id = f.order_id
                WHERE f.created_at >= $1 AND ${REAL}) AS masters_offered`,
      [per.start],
    )).rows[0];

    // Дата конверсии — день скана. Один скан учитывается один раз, даже если с него создано несколько заявок.
    const qrRows = (await q(
      `SELECT to_char(c.at AT TIME ZONE $2, 'YYYY-MM-DD') AS day,
              count(*)::int AS scans,
              count(c.qr_visit_token)::int AS tracked,
              count(*) FILTER (WHERE c.qr_visit_token IS NOT NULL AND EXISTS (
                SELECT 1 FROM orders o WHERE o.partner_qr_click_id = c.id AND ${REAL}
              ))::int AS converted
         FROM partner_clicks c
        WHERE c.via_qr AND c.at >= $1
        GROUP BY 1 ORDER BY 1`,
      [days ? per.start : statsFrom, TZ],
    )).rows;
    const qrByDay = new Map(qrRows.map(({ day, ...counts }) => [day, counts]));
    const partnerQr = { scans: 0, tracked: 0, converted: 0 };
    for (const row of qrRows) {
      partnerQr.scans += row.scans;
      partnerQr.tracked += row.tracked;
      partnerQr.converted += row.converted;
    }

    // Графики показывают не больше 90 последних суток, включая дни со сканами без заявок.
    const perDay = (await q(
      `WITH calendar AS (SELECT (now() AT TIME ZONE $2)::date AS today)
       SELECT to_char(d, 'YYYY-MM-DD') AS day, COALESCE(c.n, 0)::int AS n, COALESCE(c.selected, 0)::int AS selected
         FROM calendar
         CROSS JOIN LATERAL generate_series(
           greatest(least(today - ($1::int - 1), coalesce($3::date, today)), today - 89),
           today, interval '1 day'
         ) d
         LEFT JOIN (SELECT (created_at AT TIME ZONE $2)::date AS day, count(*) AS n,
                             count(*) FILTER (WHERE ${CLIENT_CHOICE}) AS selected
                      FROM orders o WHERE ${REAL} GROUP BY 1) c ON c.day = d::date
        ORDER BY d`,
      [Math.min(per.days, 90), TZ, qrRows[0]?.day ?? null],
    )).rows.map((row) => ({ ...row, qr: qrByDay.get(row.day) ?? { scans: 0, tracked: 0, converted: 0 } }));

    // Поступления относятся к дате отметки об оплате, независимо от даты создания заявки.
    const payments = (await q(
      `WITH sums AS (
         SELECT o.commission_paid_at AS paid, (${COMMISSION_WAITING}) AS due,
                o.status IN ('assigned','agreed','en_route','working') AS working,
                COALESCE(${ORDER_COMMISSION},0) AS gross, COALESCE(o.partner_commission_rub,0) AS partner
           FROM orders o WHERE ${REAL}
       )
       SELECT coalesce(sum(gross) FILTER (WHERE paid >= $1),0)::float8 AS received,
              coalesce(sum(partner) FILTER (WHERE paid >= $1),0)::float8 AS partner_share,
              coalesce(sum(gross - partner) FILTER (WHERE paid >=
                (date_trunc('month',now() AT TIME ZONE $2) AT TIME ZONE $2)),0)::float8 AS month_net,
              coalesce(sum(gross) FILTER (WHERE due),0)::float8 AS outstanding,
              coalesce(sum(gross - partner) FILTER (WHERE working),0)::float8 AS forecast
         FROM sums`, [per.start, TZ],
    )).rows[0];
    const round1 = (x) => Math.round(x * 10) / 10;
    return {
      payments,
      period: { days, span_days: per.days, from: per.start },
      kpi: {
        orders: a.created, orders_all: extra.orders_all,
        per_day: round1(a.created / per.days),
        avg_check: a.avg_check == null ? null : Math.round(Number(a.avg_check)), deals_n: a.deals_n,
        gmv_done: a.gmv_done, gmv_work: a.gmv_work,
        profit_done: a.profit_done, profit_work: a.profit_work,
        profit_pct: a.gmv_done > 0 ? round1((a.profit_done / a.gmv_done) * 100) : null,
        no_offer_pct: a.created ? Math.round((a.no_offer / a.created) * 100) : null, no_offer: a.no_offer,
        median_first_min: a.median_first_min == null ? null : Math.round(a.median_first_min),
        offers_per_order: a.created ? round1(Number(a.offers_per_order)) : null,
        masters_active: extra.masters_active, masters_offered: extra.masters_offered,
      },
      by_category: byCat,
      funnel: {
        created: a.created, with_offer: a.with_offer, selected: a.selected,
        done_after_choice: a.done_after_choice, deal: a.deal, done: a.done,
      },
      fate: {
        open: a.f_open, expired: a.f_expired, cancelled_before: a.f_cancel_before,
        cancelled_after: a.f_cancel_after, in_work: a.f_work, done: a.done,
      },
      per_day: perDay,
      partner_qr: partnerQr,
    };
  });

  // Что и когда ушло владельцу в Telegram (и не упало ли).
  app.get("/api/admin/notifications", { onRequest: app.basicAuth }, async () => {
    const r = await q(
      `SELECT n.id, n.created_at, n.channel, n.recipient_type, n.template, n.status, n.sent_at, n.error, n.payload,
              m.name AS recipient_name
         FROM notifications n LEFT JOIN masters m ON n.template = $1 AND n.recipient_type = 'master' AND m.id = n.recipient_id
        ORDER BY n.created_at DESC LIMIT 200`, [MASTER_FOLLOWUP],
    );
    return { notifications: r.rows };
  });
}
