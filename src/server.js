import { fileURLToPath } from "node:url";
import { dirname, join, extname } from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import "dotenv/config";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import formbody from "@fastify/formbody";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import basicAuth from "@fastify/basic-auth";
import rateLimit from "@fastify/rate-limit";
import { createLeadOptions } from "./lead_guard.js";
import { q } from "./db.js";
import { calcEstimate, CATALOG, DEFAULT_CATEGORY, categoryLabel } from "./pricing.js";
import { notify, formatLead, sendOwnerPhotos } from "./notify.js";
import { clean, toInt, normPhone, newToken, isTestName } from "./util.js";
import { normalizeOrderPhone, ORDER_PHONE_ERROR } from "../public/js/order-phone.js";
import { readSession } from "./auth.js";
import registerMasterRoutes from "./routes_master.js";
import registerClientRoutes from "./routes_client.js";
import registerPartnerRoutes, { QR_VISIT_COOKIE } from "./routes_partner.js";
import registerAdminRoutes from "./routes_admin.js";
import registerMessengerRoutes, { enqueueNewOrderMasters, messengerMode } from "./messenger.js";
import { AGREEMENT_REMINDER, agreementReminderText, agreementStillPending, queueAgreementReminders } from "./order_agreement.js";
import { sendToSubscriber, pushReady } from "./push.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, "..", "public");
const UPLOAD_DIR = join(__dirname, "..", "uploads");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";

const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS || "";

await mkdir(UPLOAD_DIR, { recursive: true });

const app = Fastify({
  trustProxy: ['127.0.0.1', '::1'],
  logger: { level: process.env.LOG_LEVEL || "info" },
  bodyLimit: 128 * 1024,
});

await app.register(cookie);
await app.register(formbody);
await app.register(multipart, {
  limits: { fileSize: 10 * 1024 * 1024, files: 6, fields: 25 },
});
await app.register(rateLimit, { global: false });

await app.register(basicAuth, {
  validate: async (username, password) => {
    if (!ADMIN_PASS) throw new Error("админ отключён: не задан ADMIN_PASS");
    const ok =
      username === ADMIN_USER &&
      password.length === ADMIN_PASS.length &&
      timingSafeEqualStr(password, ADMIN_PASS);
    if (!ok) throw new Error("неверный логин или пароль");
  },
  authenticate: { realm: "sborka-admin" },
});

function timingSafeEqualStr(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % b.length);
  return diff === 0;
}

// ---- helpers (clean/toInt/normPhone/newToken — из util.js) ----
const IMG_EXT = {
  "image/jpeg": ".jpg", "image/pjpeg": ".jpg", "image/png": ".png",
  "image/webp": ".webp", "image/heic": ".heic", "image/heif": ".heif", "image/gif": ".gif",
};

function parseJSON(v, fallback) {
  if (v && typeof v === "object") return v;
  try { const o = JSON.parse(v); return o ?? fallback; } catch { return fallback; }
}

// order из getCalcState(): { items:[{id,nm,qty,price}], addons:[{id,qty?,...}], total:{low,high,mid} }
function normalizeOrder(order) {
  const o = parseJSON(order, {}) || {};
  const items = Array.isArray(o.items)
    ? o.items.map((x) => ({ id: clean(x && x.id, 40), qty: toInt(x && x.qty, 999) || 0 }))
        .filter((x) => x.id && x.qty > 0)
    : [];
  const addons = Array.isArray(o.addons)
    ? o.addons
        .map((x) => ({
          id: clean(x && (typeof x === "object" ? x.id : x), 40),
          qty: x && typeof x === "object" && x.qty != null ? toInt(x.qty, 999) || 0 : 1,
        }))
        .filter((x) => x.id)
    : [];
  const t = o.total && typeof o.total === "object" ? o.total : {};
  return {
    category: clean(o.category, 40) || null,
    items, addons, total: { low: toInt(t.low), high: toInt(t.high), mid: toInt(t.mid) },
  };
}

