// Эндпоинты мастера (/api/master/*) + приглашение мастера админом.
// Клиент мастера (m.html + m.js) — зона дизайн-Claude. Контракт полей — как в public/js/m.js.
import { fileURLToPath } from "node:url";
import { dirname, join, extname } from "node:path";
import { randomUUID } from "node:crypto";
import { writeFile, mkdir } from "node:fs/promises";
import QRCode from "qrcode";
import { q } from "./db.js";
import { ownerEvent, orderCtx, masterCtx, orderLine, masterLine, rub, esc } from "./events.js";
import { clean, toInt, normPhone, newToken, PHONE_RE } from "./util.js";
import { enqueueMasterPasswordRecovery, enqueueOfferMessage, messengerMode } from "./messenger.js";
import { categoryLabel } from "./pricing.js";
import {
  hashPassword, verifyPassword, hashRecoveryToken, createSession, destroySession,
  setSidCookie, clearSidCookie, requireRole, SID_COOKIE,
} from "./auth.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = join(__dirname, "..", "uploads");
const PUB_DIR = join(UPLOAD_DIR, "pub");   // публичные (аватар, портфолио)
const DOC_DIR = join(UPLOAD_DIR, "docs");  // под админ-доступом (документы)

const requireMaster = requireRole("master");
const RL_LOGIN = { config: { rateLimit: { max: 10, timeWindow: "5 minutes" } } };
const NEW_PASSWORD_ERROR = "Укажите пароль от 6 до 128 символов";
const validNewPassword = value => typeof value === "string" && value.length >= 6 && value.length <= 128;

// Личная ссылка мастера на сайт для клиентов: ?m=<ref_code> — просто счётчик переходов
// (master_clicks), БЕЗ денег и без связи с партнёрской ?ref= (та жёстко привязана внешним
// ключом к partners и считает комиссию — смешивать с мастерами нельзя).
const PUBLIC_BASE = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
const baseUrl = (req) => PUBLIC_BASE || `${req.protocol}://${req.headers.host}`;
const masterRefLink = (req, code) => `${baseUrl(req)}/?m=${code}`;
const masterQrUrl = (code) => `/mqr/${code}.png`;

async function newRefCode() {
  for (let i = 0; i < 20; i++) {
    const cand = "m" + newToken(4); // m + 8 hex — коротко для QR/ссылки
    if (!(await q(`SELECT 1 FROM masters WHERE ref_code = $1`, [cand])).rowCount) return cand;
  }
  return "m" + newToken(12);
}

const EXT = {
  "image/jpeg": ".jpg", "image/pjpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
  "image/heic": ".heic", "image/heif": ".heif", "image/gif": ".gif", "application/pdf": ".pdf",
};

// Сохранить файлы из multipart-запроса. accept: 'image' | 'imagepdf'. Возвращает [{url,mime,bytes}].
async function saveFiles(req, { field, dir, urlPrefix, accept, max = 6, prefix = "f" }) {
  await mkdir(dir, { recursive: true });
  const out = [];
  for await (const part of req.parts()) {
    if (part.type !== "file") continue;
    if (part.fieldname !== field || out.length >= max) { part.file.resume(); continue; }
    const mime = String(part.mimetype || "");
    const okImg = mime.startsWith("image/");
    const okPdf = accept === "imagepdf" && mime === "application/pdf";
    if (!okImg && !okPdf) { part.file.resume(); continue; }
    const buf = await part.toBuffer();
    if (part.file.truncated || buf.length === 0) continue;
    const ext = EXT[mime] || extname(part.filename || "").toLowerCase().slice(0, 5) || ".bin";
    const name = `${prefix}_${Date.now()}_${randomUUID().slice(0, 8)}${ext}`;
    await writeFile(join(dir, name), buf);
    out.push({ url: urlPrefix + name, mime, bytes: buf.length });
  }
  return out;
}

// плоский профиль мастера — как ждёт m.js onMe()
async function mePayload(id, req) {
  const m = (await q(`SELECT * FROM masters WHERE id = $1`, [id])).rows[0];
  if (!m) return null;
  const cats = (await q(`SELECT category FROM master_categories WHERE master_id = $1 ORDER BY category`, [id]))
    .rows.map((x) => x.category);
  const portfolio = (await q(
    `SELECT photo_url FROM portfolio_items WHERE master_id = $1 ORDER BY sort, id`, [id],
  )).rows;
  const docs = (await q(`SELECT count(*)::int AS n FROM master_documents WHERE master_id = $1`, [id])).rows[0].n;
  const clicks = (await q(`SELECT count(*)::int AS n FROM master_clicks WHERE master_id = $1`, [id])).rows[0].n;
  return {
    ok: true,
    id: Number(m.id),
    name: m.name,
    phone: m.phone,
    about: m.about,
    experience_years: m.experience_years,
    zones: m.zones || [],
    categories: cats,
    has_tools: m.has_tools,
    has_car: m.has_car,
    self_employed: m.self_employed,
    status: m.status,
    verified: m.verified,
    rating_avg: Number(m.rating_avg),
    reviews: (await q(
      `SELECT r.rating, r.text, split_part(trim(cl.name), ' ', 1) AS who
         FROM reviews r LEFT JOIN clients cl ON cl.id = r.author_id
        WHERE r.target_type = 'master' AND r.target_id = $1 AND r.author_type = 'client' AND r.visible
        ORDER BY r.created_at DESC LIMIT 20`, [id],
    )).rows,
    photo_url: m.photo_url,
    portfolio,
    documents_count: docs,
    ref_link: req ? masterRefLink(req, m.ref_code) : null,
    qr_url: masterQrUrl(m.ref_code),
    ref_clicks: clicks,
  };
}