// Фото новой заявки владельцу в Telegram. Загрузка с VPS на Telegram медленная (~100 КБ/с, замер
// 2026-10-30), поэтому перед отправкой ужимаем до 1600px JPEG (~300 КБ вместо 3 МБ; Telegram всё равно
// показывает ~1280px). Оригиналы остаются в uploads/ и открываются в админке.
// Если сжать не вышло (формат не читается) — шлём как есть, но только jpg/png/webp (остальное Telegram
// как фото не примет — об этом пишем в подписи).
const TG_PHOTO_TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
let sharpLib;
async function shrinkPhoto(buf) {
  if (sharpLib === undefined) sharpLib = await import("sharp").then((m) => m.default).catch(() => null);
  if (!sharpLib) return null;
  return sharpLib(buf).rotate()
    .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 82 }).toBuffer().catch(() => null);
}
async function sendLeadPhotos(row) {
  const paths = Array.isArray(row.photos) ? row.photos : [];
  if (!paths.length) return;
  const files = [];
  for (const u of paths) {
    const name = String(u).split("/").pop();
    if (!name || name.includes("..")) continue;
    let buf;
    try { buf = await readFile(join(UPLOAD_DIR, name)); } catch { continue; } // файла нет — пропускаем
    const small = await shrinkPhoto(buf);
    if (small) { files.push({ buf: small, name: name.replace(/\.[^.]+$/, "") + ".jpg", type: "image/jpeg" }); continue; }
    const type = TG_PHOTO_TYPES[extname(name).toLowerCase()];
    if (type) files.push({ buf, name, type });
  }
  const rest = paths.length - files.length;
  const caption = `Фото к заявке №${row.id}` + (rest ? ` (ещё ${rest} — только в админке)` : "");
  const res = files.length ? await sendOwnerPhotos(files, caption) : await notify(caption).then((r) => r.results[0]);
  await q(
    `INSERT INTO notifications (channel, recipient_type, template, payload, status, sent_at, error)
     VALUES ('telegram','owner','lead_photos',$1,$2,$3,$4)`,
    [{ order_id: Number(row.id), photos: paths.length }, res.ok ? "sent" : "failed", res.ok ? new Date() : null,
      res.ok ? null : (res.error || res.skipped || null)],
  ).catch((e) => app.log.error("notifications lead_photos: " + e.message));
}

async function readMultipart(req) {
  const fields = {};
  const photos = [];
  for await (const part of req.parts()) {
    if (part.type === "file") {
      if (part.fieldname !== "photos" || !String(part.mimetype || "").startsWith("image/")) {
        part.file.resume();
        continue;
      }
      const buf = await part.toBuffer();
      if (part.file.truncated || buf.length === 0) continue;
      const ext = IMG_EXT[part.mimetype] || extname(part.filename || "").toLowerCase().slice(0, 5) || ".img";
      const name = `lead_${Date.now()}_${randomUUID().slice(0, 8)}${ext}`;
      await writeFile(join(UPLOAD_DIR, name), buf);
      photos.push("/uploads/" + name);
    } else {
      fields[part.fieldname] = part.value;
    }
  }
  return { fields, photos };
}

// ---- infra API ----
app.get("/api/health", async () => {
  const r = await q("SELECT 1 AS ok");
  return { ok: r.rows[0].ok === 1, ts: new Date().toISOString() };
});
app.get("/api/pricing", async () => CATALOG); // весь каталог (public/catalog.json) — то, по чему считает бэк
// Направления работ (анкета и регистрация мастера): только активные, по порядку.
app.get("/api/categories", async () => {
  const r = await q(`SELECT code, title FROM service_categories WHERE active ORDER BY sort, code`);
  return { categories: r.rows };
});

// VAPID public key для подписки на web-push с фронта (ключ не хардкодить)
app.get("/api/push/vapid", async () => ({ publicKey: process.env.VAPID_PUBLIC_KEY || "" }));

// Подписка на web-push. Мастер/партнёр — по сессии; клиент — по token в теле.
app.post("/api/push/subscribe", async (req, reply) => {
  const b = req.body || {};
  const sub = b.subscription || {};
  const endpoint = clean(sub.endpoint, 500);
  const p256dh = clean(sub.keys && sub.keys.p256dh, 200);
  const auth = clean(sub.keys && sub.keys.auth, 200);
  if (!endpoint || !p256dh || !auth)
    return reply.code(400).send({ ok: false, error: "нет данных подписки" });

  const s = await readSession(req);
  let subType = null;
  let subId = null;
  if (s && (s.userType === "master" || s.userType === "partner")) {
    subType = s.userType;
    subId = s.userId;
  } else if (b.token) {
    const c = await q("SELECT id FROM clients WHERE token = $1 AND NOT blocked", [clean(b.token, 64)]);
    if (c.rowCount) { subType = "client"; subId = Number(c.rows[0].id); }
  }
  if (!subType) return reply.code(401).send({ ok: false, error: "не удалось определить получателя" });

  await q(
    `INSERT INTO push_subscriptions (subscriber_type, subscriber_id, endpoint, p256dh, auth, user_agent, last_ok_at)
     VALUES ($1,$2,$3,$4,$5,$6, now())
     ON CONFLICT (endpoint) DO UPDATE
       SET subscriber_type = EXCLUDED.subscriber_type, subscriber_id = EXCLUDED.subscriber_id,
           p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, disabled = false, fail_count = 0`,
    [subType, subId, endpoint, p256dh, auth, clean(req.headers["user-agent"], 300) || null],
  );
  return { ok: true };
});

app.post("/api/push/unsubscribe", async (req, reply) => {
  const endpoint = clean((req.body || {}).endpoint, 500);
  if (endpoint) await q("DELETE FROM push_subscriptions WHERE endpoint = $1", [endpoint]).catch(() => {});
  return { ok: true };
});

// Эндпоинты мастера + приглашение мастера админом
registerMasterRoutes(app);

// ---- приём заявки: создать/склеить клиента, выдать токен ----
// Пуш мастерам о новой заявке. Получают активные мастера, у которых заявка попадёт в ленту
// (категория заявки среди категорий мастера + район в их зонах либо зоны не заданы — те же правила,
// что в /api/master/feed) и у которых есть рабочая push-подписка (иначе в журнале копились бы пустые «отправлено»).
// Типы параметров указаны явно (::bigint, ::int, ::text) — без них Postgres не выводит тип внутри
// jsonb_build_object и запрос падает (так молча не создавались пуши клиенту). Возвращает число мастеров.
async function queueNewOrderPush(row, itemsText) {
  const r = await q(
    `INSERT INTO notifications (channel, recipient_type, recipient_id, template, payload)
     SELECT 'push', 'master', m.id, 'order_new',
            jsonb_build_object('order_id', $1::bigint, 'budget', $2::int, 'district', $3::text, 'items', $4::text,
                               'category', $5::text)
       FROM masters m
      WHERE m.status = 'active'
        AND (
          -- тестовая заявка — только мастеру с телефоном из заявки (без фильтра категории/района)
          ($7::boolean AND m.phone = $8::text)
          OR (NOT $7::boolean
              AND EXISTS (SELECT 1 FROM master_categories mc WHERE mc.master_id = m.id AND mc.category = $6::text)
              AND (cardinality(COALESCE(m.zones, '{}'::text[])) = 0 OR $3::text IS NULL OR $3::text = ANY(m.zones)))
        )
        AND EXISTS (SELECT 1 FROM push_subscriptions s
                     WHERE s.subscriber_type = 'master' AND s.subscriber_id = m.id AND NOT s.disabled)
     RETURNING recipient_id`,
    [row.id, row.budget_rub, row.district, itemsText, categoryLabel(row.category), row.category,
     isTestName(row.name), normPhone(row.phone)],
  );
  if (r.rowCount) await q("UPDATE orders SET notified_masters_at = now() WHERE id = $1", [row.id]);
  return r.rowCount;
}