const COMPLETABLE = ["agreed", "en_route", "working"];
const itemsShort = (arr) => (Array.isArray(arr) ? arr.map((i) => ({ nm: i.nm, qty: i.qty, unit: i.unit || null })) : []);
const addonsShort = (arr) => (Array.isArray(arr) ? arr.map((a) => ({ nm: a.nm })) : []);
// Фото заявки лежат в закрытой папке uploads (под админским паролем). Мастеру отдаём не путь к файлу,
// а ссылку на защищённый эндпоинт /api/master/orders/:id/photos/:n (номер фото по порядку).
const photoUrls = (oid, count) =>
  Array.from({ length: Math.max(0, Number(count) || 0) }, (_, i) => `/api/master/orders/${oid}/photos/${i}`);

// Направления мастера из запроса: только активные коды service_categories, без повторов.
async function validCategories(list) {
  if (!Array.isArray(list)) return [];
  const valid = (await q(`SELECT code FROM service_categories WHERE active`)).rows.map((x) => x.code);
  return [...new Set(list.map((c) => clean(c, 40)).filter((c) => valid.includes(c)))];
}
async function setCategories(masterId, cats) {
  await q(`DELETE FROM master_categories WHERE master_id = $1`, [masterId]);
  for (const c of cats)
    await q(`INSERT INTO master_categories (master_id, category) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [masterId, c]);
}
const NEED_CAT = "Отметьте хотя бы одно направление";

export default function registerMasterRoutes(app) {
  // ============ Учёт переходов по личной ссылке мастера ?m=<ref_code> ============
  // Ставим cookie mref (чтобы не считать повторные заходы того же браузера) и пишем master_clicks.
  // Не пересекается с партнёрской ?ref= — отдельный код, отдельная cookie, отдельная таблица.
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "GET") return;
    const code = clean(req.query?.m, 20);
    if (!code || req.cookies?.mref === code) return;
    const m = await q(`SELECT id FROM masters WHERE ref_code = $1`, [code]);
    if (!m.rowCount) return;
    reply.setCookie("mref", code, {
      path: "/",
      httpOnly: false,
      sameSite: "lax",
      maxAge: 60 * 60 * 24 * 180,
      secure: process.env.COOKIE_SECURE === "1",
    });
    q(
      `INSERT INTO master_clicks (master_id, ip, user_agent, landing_path) VALUES ($1,$2,$3,$4)`,
      [
        m.rows[0].id,
        req.ip || null,
        String(req.headers["user-agent"] || "").slice(0, 300) || null,
        String(req.raw?.url || req.url || "").slice(0, 200),
      ],
    ).catch(() => {});
  });

  // QR личной ссылки мастера (сохранить/показать клиенту).
  app.get("/mqr/:code.png", async (req, reply) => {
    const code = clean(req.params.code, 20);
    if (!code) return reply.code(404).send();
    const ok = await q(`SELECT 1 FROM masters WHERE ref_code = $1`, [code]);
    if (!ok.rowCount) return reply.code(404).send();
    const png = await QRCode.toBuffer(masterRefLink(req, code), {
      type: "png", width: 512, margin: 1, errorCorrectionLevel: "M",
      color: { dark: "#1b3a5b", light: "#ffffff" },
    });
    return reply.type("image/png").header("Cache-Control", "public, max-age=86400").send(png);
  });

  // ============ АДМИН: пригласить / список / верификация / статус ============
  app.post("/api/admin/masters/invite", { onRequest: app.basicAuth }, async (req, reply) => {
    const b = req.body || {};
    const name = clean(b.name, 120);
    const phoneRaw = clean(b.phone, 24);
    if (name.length < 2) return reply.code(400).send({ ok: false, error: "укажите имя" });
    if (!PHONE_RE.test(phoneRaw)) return reply.code(400).send({ ok: false, error: "проверьте телефон" });
    const phone = normPhone(phoneRaw);
    if (phone.length < 10) return reply.code(400).send({ ok: false, error: "проверьте телефон" });

    const ex = await q(`SELECT id, status FROM masters WHERE phone = $1`, [phone]);
    if (ex.rowCount)
      return reply.code(409).send({ ok: false, error: `мастер уже есть (id ${ex.rows[0].id}, ${ex.rows[0].status})` });

    const invite = newToken(18);
    const ins = await q(
      `INSERT INTO masters (phone, name, invite_token, status, ref_code)
       VALUES ($1,$2,$3,'invited',$4) RETURNING id, invite_token`,
      [phone, name, invite, await newRefCode()],
    );
    return {
      ok: true,
      master_id: Number(ins.rows[0].id),
      invite_token: ins.rows[0].invite_token,
      invite_url: "/m?invite=" + ins.rows[0].invite_token,
    };
  });

  app.get("/api/admin/masters", { onRequest: app.basicAuth }, async (req) => {
    const status = clean(req.query?.status, 20);
    const params = [];
    let where = "";
    if (status) { params.push(status); where = "WHERE status = $1"; }
    const r = await q(
      `SELECT id, created_at, phone, name, status, verified, verified_at, is_top_master,
              rating_avg, rating_count, orders_done, ref_code, messenger_off,
              (invite_token IS NOT NULL) AS invite_pending,
              CASE WHEN status = 'invited' THEN invite_token END AS invite_token,
              (SELECT count(*)::int FROM master_documents d WHERE d.master_id = m.id) AS documents_count,
              (SELECT count(*)::int FROM master_clicks c WHERE c.master_id = m.id) AS ref_clicks,
              ARRAY(SELECT mc.category FROM master_categories mc WHERE mc.master_id = m.id ORDER BY mc.category) AS categories
         FROM masters m ${where} ORDER BY created_at DESC LIMIT 500`,
      params,
    );
    return {
      masters: r.rows.map((m) => ({
        ...m,
        ref_link: masterRefLink(req, m.ref_code),
        qr_url: masterQrUrl(m.ref_code),
      })),
    };
  });

  app.get("/api/admin/masters/:id/documents", { onRequest: app.basicAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ ok: false });
    const r = await q(
      `SELECT id, kind, file_url, status, reviewed_at, created_at
         FROM master_documents WHERE master_id = $1 ORDER BY created_at DESC`, [id],
    );
    return { documents: r.rows };
  });

  app.post("/api/admin/masters/:id/verify", { onRequest: app.basicAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ ok: false });
    const verified = !!(req.body && req.body.verified);
    await q(
      `UPDATE masters SET verified = $1, verified_at = CASE WHEN $1 THEN now() ELSE NULL END WHERE id = $2`,
      [verified, id],
    );
    if (req.body && Array.isArray(req.body.document_ids)) {
      await q(`UPDATE master_documents SET status='accepted', reviewed_at=now() WHERE master_id=$1`, [id]).catch(() => {});
    }
    return { ok: true, id, verified };
  });

  app.post("/api/admin/masters/:id/top-master", { onRequest: app.basicAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    const top = req.body?.is_top_master;
    if (!Number.isSafeInteger(id) || id <= 0 || typeof top !== "boolean")
      return reply.code(400).send({ ok: false, error: "Укажите мастера и состояние отметки «Топ-мастер»" });
    const result = await q("UPDATE masters SET is_top_master = $1 WHERE id = $2 RETURNING is_top_master", [top, id]);
    if (!result.rowCount) return reply.code(404).send({ ok: false, error: "Мастер не найден" });
    return { ok: true, id, is_top_master: result.rows[0].is_top_master };
  });

  app.post("/api/admin/masters/:id/status", { onRequest: app.basicAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    const status = clean(req.body?.status, 20);
    if (!Number.isInteger(id) || !["active", "suspended"].includes(status))
      return reply.code(400).send({ ok: false, error: "status: active|suspended" });
    await q(`UPDATE masters SET status = $1 WHERE id = $2`, [status, id]);
    return { ok: true, id, status };
  });

  // Сброс пароля: владелец генерирует одноразовую ссылку /m?reset=<token>, отдаёт мастеру сам
  // (звонок/WhatsApp) — отдельного канала самообслуживания нет, SMS-провайдер не подключён.
  app.post("/api/admin/masters/:id/reset-password", { onRequest: app.basicAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ ok: false });
    const token = newToken(18);
    const r = await q(
      `UPDATE masters SET reset_token = $1 WHERE id = $2 AND status = 'active' RETURNING id`,
      [token, id],
    );
    if (!r.rowCount) return reply.code(404).send({ ok: false, error: "мастер не найден или не активен" });
    return { ok: true, reset_token: token, reset_url: "/m?reset=" + token };
  });

  // Вкл/выкл сообщения мастеру в WhatsApp/MAX (пуши и лента не меняются).
  app.post("/api/admin/masters/:id/messenger", { onRequest: app.basicAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || typeof req.body?.off !== "boolean")
      return reply.code(400).send({ ok: false, error: "off: true|false" });
    const r = await q(`UPDATE masters SET messenger_off = $1 WHERE id = $2`, [req.body.off, id]);
    if (!r.rowCount) return reply.code(404).send({ ok: false, error: "мастер не найден" });
    return { ok: true, id, messenger_off: req.body.off };
  });

  // ============ МАСТЕР: активация / вход / выход ============
  app.post("/api/master/activate", RL_LOGIN, async (req, reply) => {
    const b = req.body || {};
    const invite = clean(b.invite_token, 64);
    const password = String(b.password || "");
    if (password.length < 6) return reply.code(400).send({ ok: false, error: "пароль от 6 символов" });
    // Старые экраны без выбора направлений categories не шлют — тогда оставляем то, что уже есть.
    const cats = Array.isArray(b.categories) ? await validCategories(b.categories) : null;
    if (cats && !cats.length) return reply.code(400).send({ ok: false, error: NEED_CAT });

    const r = await q(`SELECT id FROM masters WHERE invite_token = $1 AND status = 'invited'`, [invite]);
    if (!r.rowCount) return reply.code(400).send({ ok: false, error: "приглашение недействительно или уже использовано" });
    const mid = Number(r.rows[0].id);

    await q(
      `UPDATE masters SET password_hash = $1, status = 'active', invite_token = NULL, last_seen_at = now()
        WHERE id = $2`,
      [await hashPassword(password), mid],
    );
    if (cats) await setCategories(mid, cats);
    else await q(`INSERT INTO master_categories (master_id, category)
                  SELECT $1, 'furniture' WHERE NOT EXISTS (SELECT 1 FROM master_categories WHERE master_id = $1)`, [mid]);
    const sess = await createSession("master", mid, req);
    setSidCookie(reply, sess.token, sess.expires);
    return { ok: true };
  });

  // Самостоятельная регистрация по ОБЩЕЙ ссылке /m?join=<MASTER_JOIN_CODE> (код в .env, меняется — старая ссылка умирает).
  // Аккаунт сразу active, но не verified — как и при персональном инвайте.
  app.post("/api/master/register", RL_LOGIN, async (req, reply) => {
    const b = req.body || {};
    const code = process.env.MASTER_JOIN_CODE || "";
    if (!code || clean(b.join_code, 64) !== code)
      return reply.code(400).send({ ok: false, error: "ссылка регистрации недействительна — попросите новую" });
    const name = clean(b.name, 80);
    const phoneRaw = clean(b.phone, 24);
    const password = String(b.password || "");
    if (name.length < 2) return reply.code(400).send({ ok: false, error: "укажите имя" });
    if (!PHONE_RE.test(phoneRaw)) return reply.code(400).send({ ok: false, error: "проверьте телефон" });
    const phone = normPhone(phoneRaw);
    if (phone.length < 10) return reply.code(400).send({ ok: false, error: "проверьте телефон" });
    if (password.length < 6) return reply.code(400).send({ ok: false, error: "пароль от 6 символов" });
    const cats = Array.isArray(b.categories) ? await validCategories(b.categories) : ["furniture"];
    if (!cats.length) return reply.code(400).send({ ok: false, error: NEED_CAT });

    const ex = await q(`SELECT status FROM masters WHERE phone = $1`, [phone]);
    if (ex.rowCount) {
      return reply.code(409).send({
        ok: false,
        error: ex.rows[0].status === "invited"
          ? "этому номеру выслано персональное приглашение — откройте его ссылку"
          : "этот номер уже зарегистрирован — войдите по телефону и паролю",
      });
    }
    const ins = await q(
      `INSERT INTO masters (phone, name, password_hash, status, last_seen_at, ref_code)
       VALUES ($1,$2,$3,'active', now(), $4) RETURNING id`,
      [phone, name, await hashPassword(password), await newRefCode()],
    );
    const mid = Number(ins.rows[0].id);
    await setCategories(mid, cats);
    ownerEvent("master_registered",
      `🆕 <b>Новый мастер зарегистрировался</b>\n${esc(name)}, +${phone} (id ${mid})\nНаправления: ${esc(cats.map(categoryLabel).join(", "))}`,
      { master_id: mid });
    const sess = await createSession("master", mid, req);
    setSidCookie(reply, sess.token, sess.expires);
    return { ok: true };
  });

  app.post("/api/master/password-recovery", { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } }, async (req, reply) => {
    const phone = normPhone(clean(req.body?.phone, 32));
    if (!/^7\d{10}$/.test(phone))
      return reply.code(400).send({ ok: false, error: "Укажите номер телефона, указанный при регистрации" });
    if (messengerMode() === "off")
      return reply.code(503).send({ ok: false, error: "Восстановление через мессенджеры временно недоступно. Запросите ссылку у администратора." });
    await enqueueMasterPasswordRecovery(phone);
    return reply.code(202).send({ ok: true });
  });

  // Установка нового пароля по одноразовой ссылке администратора или из мессенджера.
  app.post("/api/master/reset-password", RL_LOGIN, async (req, reply) => {
    const { reset_token: token, password } = req.body || {};
    if (!validNewPassword(password)) return reply.code(400).send({ ok: false, error: NEW_PASSWORD_ERROR });
    const badLink = { ok: false, error: "Ссылка недействительна или истекла. Запросите новую на экране входа." };
    if (typeof token !== "string" || !/^(?:[a-f0-9]{36}|[a-f0-9]{64})$/.test(token)) return reply.code(400).send(badLink);
    const r = await q(
      `WITH changed AS (
         UPDATE masters SET password_hash = $2, reset_token = NULL, last_seen_at = now(),
                            password_recovery_hash = NULL, password_recovery_expires_at = NULL,
                            password_recovery_requested_at = NULL
          WHERE status = 'active' AND (reset_token = $1 OR
            (password_recovery_hash = $3 AND password_recovery_expires_at > now()))
         RETURNING id
       ), signed_out AS (
         DELETE FROM sessions s USING changed c WHERE s.user_type = 'master' AND s.user_id = c.id
       )
       SELECT id FROM changed`,
      [token.length === 36 ? token : null, await hashPassword(password), token.length === 64 ? hashRecoveryToken(token) : null],
    );
    if (!r.rowCount) return reply.code(400).send(badLink);
    const mid = Number(r.rows[0].id);
    const sess = await createSession("master", mid, req);
    setSidCookie(reply, sess.token, sess.expires);
    return { ok: true };
  });

  app.put("/api/master/password", { ...RL_LOGIN, preHandler: requireMaster }, async (req, reply) => {
    const password = req.body?.password;
    if (!validNewPassword(password)) return reply.code(400).send({ ok: false, error: NEW_PASSWORD_ERROR });
    const r = await q(
      `WITH account AS MATERIALIZED (
         SELECT m.id, m.password_hash FROM masters m JOIN sessions s ON s.user_id = m.id
          WHERE m.id = $1 AND s.user_type = 'master' AND s.token = $2 AND s.expires_at > now()
       ), changed AS (
         UPDATE masters m SET password_hash = $3, reset_token = NULL,
                              password_recovery_hash = NULL, password_recovery_expires_at = NULL,
                              password_recovery_requested_at = NULL
           FROM account a WHERE m.id = a.id AND m.status = 'active' AND m.password_hash = a.password_hash
         RETURNING m.id
       ), signed_out AS (
         DELETE FROM sessions s USING changed c
          WHERE s.user_type = 'master' AND s.user_id = c.id AND s.token <> $2
       )
       SELECT id FROM changed`,
      [req.user.userId, req.user.token, await hashPassword(password)],
    );
    if (!r.rowCount)
      return reply.code(409).send({ ok: false, error: "Не удалось сменить пароль. Войдите в кабинет заново." });
    return { ok: true };
  });

  app.post("/api/master/login", RL_LOGIN, async (req, reply) => {
    const b = req.body || {};
    const phone = normPhone(clean(b.phone, 24));
    const password = String(b.password || "");
    const r = await q(`SELECT id, password_hash, status FROM masters WHERE phone = $1`, [phone]);
    if (!r.rowCount || !r.rows[0].password_hash)
      return reply.code(401).send({ ok: false, error: "неверный телефон или пароль" });
    const m = r.rows[0];
    if (m.status === "invited")
      return reply.code(403).send({ ok: false, error: "активируйте аккаунт по ссылке-приглашению" });
    if (m.status === "suspended")
      return reply.code(403).send({ ok: false, error: "аккаунт заблокирован" });
    if (!(await verifyPassword(password, m.password_hash)))
      return reply.code(401).send({ ok: false, error: "неверный телефон или пароль" });

    await q(`UPDATE masters SET last_seen_at = now() WHERE id = $1`, [m.id]);
    const sess = await createSession("master", Number(m.id), req);
    setSidCookie(reply, sess.token, sess.expires);
    return { ok: true };
  });

  app.post("/api/master/logout", async (req, reply) => {
    await destroySession(req.cookies?.[SID_COOKIE]);
    clearSidCookie(reply);
    return { ok: true };
  });

  // ============ МАСТЕР: профиль ============
  app.get("/api/master/me", { preHandler: requireMaster }, async (req, reply) => {
    const p = await mePayload(req.user.userId, req);
    if (!p) return reply.code(404).send({ ok: false });
    return p;
  });

  app.put("/api/master/profile", { preHandler: requireMaster }, async (req, reply) => {
    const b = req.body || {};
    const id = req.user.userId;
    const name = clean(b.name, 120);
    const about = clean(b.about, 1000);
    const experience_years = toInt(b.experience_years, 70);
    const zones = Array.isArray(b.zones) ? b.zones.map((z) => clean(z, 60)).filter(Boolean).slice(0, 25) : null;
    const has_tools = b.has_tools == null ? null : !!b.has_tools;
    const has_car = b.has_car == null ? null : !!b.has_car;
    const self_employed = ["none", "self_employed", "ie"].includes(b.self_employed) ? b.self_employed : null;
    const cats = Array.isArray(b.categories) ? await validCategories(b.categories) : null;
    if (cats && !cats.length) return reply.code(400).send({ ok: false, error: NEED_CAT });

    await q(
      `UPDATE masters SET
         name = CASE WHEN $2 <> '' THEN $2 ELSE name END,
         about = $3,
         experience_years = COALESCE($4, experience_years),
         zones = COALESCE($5, zones),
         has_tools = COALESCE($6, has_tools),
         has_car = COALESCE($7, has_car),
         self_employed = COALESCE($8, self_employed)
       WHERE id = $1`,
      [id, name, about || null, experience_years, zones, has_tools, has_car, self_employed],
    );

    if (cats) await setCategories(id, cats);
    return await mePayload(id, req);
  });

  app.post("/api/master/photo", { preHandler: requireMaster }, async (req, reply) => {
    if (!req.isMultipart()) return reply.code(400).send({ ok: false });
    const files = await saveFiles(req, {
      field: "photo", dir: PUB_DIR, urlPrefix: "/uploads/pub/", accept: "image", max: 1, prefix: `m${req.user.userId}av`,
    });
    if (!files.length) return reply.code(400).send({ ok: false, error: "нет файла" });
    await q(`UPDATE masters SET photo_url = $1 WHERE id = $2`, [files[0].url, req.user.userId]);
    await q(`INSERT INTO media (owner_type, owner_id, kind, url, mime, bytes) VALUES ('master',$1,'avatar',$2,$3,$4)`,
      [req.user.userId, files[0].url, files[0].mime, files[0].bytes]).catch(() => {});
    return { ok: true, photo_url: files[0].url };
  });

  app.post("/api/master/portfolio", { preHandler: requireMaster }, async (req, reply) => {
    if (!req.isMultipart()) return reply.code(400).send({ ok: false });
    const files = await saveFiles(req, {
      field: "photos", dir: PUB_DIR, urlPrefix: "/uploads/pub/", accept: "image", max: 12, prefix: `m${req.user.userId}pf`,
    });
    for (const f of files) {
      await q(`INSERT INTO portfolio_items (master_id, photo_url) VALUES ($1,$2)`, [req.user.userId, f.url]);
      await q(`INSERT INTO media (owner_type, owner_id, kind, url, mime, bytes) VALUES ('master',$1,'portfolio',$2,$3,$4)`,
        [req.user.userId, f.url, f.mime, f.bytes]).catch(() => {});
    }
    return { ok: true, added: files.length };
  });

  app.delete("/api/master/portfolio/:pid", { preHandler: requireMaster }, async (req, reply) => {
    const pid = Number(req.params.pid);
    if (!Number.isInteger(pid)) return reply.code(400).send({ ok: false });
    await q(`DELETE FROM portfolio_items WHERE id = $1 AND master_id = $2`, [pid, req.user.userId]);
    return { ok: true };
  });

  app.post("/api/master/documents", { preHandler: requireMaster }, async (req, reply) => {
    if (!req.isMultipart()) return reply.code(400).send({ ok: false });
    const files = await saveFiles(req, {
      field: "docs", dir: DOC_DIR, urlPrefix: "/uploads/docs/", accept: "imagepdf", max: 6, prefix: `m${req.user.userId}doc`,
    });
    for (const f of files) {
      await q(`INSERT INTO master_documents (master_id, kind, file_url, status) VALUES ($1,'document',$2,'pending')`,
        [req.user.userId, f.url]);
    }
    return { ok: true, added: files.length };
  });

  // ============ МАСТЕР: лента заявок ============
  app.get("/api/master/feed", { preHandler: requireMaster }, async (req) => {
    const id = req.user.userId;
    const m = (await q(`SELECT status, zones FROM masters WHERE id = $1`, [id])).rows[0];
    if (!m || m.status !== "active") return { ok: true, orders: [], note: "аккаунт неактивен" };
    // Мастер видит только заявки своих направлений (master_categories) — те же условия, что у
    // пуша (server.js: queueNewOrderPush) и WhatsApp/MAX (messenger.js: enqueueNewOrderMasters).

    const limit = Math.min(50, Math.max(1, toInt(req.query?.limit, 50) || 30));
    const offset = Math.max(0, toInt(req.query?.offset, 100000) || 0);
    const zones = m.zones || [];

    const r = await q(
      `SELECT o.id, o.district, o.address, o.addons, o.category,
              to_char(o.preferred_date, 'YYYY-MM-DD') AS preferred_date,
              o.preferred_time, o.budget_rub, o.comment, o.items,
              COALESCE(jsonb_array_length(o.photos), 0) AS photos_count,
              mo.price_rub AS mo_price, mo.note AS mo_note, mo.status AS mo_status,
              mo.can_start_at AS mo_start, mo.price_changed_at IS NOT NULL AS price_locked,
              (SELECT coalesce(json_agg(json_build_object(
                 'price_rub', f.price_rub, 'can_start_at', f.can_start_at
               ) ORDER BY f.price_rub, f.can_start_at), '[]'::json)
               FROM offers f WHERE f.order_id=o.id AND f.master_id<>$1 AND f.status='active') AS other_offers
         FROM orders o
         LEFT JOIN offers mo ON mo.order_id = o.id AND mo.master_id = $1
        WHERE o.status = 'open'
          AND (
            -- тестовая заявка («тест»/«test» в имени, см. util.js isTestName) — только мастеру,
            -- чей телефон указан в заявке; остальные мастера её не видят
            (COALESCE(o.name, '') ~* '(тест|test)'
              AND EXISTS (SELECT 1 FROM clients c JOIN masters mm ON mm.id = $1
                           WHERE c.id = o.client_id AND c.phone = mm.phone))
            OR (COALESCE(o.name, '') !~* '(тест|test)'
              AND o.category IN (SELECT mc.category FROM master_categories mc WHERE mc.master_id = $1)
              AND (cardinality($2::text[]) = 0 OR o.district IS NULL OR o.district = ANY($2)))
          )
        ORDER BY o.created_at DESC
        LIMIT $3 OFFSET $4`,
      [id, zones, limit, offset],
    );
    return {
      ok: true,
      orders: r.rows.map((o) => ({
        id: Number(o.id),
        category: o.category,
        category_label: categoryLabel(o.category),
        district: o.district,
        address: o.address,
        preferred_date: o.preferred_date,
        preferred_time: o.preferred_time,
        budget_rub: o.budget_rub,
        comment: o.comment,
        items: itemsShort(o.items),
        addons: addonsShort(o.addons),
        photos_count: o.photos_count,
        photos: photoUrls(o.id, o.photos_count),
        other_offers: o.other_offers,
        locked_price_rub: o.price_locked ? o.mo_price : null,
        previous_price_rub: o.mo_price,
        my_offer: o.mo_price != null && o.mo_status === "active"
          ? { price_rub: o.mo_price, note: o.mo_note, can_start_at: o.mo_start } : null,
      })),
    };
  });

  // карточка заказа (имя/телефон — только назначенному; адрес виден всем — решение владельца 2026-09-23)
  app.get("/api/master/orders/:id", { preHandler: requireMaster }, async (req, reply) => {
    const oid = Number(req.params.id);
    if (!Number.isInteger(oid)) return reply.code(400).send({ ok: false });
    const o = (await q(`SELECT * FROM orders WHERE id = $1`, [oid])).rows[0];
    if (!o) return reply.code(404).send({ ok: false });
    const mine = Number(o.assigned_master_id) === req.user.userId;
    const base = {
      id: Number(o.id), status: o.status, district: o.district, address: o.address,
      category: o.category, category_label: categoryLabel(o.category),
      preferred_date: o.preferred_date ? String(o.preferred_date).slice(0, 10) : null,
      preferred_time: o.preferred_time, budget_rub: o.budget_rub,
      calc_low: o.calc_low, calc_high: o.calc_high,
      items: itemsShort(o.items), addons: o.addons, comment: o.comment,
      photos_count: Array.isArray(o.photos) ? o.photos.length : 0,
      photos: photoUrls(o.id, Array.isArray(o.photos) ? o.photos.length : 0),
      contact_revealed: mine,
    };
    if (mine) { base.name = o.name; base.phone = o.phone; }
    const myOffer = (await q(
      `SELECT id, price_rub, can_start_at, note, status, price_changed_at FROM offers WHERE order_id = $1 AND master_id = $2`,
      [oid, req.user.userId],
    )).rows[0] || null;
    return { ok: true, order: base, my_offer: myOffer };
  });

  // Фото клиента к заявке. Файл отдаём только активному мастеру, который вправе видеть заявку:
  // она в поиске (open), либо назначена ему, либо он на неё откликался. Имя файла берём из БД по
  // номеру фото, а не из запроса — подсунуть чужой путь нельзя.
  app.get("/api/master/orders/:id/photos/:n", { preHandler: requireMaster }, async (req, reply) => {
    const oid = Number(req.params.id);
    const n = Number(req.params.n);
    if (!Number.isInteger(oid) || !Number.isInteger(n) || n < 0) return reply.code(400).send();
    const me = req.user.userId;
    const m = (await q(`SELECT status FROM masters WHERE id = $1`, [me])).rows[0];
    if (!m || m.status !== "active") return reply.code(403).send();
    const o = (await q(
      `SELECT o.status, o.assigned_master_id, o.photos,
              EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.master_id = $2) AS offered
         FROM orders o WHERE o.id = $1`,
      [oid, me],
    )).rows[0];
    if (!o) return reply.code(404).send();
    const allowed = o.status === "open" || Number(o.assigned_master_id) === me || o.offered;
    if (!allowed) return reply.code(404).send();
    const photos = Array.isArray(o.photos) ? o.photos : [];
    const name = typeof photos[n] === "string" ? photos[n].split("/").pop() : "";
    if (!/^lead_[A-Za-z0-9_.-]+$/.test(name) || name.includes("..")) return reply.code(404).send();
    reply.header("Cache-Control", "private, max-age=3600");
    return reply.sendFile(name, UPLOAD_DIR);
  });

  // ============ МАСТЕР: отклик ============
  app.post("/api/master/orders/:id/offer", { preHandler: requireMaster }, async (req, reply) => {
    const oid = Number(req.params.id);
    const b = req.body || {};
    const price = toInt(b.price_rub);
    if (!Number.isInteger(oid) || !price || price < 100 || Number(b.price_rub) !== price)
      return reply.code(400).send({ ok: false, error: "укажите цену" });
    const note = clean(b.note, 300) || null;
    let can_start_at = null;
    if (b.can_start_at) {
      const raw = String(b.can_start_at);
      const d = new Date(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(raw) ? raw + "+09:00" : raw);
      if (isNaN(d)) return reply.code(400).send({ ok: false, error: "Проверьте время выезда" });
      can_start_at = d.toISOString();
    }
    const o = (await q(`SELECT id, status, client_id, category FROM orders WHERE id = $1`, [oid])).rows[0];
    if (!o) return reply.code(404).send({ ok: false });
    if (o.status !== "open") return reply.code(409).send({ ok: false, error: "заказ уже не принимает отклики" });
    const catOk = await q(`SELECT 1 FROM master_categories WHERE master_id = $1 AND category = $2`, [req.user.userId, o.category]);
    if (!catOk.rowCount)
      return reply.code(403).send({ ok: false, error: `заявка из направления «${categoryLabel(o.category)}» — отметьте его в анкете` });

    const r = await q(
      `INSERT INTO offers (order_id, master_id, price_rub, can_start_at, note, status)
       SELECT id,$2,$3,$4,$5,'active' FROM
         (SELECT id FROM orders WHERE id=$1 AND status='open' FOR UPDATE) available
       ON CONFLICT (order_id, master_id) DO UPDATE
         SET price_rub = EXCLUDED.price_rub, can_start_at = EXCLUDED.can_start_at,
             note = EXCLUDED.note, status = 'active',
             price_changed_at = CASE WHEN offers.price_rub <> EXCLUDED.price_rub THEN now()
                                     ELSE offers.price_changed_at END
       WHERE offers.price_changed_at IS NULL OR offers.price_rub = EXCLUDED.price_rub
       RETURNING *, (xmax = 0) AS inserted`,
      [oid, req.user.userId, price, can_start_at, note],
    );
    if (!r.rowCount) {
      const open = await q("SELECT 1 FROM orders WHERE id=$1 AND status='open'", [oid]);
      return reply.code(409).send({ ok: false, error: open.rowCount
        ? "Цена уже менялась. Обновите заявку. Время и комментарий можно редактировать."
        : "Заказ уже не принимает отклики" });
    }
    await q(`INSERT INTO deal_events (order_id, actor_type, actor_id, note) VALUES ($1,'master',$2,$3)`,
      [oid, req.user.userId, `отклик: ${price} ₽`]);
    await q(
      `INSERT INTO notifications (channel, recipient_type, recipient_id, template, payload)
       VALUES ('push','client',$1,'offer_received',jsonb_build_object('order_id',$2::bigint,'price',$3::int))`,
      [o.client_id, oid, price],
    ).catch((e) => app.log.error("notifications (offer_received): " + e.message));
    // ^ без ::bigint/::int Postgres не выводит тип параметра в jsonb_build_object — вставка падала молча
    // Клиенту в WhatsApp/MAX — только на новый отклик (правка цены тем же мастером клиента не дёргает)
    if (r.rows[0].inserted)
      enqueueOfferMessage(o.client_id, oid, r.rows[0].id, price)
        .catch((e) => app.log.error("notifications (messenger): " + e.message));
    (async () => {
      const [oc, mc] = await Promise.all([orderCtx(oid), masterCtx(req.user.userId)]);
      ownerEvent("offer_new",
        `💬 <b>${r.rows[0].inserted ? "Новый отклик" : "Отклик обновлён"}</b>: ${rub(price)}\n` +
        `Мастер: ${masterLine(mc)}\n${orderLine(oc)}\nОткликов на заявку: ${oc ? oc.offers_active : "—"}` +
        (note ? `\nКомментарий: ${esc(note)}` : ""),
        { order_id: oid, master_id: req.user.userId, price });
    })().catch(() => {});
    return { ok: true, offer: r.rows[0] };
  });

  app.delete("/api/master/orders/:id/offer", { preHandler: requireMaster }, async (req, reply) => {
    const oid = Number(req.params.id);
    if (!Number.isInteger(oid)) return reply.code(400).send({ ok: false });
    const w = await q(`UPDATE offers SET status='withdrawn' WHERE order_id=$1 AND master_id=$2 AND status='active'`,
      [oid, req.user.userId]);
    if (w.rowCount) {
      await q(`INSERT INTO deal_events (order_id, actor_type, actor_id, note) VALUES ($1,'master',$2,'отклик отозван')`,
        [oid, req.user.userId]).catch(() => {});
      (async () => {
        const [oc, mc] = await Promise.all([orderCtx(oid), masterCtx(req.user.userId)]);
        ownerEvent("offer_withdrawn", `↩️ <b>Отклик отозван</b>\nМастер: ${masterLine(mc)}\n${orderLine(oc)}`,
          { order_id: oid, master_id: req.user.userId });
      })().catch(() => {});
    }
    return { ok: true };
  });

  // ============ МАСТЕР: мои сделки ============
  app.get("/api/master/deals", { preHandler: requireMaster }, async (req) => {
    const r = await q(
      `SELECT id, status, agreed_price_rub, budget_rub, items, address, district, category,
              name AS client_name, phone AS client_phone, scheduled_at,
              COALESCE(commission_override_rub, commission_rub) AS commission_rub,
              COALESCE(jsonb_array_length(photos), 0) AS photos_count
         FROM orders
        WHERE assigned_master_id = $1 AND status IN ('assigned','agreed','en_route','working','done')
        ORDER BY (status = 'done'), created_at DESC`,
      [req.user.userId],
    );
    return {
      ok: true,
      deals: r.rows.map((d) => ({
        ...d, id: Number(d.id), category_label: categoryLabel(d.category),
        items: itemsShort(d.items), photos: photoUrls(d.id, d.photos_count),
      })),
    };
  });

  app.post("/api/master/deals/:id/status", { preHandler: requireMaster }, async (req, reply) => {
    const oid = Number(req.params.id);
    const want = clean(req.body?.status, 20);
    if (!Number.isSafeInteger(oid) || oid <= 0 || !["agreed", "done"].includes(want))
      return reply.code(400).send({ ok: false, error: "Выберите «Договорились» или «Выполнено»" });

    const masterId = req.user.userId;
    const o = (await q(`SELECT status, assigned_master_id FROM orders WHERE id = $1`, [oid])).rows[0];
    if (!o) return reply.code(404).send({ ok: false, error: "заявка не найдена" });
    if (Number(o.assigned_master_id) !== masterId)
      return reply.code(403).send({ ok: false, error: "не ваш заказ" });
    if (o.status === want) return { ok: true, status: want };
    const alreadyDone = want === "done" && o.status === "assigned" && req.body?.already_done === true;
    if (want === "agreed" ? o.status !== "assigned" : !alreadyDone && !COMPLETABLE.includes(o.status))
      return reply.code(409).send({ ok: false, error: "Сначала укажите условия договорённости" });

    let scheduledAt = null;
    let price = null;
    let note = null;
    if (want === "agreed" || alreadyDone) {
      const { visit_date: date, visit_time: time, price_rub: amount } = req.body;
      const day = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + "T00:00:00Z") : null;
      if (!day || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date || date.startsWith("0000")
          || typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
        return reply.code(400).send({ ok: false, error: alreadyDone ? "Укажите фактические дату и время работы" : "Укажите дату и время выезда" });
      if (!Number.isSafeInteger(amount) || amount < 300 || amount > 9_999_999)
        return reply.code(400).send({ ok: false, error: "Укажите итоговую сумму от 300 до 9 999 999 ₽" });

      scheduledAt = (await q(`SELECT ($1::date + $2::time) AT TIME ZONE 'Asia/Yakutsk' AS at`,[date,time])).rows[0].at;
      const currentMinute = Math.floor(Date.now() / 60_000) * 60_000;
      if (alreadyDone && scheduledAt.getTime() > currentMinute)
        return reply.code(400).send({ ok: false, error: "Укажите фактическое время работы. Оно должно быть в прошлом или сейчас." });
      if (!alreadyDone && scheduledAt.getTime() < currentMinute)
        return reply.code(400).send({ ok: false, error: "Укажите время выезда, которое ещё не прошло" });
      price = amount;
      note = `${alreadyDone ? "Работа выполнена" : "Выезд"} ${date} ${time}, итоговая сумма ${amount} ₽`;
    }

    const upd = await q(
      `WITH changed AS (
         UPDATE orders SET status = $3,
           scheduled_at = COALESCE($4::timestamptz, scheduled_at),
           agreed_price_rub = COALESCE($5::int, agreed_price_rub),
           commission_rub = CASE WHEN $5 IS NULL OR $5 = agreed_price_rub THEN commission_rub
             ELSE ROUND($5 * COALESCE(platform_pct_at_choice / 100,
                        commission_rub::numeric / NULLIF(agreed_price_rub, 0)))::int END,
           partner_commission_rub = CASE WHEN $5 IS NULL OR $5 = agreed_price_rub THEN partner_commission_rub
             ELSE ROUND($5 * COALESCE(partner_pct_at_choice / 100,
                        partner_commission_rub::numeric / NULLIF(agreed_price_rub, 0)))::int END,
           completed_at = CASE WHEN $3 = 'done' THEN COALESCE($4::timestamptz, now()) ELSE completed_at END,
           commission_due_at = CASE WHEN $3 = 'done' THEN COALESCE(commission_due_at, now()) ELSE commission_due_at END
         WHERE id = $1 AND assigned_master_id = $2 AND status = $6
         RETURNING id
       ), event AS (
         INSERT INTO deal_events (order_id, actor_type, actor_id, from_status, to_status, note)
         SELECT id, 'master', $2, $6, $3, $7 FROM changed
       ), tally AS (
         UPDATE masters SET orders_done = orders_done + 1
          WHERE id = $2 AND $3 = 'done' AND EXISTS (SELECT 1 FROM changed)
            AND NOT EXISTS (
              SELECT 1 FROM deal_events WHERE order_id = $1 AND actor_type = 'master'
                AND actor_id = $2 AND to_status = 'done'
            )
       )
       SELECT id FROM changed`,
      [oid, masterId, want, scheduledAt, price, o.status, note],
    );
    if (!upd.rowCount) return reply.code(409).send({ ok: false, error: "заказ уже изменён — обновите страницу" });
    (async () => {
      const [oc, mc] = await Promise.all([orderCtx(oid), masterCtx(req.user.userId)]);
      const title = want === "agreed" ? "🤝 Договорились с клиентом" : "🏁 Заказ выполнен";
      ownerEvent("deal_" + want,
        `<b>${title}</b>\nМастер: ${masterLine(mc)}\n${orderLine(oc)}` +
        (note ? "\n" + esc(note) : "") +
        (oc && oc.agreed_price_rub ? `\nСумма: ${rub(oc.agreed_price_rub)}, комиссия платформы: ${rub(oc.commission_rub)}` : ""),
        { order_id: oid, master_id: req.user.userId, status: want });
    })().catch(() => {});
    return { ok: true, status: want };
  });
}