async function createOrder(req, reply) {
  let b = {};
  let photos = [];
  if (req.isMultipart()) {
    const parsed = await readMultipart(req);
    b = parsed.fields;
    photos = parsed.photos;
  } else {
    b = req.body || {};
  }

  const name = clean(b.name, 120);
  const phone = typeof b.phone === "string" ? b.phone.trim() : "";
  if (name.length < 2) return reply.code(400).send({ ok: false, error: "Укажите имя" });

  const nphone = normalizeOrderPhone(phone);
  if (!nphone) return reply.code(400).send({ ok: false, error: ORDER_PHONE_ERROR });
  const blockedClient = await q('SELECT 1 FROM clients WHERE phone = $1 AND blocked', [nphone]);
  if (blockedClient.rowCount)
    return reply.code(403).send({ ok: false, error: 'Приём заявок ограничен. Обратитесь в поддержку.' });

  const address = clean(b.address, 300) || null;
  const district = clean(b.district, 80) || null;
  const preferred_date = /^\d{4}-\d{2}-\d{2}$/.test(clean(b.date, 10)) ? clean(b.date, 10) : null;
  const preferred_time = /^\d{1,2}:\d{2}$/.test(clean(b.time, 8)) ? clean(b.time, 8) : null;
  const budget_rub = toInt(b.budget);
  const comment = clean(b.comment, 1000) || null;
  const ref = clean(b.ref || req.cookies?.ref, 40).toLowerCase() || null;
  const source = clean(b.source, 200) || null;

  const order = normalizeOrder(b.order ?? { items: b.items, addons: b.addons, total: b.total });
  // Категория: поле формы category, иначе из getCalcState().category, иначе мебель (старые клиенты).
  const category = clean(b.category || order.category, 40) || DEFAULT_CATEGORY;
  const catRow = await q(`SELECT 1 FROM service_categories WHERE code = $1 AND active`, [category]);
  if (!catRow.rowCount || !CATALOG[category])
    return reply.code(400).send({ ok: false, error: "Такой услуги нет — обновите страницу" });
  const est = calcEstimate(category, order.items, order.addons);
  const client_total = order.total.mid ?? order.total.low ?? null;

  let refValid = null;
  if (ref) {
    const p = await q("SELECT code FROM partners WHERE code = $1 AND active", [ref]);
    refValid = p.rowCount ? ref : null;
  }

  // клиент: склейка по нормализованному телефону, токен не меняем при повторе
  const cli = await q(
    `INSERT INTO clients (phone, name, token, ref, last_seen_at)
     VALUES ($1,$2,$3,$4, now())
     ON CONFLICT (phone) DO UPDATE
       SET name = EXCLUDED.name,
           ref = COALESCE(clients.ref, EXCLUDED.ref),
           last_seen_at = now()
     WHERE NOT clients.blocked
     RETURNING id, token`,
    [nphone, name, newToken(), refValid],
  );
  const client = cli.rows[0];
  if (!client) return reply.code(403).send({ ok: false, error: 'Приём заявок ограничен. Обратитесь в поддержку.' });
  const visitCookie = req.cookies?.[QR_VISIT_COOKIE] || "";
  const qrVisitToken = /^[0-9a-f]{48}$/.test(visitCookie) ? visitCookie : null;

  const ins = await q(
    `INSERT INTO orders
       (client_id, name, phone, address, district, preferred_date, preferred_time,
        budget_rub, comment, items, addons, photos, calc_low, calc_high, client_total,
        ref, source, user_agent, ip, status, category, partner_qr_click_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,'open',$20,
       (SELECT id FROM partner_clicks WHERE qr_visit_token = $21 AND partner_code = $16 AND via_qr))
     RETURNING *`,
    [
      client.id, name, phone, address, district, preferred_date, preferred_time,
      budget_rub, comment,
      JSON.stringify(est.itemsResolved), JSON.stringify(est.addonsResolved),
      JSON.stringify(photos), est.low, est.high, client_total,
      refValid, source, clean(req.headers["user-agent"], 300) || null, req.ip || null, category, qrVisitToken,
    ],
  );
  const row = ins.rows[0];

  await q(
    `INSERT INTO deal_events (order_id, actor_type, to_status, note)
     VALUES ($1,'client','open','заявка создана')`,
    [row.id],
  );

  if (
    (order.total.low != null && order.total.low !== est.low) ||
    (order.total.high != null && order.total.high !== est.high)
  ) {
    app.log.warn(`order ${row.id}: вилка фронта ${order.total.low}–${order.total.high} ≠ бэк ${est.low}–${est.high}`);
  }

  notify(formatLead({ ...row, category_label: categoryLabel(category), list_label: CATALOG[category].listLabel }))
    .then((res) => {
      if (res.okAny) q("UPDATE orders SET notified_at = now() WHERE id = $1", [row.id]).catch(() => {});
      // в журнал «Уведомления» админки — чтобы сбой по новой заявке был виден (как у ownerEvent)
      const tg = (res.results || [])[0] || {};
      q(
        `INSERT INTO notifications (channel, recipient_type, template, payload, status, sent_at, error)
         VALUES ('telegram','owner','lead_new',$1,$2,$3,$4)`,
        [{ order_id: Number(row.id) }, tg.ok ? "sent" : "failed", tg.ok ? new Date() : null,
          tg.ok ? null : (tg.error || tg.skipped || null)],
      ).catch((e) => app.log.error("notifications lead_new: " + e.message));
      // следом — сами фото клиента (после текста, чтобы шли под ним)
      return sendLeadPhotos(row);
    })
    .catch((e) => app.log.error("notify: " + e.message));

  // пуш мастерам («Новая заявка»): в очередь, отправит воркер уведомлений (каждые 15 с)
  const itemsText = (est.itemsResolved || [])
    .map((i) => i.nm + " ×" + i.qty + (i.unit ? " " + i.unit : "")).join(", ").slice(0, 120);
  queueNewOrderPush(row, itemsText)
    .catch((e) => app.log.error("push мастерам (order_new): " + e.message));
  // и в WhatsApp/MAX — всем подходящим мастерам (src/messenger.js)
  enqueueNewOrderMasters(row, itemsText)
    .catch((e) => app.log.error("мессенджеры мастерам (order_new): " + e.message));

  return {
    ok: true,
    id: Number(row.id),
    token: client.token,
    url: "/z/" + client.token,
    estimate: { low: est.low, high: est.high },
  };
}
const leadOptions = createLeadOptions(app, q);
app.post("/api/orders", leadOptions, createOrder);
app.post("/api/lead", leadOptions, createOrder); // общий лимит обоих адресов

// ---- клиент: /api/z/* (просмотр без барьера, действия — 4 цифры телефона) ----
registerClientRoutes(app);

// ---- партнёр: /api/partner/*, /qr/:code.png, учёт переходов ?ref= ----
registerPartnerRoutes(app);
registerAdminRoutes(app);
registerMessengerRoutes(app);

// ---- служебный JSON по заявкам ----
async function adminOrders(req) {
  const status = clean(req.query?.status, 20);
  const params = [];
  let where = "";
  if (status) { params.push(status); where = `WHERE status = $1`; }
  const r = await q(
    `SELECT id, created_at, name, phone, district, address, preferred_date, preferred_time,
            budget_rub, comment, items, addons, photos, calc_low, calc_high, client_total,
            ref, status, category, assigned_master_id, agreed_price_rub, notified_at
       FROM orders ${where} ORDER BY created_at DESC LIMIT 500`,
    params,
  );
  const counts = await q(`SELECT status, count(*)::int AS n FROM orders GROUP BY status`);
  return { orders: r.rows, counts: Object.fromEntries(counts.rows.map((x) => [x.status, x.n])) };
}
app.get("/api/admin/orders", { onRequest: app.basicAuth }, adminOrders);
app.get("/api/admin/leads", { onRequest: app.basicAuth }, adminOrders); // алиас

const STATUSES = new Set(["open", "assigned", "agreed", "done", "cancelled", "expired", "spam", "duplicate"]);
app.post("/api/admin/orders/:id/status", { onRequest: app.basicAuth }, async (req, reply) => {
  const id = Number(req.params.id);
  const status = clean(req.body?.status, 20);
  if (!Number.isInteger(id) || !STATUSES.has(status)) return reply.code(400).send({ ok: false });
  const updated = await q(
    `WITH changed AS (
       UPDATE orders SET status = $1,
         contact_revealed_at = CASE WHEN $1 = 'assigned' AND status <> 'assigned' THEN now() ELSE contact_revealed_at END,
         agreement_reminder_at = CASE WHEN $1 = 'assigned' AND status <> 'assigned' THEN NULL ELSE agreement_reminder_at END,
         scheduled_at = CASE WHEN $1 = 'assigned' AND status <> 'assigned' THEN NULL ELSE scheduled_at END,
         completed_at = CASE WHEN $1 = 'done' THEN COALESCE(completed_at, now()) ELSE completed_at END,
         commission_due_at = CASE WHEN $1 = 'done' AND status <> 'done' THEN COALESCE(commission_due_at, now()) ELSE commission_due_at END
       WHERE id = $2 AND ($1 <> 'agreed' OR (scheduled_at IS NOT NULL AND agreed_price_rub > 0))
         AND ($1 <> 'assigned' OR assigned_master_id IS NOT NULL)
       RETURNING id
     ), closed_offers AS (
       UPDATE offers SET status = 'expired'
       WHERE $1 = 'duplicate' AND order_id IN (SELECT id FROM changed) AND status = 'active'
     ), skipped_notifications AS (
       UPDATE notifications SET status = 'skipped', error = 'Заявка отмечена как дубль'
       WHERE $1 = 'duplicate' AND status = 'queued'
         AND payload->>'order_id' IN (SELECT id::text FROM changed)
     )
     INSERT INTO deal_events (order_id, actor_type, to_status, note)
     SELECT id, 'admin', $1,
       CASE WHEN $1 = 'duplicate' THEN 'Заявка отмечена как дубль' ELSE 'смена статуса вручную' END
     FROM changed`,
    [status, id],
  );
  if (!updated.rowCount)
    return reply.code(409).send({ ok: false, error: "Заявка недоступна для этого статуса. Для договорённости нужны дата, время и итоговая сумма." });
  return { ok: true };
});

// ---- статика ----
await app.register(fastifyStatic, {
  root: PUBLIC_DIR,
  index: ["index.html"],
  maxAge: process.env.NODE_ENV === "production" ? "1h" : 0,
});
// html/js/css без версионирования имён файлов — час кэша на них означает,
// что после каждого деплоя часть посетителей ещё час молча видит старую
// версию (ровно так и было). @fastify/static сам расставляет Cache-Control
// по maxAge и делает это уже ПОСЛЕ setHeaders-опции (перебивает её), поэтому
// правим здесь, в onSend — он выполняется последним. no-cache не отключает
// кэш, а заставляет браузер каждый раз проверять по ETag: быстрый 304, если
// файл не менялся, и сразу свежая версия, если менялся.
app.addHook("onSend", (req, reply, payload, done) => {
  const ct = String(reply.getHeader("content-type") || "");
  if (ct.includes("text/html") || ct.includes("javascript") || ct.includes("text/css") ||
      String(req.url || "").startsWith("/catalog.json")) {   // прайс: правка цен должна доехать сразу
    reply.header("Cache-Control", "no-cache");
  }
  done(null, payload);
});
// Service worker — с корня и без кэша, чтобы обновления SW доезжали сразу.
// (manifest.json и icon-*.png отдаёт @fastify/static выше — они с корня и статичны.)
app.get("/sw.js", (req, reply) => {
  reply.header("Cache-Control", "no-cache");
  reply.header("Service-Worker-Allowed", "/");
  return reply.sendFile("sw.js", PUBLIC_DIR, { cacheControl: false });
});

// SPA-роуты
app.get("/z/:token", (req, reply) => reply.sendFile("index.html")); // клиент

// Манифест клиента с ЕГО токеном в start_url. iOS берёт стартовую страницу ярлыка из манифеста,
// а у установленного приложения своё хранилище (localStorage с токеном не переезжает) — с общим
// manifest.json (start_url "/") клиент открывал калькулятор без заявок и не мог получать пуши.
// z.js подставляет эту ссылку в <link rel="manifest">, когда токен известен.
app.get("/manifest-z/:token", async (req, reply) => {
  const t = clean(req.params.token, 64);
  if (!/^[A-Za-z0-9_-]+$/.test(t)) return reply.code(404).send();
  const c = await q("SELECT 1 FROM clients WHERE token = $1 AND NOT blocked", [t]);
  if (!c.rowCount) return reply.code(404).send();
  reply.header("Cache-Control", "no-store");
  return reply.type("application/manifest+json").send({
    id: "/z/" + t,
    name: "Дом Мастеров — мои заявки",
    short_name: "Заявки",
    description: "Ваши заявки и отклики мастеров",
    start_url: "/z/" + t,
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#eef1f5",
    theme_color: "#1b3a5b",
    lang: "ru",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
    ],
  });
});
app.get("/m", (req, reply) => reply.sendFile("m.html"));            // мастер
app.get("/m/*", (req, reply) => reply.sendFile("m.html"));
app.get("/p", (req, reply) => reply.sendFile("p.html"));            // партнёр
app.get("/p/*", (req, reply) => reply.sendFile("p.html"));

// index.html / m.html / p.html ссылаются на css/*, js/* относительными путями.
// На /z/<token>, /m/<x>, /p/<x> (глубина пути) они не резолвятся к корню — отдаём их и по префиксу.
const safe = (f) => String(f || "").replace(/[^\w.\-]/g, "");
for (const pfx of ["/z", "/m", "/p"]) {
  app.get(`${pfx}/js/:f`, (req, reply) => reply.sendFile("js/" + safe(req.params.f)));
  app.get(`${pfx}/css/:f`, (req, reply) => reply.sendFile("css/" + safe(req.params.f)));
}

// Публичные медиа мастеров (аватар, портфолио)
app.get("/uploads/pub/*", (req, reply) => {
  const rel = String(req.params["*"] || "");
  if (rel.includes("..") || rel.includes("/")) return reply.code(404).send();
  return reply.sendFile(rel, join(UPLOAD_DIR, "pub"));
});
// Всё остальное (фото заказов, документы) — только под админ-доступом
app.get("/uploads/*", { onRequest: app.basicAuth }, (req, reply) => {
  const rel = String(req.params["*"] || "");
  if (rel.includes("..")) return reply.code(404).send();
  return reply.sendFile(rel, UPLOAD_DIR);
});

// ---- воркер очереди уведомлений (notifications → web-push) ----
// Строки в notifications кладут routes_client.js / routes_master.js (status='queued').
// Здесь каждые 15с берём их пачкой, рендерим текст по коду шаблона и шлём пуш.
const money = (n) => (n == null ? "" : Number(n).toLocaleString("ru-RU") + " ₽");

// template → {title, body} по payload; recipient_type подсказывает, куда вести ссылку.
const NOTIF_TEMPLATES = {
  offer_received: (p) => ({
    title: "Новый отклик мастера",
    body: p.price
      ? `Мастер предложил ${money(p.price)} по заявке №${p.order_id}`
      : `Мастер откликнулся на заявку №${p.order_id}`,
  }),
  order_new: (p) => ({
    title: "Новая заявка",
    body: [p.category, p.items, p.district, p.budget ? "~" + money(p.budget) : ""].filter(Boolean).join(" · ")
      || `Заявка №${p.order_id}`,
  }),
  order_assigned: (p) => ({
    title: "Клиент выбрал вас",
    body: p.price
      ? `Заявка №${p.order_id}, цена ${money(p.price)}. Контакты открыты — позвоните клиенту и обсудите детали.`
      : `Заявка №${p.order_id}. Контакты открыты — позвоните клиенту и обсудите детали.`,
  }),
  order_agreed: (p) => ({
    title: "Клиент подтвердил: договорились",
    body: `Заявка №${p.order_id}: проверьте время выезда и итоговую сумму в приложении.`,
  }),
  [AGREEMENT_REMINDER]: (p) => ({
    title: "Укажите условия договорённости",
    body: agreementReminderText(p.order_id),
  }),
  order_reopened: (p) => ({
    title: "Заявка вернулась в поиск",
    body: `Заявка №${p.order_id}: с клиентом не договорились, он выбирает другого мастера.`,
  }),
  order_cancelled: (p) => ({
    title: "Заявка отменена",
    body: `Клиент отменил заявку №${p.order_id}`,
  }),
};

async function notifUrl(recipientType, recipientId, template) {
  if (recipientType === "client") {
    const c = await q(`SELECT token FROM clients WHERE id = $1`, [recipientId]);
    return c.rowCount ? "/z/" + c.rows[0].token : "/";
  }
  if (recipientType === "master") return template === "order_new" || template === "order_reopened" ? "/m" : "/m/deals";  // новая заявка — в ленту
  if (recipientType === "partner") return "/p";
  return "/";
}

let notifBusy = false;
async function drainNotifications() {
  if (notifBusy || !pushReady()) return;
  notifBusy = true;
  try {
    const rows = (await q(
      `SELECT id, recipient_type, recipient_id, template, payload
         FROM notifications
        WHERE channel = 'push' AND status = 'queued'
        ORDER BY created_at ASC
        LIMIT 20`,
    )).rows;

    for (const n of rows) {
      const tpl = NOTIF_TEMPLATES[n.template];
      if (!tpl) {
        await q(
          `UPDATE notifications SET status = 'failed', sent_at = now(), error = $2 WHERE id = $1`,
          [n.id, `неизвестный шаблон: ${n.template}`],
        );
        continue;
      }
      const payload = n.payload && typeof n.payload === "object" ? n.payload : {};
      if (n.template === AGREEMENT_REMINDER && !(await agreementStillPending(n))) {
        await q(
          `UPDATE notifications SET status = 'skipped', sent_at = now(), error = 'условия уже заполнены или заявка изменилась' WHERE id = $1`,
          [n.id],
        );
        continue;
      }
      const { title, body } = tpl(payload);
      const url = await notifUrl(n.recipient_type, n.recipient_id, n.template);

      let res;
      try {
        res = await sendToSubscriber(n.recipient_type, n.recipient_id, { title, body, url });
      } catch (e) {
        await q(
          `UPDATE notifications SET status = 'failed', sent_at = now(), error = $2 WHERE id = $1`,
          [n.id, "ошибка отправки: " + e.message],
        );
        continue;
      }

      if (res.sent > 0) {
        await q(
          `UPDATE notifications SET status = 'sent', sent_at = now(), error = $2 WHERE id = $1`,
          [n.id, res.failed ? `частично: ${res.sent}/${res.total}` : null],
        );
      } else if (res.total === 0) {
        await q(
          `UPDATE notifications SET status = 'sent', sent_at = now(), error = 'нет активных подписок' WHERE id = $1`,
          [n.id],
        );
      } else {
        await q(
          `UPDATE notifications SET status = 'failed', sent_at = now(), error = $2 WHERE id = $1`,
          [n.id, `не доставлено (${res.failed}/${res.total})`],
        );
      }
    }
  } catch (e) {
    app.log.error("воркер уведомлений: " + e.message);
  } finally {
    notifBusy = false;
  }
}

try {
  await app.listen({ port: PORT, host: HOST });
  app.log.info(`СБОРКА веб — http://${HOST}:${PORT}`);
  const notificationTick = async () => {
    await queueAgreementReminders(messengerMode() !== "off")
      .catch((error) => app.log.error("напоминания о договорённости: " + error.message));
    await drainNotifications();
  };
  const timer = setInterval(notificationTick, 15_000);
  timer.unref?.();
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
