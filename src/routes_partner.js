// Эндпоинты партнёра (/api/partner/*) + QR (/qr/:code.png) + учёт переходов ?ref=
// + создание аккаунтов партнёров админом (открытой регистрации нет).
// Клиент партнёра (p.html + p.js) — зона дизайн-Claude. Контракт полей — как в public/js/p.js.
import QRCode from "qrcode";
import { q } from "./db.js";
import { clean, toInt, normPhone, newToken, PHONE_RE } from "./util.js";
import { categoryLabel } from "./pricing.js";
import {
  hashPassword, verifyPassword, createSession, destroySession,
  setSidCookie, clearSidCookie, readSession, SID_COOKIE,
} from "./auth.js";

const RL_LOGIN = { config: { rateLimit: { max: 10, timeWindow: "5 minutes" } } };
const TIERS = ["base", "silver", "gold"];
const PARTNER_ORDER_STATUSES = {
  active: ["open", "assigned", "agreed", "en_route", "working"],
  done: ["done"],
  expired: ["expired"],
  cancelled: ["cancelled"],
};
export const QR_VISIT_COOKIE = "partner_qr";
const DEMO_CODE = "demo"; // демо-кабинет: вход по ссылке ?ref=demo, вывод отключён (tools/demo_seed.mjs)

// Публичный адрес сайта: из PUBLIC_BASE_URL или по заголовкам запроса (trustProxy включён).
const PUBLIC_BASE = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
const baseUrl = (req) => PUBLIC_BASE || `${req.protocol}://${req.headers.host}`;
// Короткая ссылка /r/<code> — легче набрать руками (без «?ref=»), чем сканировать QR, одно и то же
// для обоих случаев: /r/:code ниже редиректит на /?ref=<code>, где её подхватывает обычный учёт переходов.
// Если у точки есть свой домен (custom_domain) — nginx сам редиректит его на /?ref=<code>,
// и показываем в кабинете именно его: это адрес для печати и ручного набора.
const refLink = (req, code, customDomain) => customDomain ? `https://${customDomain}` : `${baseUrl(req)}/r/${code}`;
// Адрес, зашитый в QR: тот же переход + код qr_token (в печатном тексте его нет). У своего домена
// nginx превращает https://<домен>/<код> в /?ref=<code>&qr=<код>. Верный код = сканирование QR.
const qrLink = (req, code, customDomain, token) =>
  !token ? refLink(req, code, customDomain)
    : customDomain ? `https://${customDomain}/${token}` : `${baseUrl(req)}/?ref=${code}&qr=${token}`;
// Картинка QR с кодом отдаётся только по ссылке с ?k=<код> (её знают кабинет партнёра и админка);
// без k — QR на обычный адрес, чтобы код нельзя было вытащить, просто угадав /qr/<code>.png.
const qrUrl = (code, token) => `/qr/${code}.png` + (token ? `?k=${token}` : "");

const CODE_RE = /[^a-z0-9_-]/g;
const normCode = (s) => clean(s, 40).toLowerCase().replace(CODE_RE, "");

// Новый домен с валидным SSL тут же находят сканеры через публичные логи Certificate Transparency
// (проверено: один TLM-Audit-Scanner дал ~6000 «переходов» за 14 минут сразу после выпуска
// сертификата) — такие заходы не считаем кликами и не ставим cookie атрибуции.
const BOT_UA_RE = /bot|crawl|spider|scan|slurp|wget|curl|python|aiohttp|okhttp|libwww|winhttp|httpclient|scrapy|node-fetch|axios|go-http-client|headless|phantom|validator|checker|zgrab|measurement|read-aloud|\+https?:\/\//i;
const isBotUA = (ua) => !ua || BOT_UA_RE.test(ua) || /^https?:\/\//i.test(ua);
// QR-код сканируют только с телефона — ни один человек не делает этого с ноутбука/десктопа.
// Требуем мобильный UA: отсекает весь десктопный ботовый трафик, даже если он выглядит
// как настоящий браузер (поддельный Chrome на Windows и т.п. — самое частое, что мы видели).
const COUNT_ADDRESS_VISITS = false;
const MOBILE_UA_RE =/Mobi|Android|iPhone|iPad|iPod|Windows Phone/i;
const isMobileUA = (ua) => MOBILE_UA_RE.test(ua);

// Заголовок заказа для списка партнёра — из позиций заявки (у orders нет поля title).
function orderTitle(items, id) {
  const names = Array.isArray(items) ? items.map((i) => i && i.nm).filter(Boolean) : [];
  if (!names.length) return "Заявка №" + id;
  const head = names.slice(0, 3).join(", ");
  return names.length > 3 ? head + "…" : head;
}

// Группа кодов одного партнёра: сам код (если он «главный», parent_code IS NULL) или код
// его главного партнёра + все остальные точки продаж того же главного. Один логин (у точек
// phone/password_hash нет) и общий баланс/выплаты на всю группу; клики/заказы при этом остаются
// помеченными СВОИМ кодом точки — так считается разбивка «сколько заявок с какой точки».
async function groupCodes(code) {
  const r = await q(`SELECT COALESCE(parent_code, code) AS root FROM partners WHERE code = $1`, [code]);
  if (!r.rowCount) return [code];
  const root = r.rows[0].root;
  const g = await q(`SELECT code FROM partners WHERE code = $1 OR parent_code = $1`, [root]);
  return g.rows.map((x) => x.code);
}

// Сводка кабинета. Деньги считаем «на лету» из orders + partner_payouts,
// чтобы не зависеть от отдельного шага начисления:
//   заработано  = Σ partner_commission_rub по выполненным заказам по ВСЕЙ группе точек
//   в работе   = заказы с назначенным мастером и ожидаемая комиссия по ним
//   баланс      = заработано − выплачено(paid) − уже запрошено(requested)
async function partnerMe(p, req) {
  const codes = await groupCodes(p.code);
  const s = (await q(
    `SELECT
       (SELECT COUNT(*)::int FROM partner_clicks WHERE partner_code = ANY($1)) AS clicks,
       (SELECT COUNT(*)::int FROM partner_clicks WHERE partner_code = ANY($1) AND via_qr) AS scans,
       stats.*,
       (SELECT COALESCE(SUM(amount_rub),0)::int FROM partner_payouts
          WHERE partner_code = ANY($1) AND status = 'paid') AS paid_rub,
       (SELECT COALESCE(SUM(amount_rub),0)::int FROM partner_payouts
          WHERE partner_code = ANY($1) AND status = 'requested') AS pending_rub
       FROM (
         SELECT COUNT(*)::int AS orders_count,
                (COUNT(*) FILTER (WHERE status = 'done'))::int AS done_count,
                COALESCE(SUM(partner_commission_rub) FILTER (WHERE status = 'done'), 0)::int AS total_earned_rub,
                (COUNT(*) FILTER (WHERE in_work))::int AS in_work_count,
                COALESCE(SUM(partner_commission_rub) FILTER (WHERE in_work), 0) AS in_work_commission_rub
           FROM (
             SELECT status, partner_commission_rub, status IN ('assigned','agreed','en_route','working') AS in_work
               FROM orders WHERE ref = ANY($1) AND status <> 'duplicate'
           ) partner_orders
       ) stats`,
    [codes],
  )).rows[0];

  const balance = Math.max(0, s.total_earned_rub - s.paid_rub - s.pending_rub);

  let locations = null;
  if (codes.length > 1) {
    const loc = (await q(
      `SELECT p2.code, p2.title, p2.custom_domain, p2.qr_token,
              (SELECT COUNT(*)::int FROM partner_clicks WHERE partner_code = p2.code) AS clicks,
              (SELECT COUNT(*)::int FROM partner_clicks WHERE partner_code = p2.code AND via_qr) AS scans,
              (SELECT COUNT(*)::int FROM orders WHERE ref = p2.code AND status <> 'duplicate') AS orders_count,
              (SELECT COUNT(*)::int FROM orders WHERE ref = p2.code AND status = 'done') AS done_count
         FROM partners p2 WHERE p2.code = ANY($1) ORDER BY p2.id`,
      [codes],
    )).rows;
    locations = loc.map(({ custom_domain, qr_token, ...l }) => ({
      ...l, ref_link: refLink(req, l.code, custom_domain), qr_url: qrUrl(l.code, qr_token),
    }));
  }

  return {
    title: p.title,
    tier: TIERS.includes(p.tier) ? p.tier : "base",
    commission_pct: Number(p.commission_pct),
    clicks: s.clicks,
    scans: s.scans,
    orders_count: s.orders_count,
    done_count: s.done_count,
    in_work_count: s.in_work_count,
    in_work_commission_rub: Number(s.in_work_commission_rub),
    total_earned_rub: s.total_earned_rub,
    balance_rub: balance,
    ref_link: refLink(req, p.code, p.custom_domain),
    qr_url: qrUrl(p.code, p.qr_token),
    locations,
  };
}

// Транслит для автогенерации code из названия магазина.
const TR = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i",
  й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t",
  у: "u", ф: "f", х: "h", ц: "c", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "",
  э: "e", ю: "yu", я: "ya",
};
const slug = (s) =>
  String(s).toLowerCase().split("").map((c) => (c in TR ? TR[c] : c)).join("")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "partner";

async function uniqueCode(title) {
  const base = slug(title);
  for (let i = 0; i < 50; i++) {
    const cand = i === 0 ? base : `${base}-${i + 1}`;
    if (!(await q(`SELECT 1 FROM partners WHERE code = $1`, [cand])).rowCount) return cand;
  }
  return `${base}-${Date.now().toString(36)}`;
}

export default function registerPartnerRoutes(app) {
  // preHandler: требует сессию партнёра, кладёт активную запись в req.partner.
  async function requirePartner(req, reply) {
    const sess = await readSession(req);
    if (!sess || sess.userType !== "partner")
      return reply.code(401).send({ ok: false, error: "нужен вход" });
    const p = (await q(`SELECT * FROM partners WHERE id = $1`, [sess.userId])).rows[0];
    if (!p || !p.active)
      return reply.code(401).send({ ok: false, error: "аккаунт недоступен" });
    req.partner = p;
  }

  // ============ Учёт переходов по ?ref=<code> ============
  // Ставим cookie `ref` (атрибуция при оформлении заявки) и пишем строку в partner_clicks.
  // Один переход на сессию: если cookie уже равен этому code — не считаем повторно.
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "GET") return;
    const ref = normCode(String(req.query?.ref || ""));
    // Демо-партнёр (для презентаций магазинам): ?ref=demo ведёт не в калькулятор, а сразу
    // в его кабинет /p без пароля. Переход не считаем, cookie ref не ставим — демо-цифры не меняются,
    // и случайная заявка по демо-ссылке к мастерам не уйдёт.
    if (ref === DEMO_CODE) {
      const p = (await q(`SELECT id FROM partners WHERE code = $1 AND active`, [DEMO_CODE])).rows[0];
      if (!p) return;
      const sess = await readSession(req);
      if (!sess || sess.userType !== "partner" || sess.userId !== Number(p.id)) {
        const ns = await createSession("partner", Number(p.id), req);
        setSidCookie(reply, ns.token, ns.expires);
      }
      return reply.redirect("/p", 302);
    }
    if (!ref) return;
    const hasCookie = req.cookies?.ref === ref;
    const qr = String(req.query?.qr || "").slice(0, 40);
    if (hasCookie && !qr) return;
    const ua = String(req.headers["user-agent"] || "");
    if (isBotUA(ua)) return;
    const p = (await q(`SELECT qr_token FROM partners WHERE code = $1 AND active`, [ref])).rows[0];
    if (!p) return;
    const cookieOpts = {
      path: "/",
      httpOnly: false,
      sameSite: "lax",
      maxAge: 60 * 60 * 24 * 180,
      secure: process.env.COOKIE_SECURE === "1",
    };
    // Cookie ставим живым посетителям (боты отсеяны выше) независимо от устройства — переход мог
    // быть и не сканированием QR, но если по нему оформят заказ, комиссия партнёру должна уйти.
    if (!hasCookie) reply.setCookie("ref", ref, cookieOpts);
    const ip = req.ip || null;
    const row = [
      ref, ip, ua.slice(0, 300) || null,
      // код из адреса в журнал не пишем
      String(req.raw?.url || req.url || "").replace(/([?&]qr=)[^&]*/, "$1*").slice(0, 200),
    ];
    const INS = `INSERT INTO partner_clicks (partner_code, ip, user_agent, landing_path, via_qr, qr_visit_token)
                 VALUES ($1,$2,$3,$4,$5,$6)`;
    // Валидный код из QR считаем один раз на браузер (cookie qrs).
    if (qr && p.qr_token && qr === p.qr_token) {
      if (req.cookies?.qrs === ref) return;
      const visitToken = newToken();
      try {
        await q(INS, [...row, true, visitToken]);
        reply.setCookie("qrs", ref, cookieOpts);
        reply.setCookie(QR_VISIT_COOKIE, visitToken, { ...cookieOpts, httpOnly: true });
      } catch (error) {
        req.log.warn({ code: error.code }, "не удалось учесть скан партнёрского QR");
      }
      return;
    }
    if (hasCookie) return;
    // Заход без кода (набрали адрес руками, перешли по ссылке — или бот): пока не считаем — боты
    // залетают по логам сертификатов. Включить обратно: COUNT_ADDRESS_VISITS = true.
    if (!COUNT_ADDRESS_VISITS) return;
    if (!isMobileUA(ua)) return;
    (async () => {
      if (ip) {
        const dup = await q(
          `SELECT 1 FROM partner_clicks WHERE partner_code = $1 AND ip = $2 AND NOT via_qr AND at > now() - interval '24 hours' LIMIT 1`,
          [ref, ip],
        );
        if (dup.rowCount) return;
      }
      await q(INS, [...row, false, null]);
    })().catch(() => {});
  });

  // Короткая ссылка для ручного набора (бабушки/дедушки не сканируют QR, набирают сами) —
  // /r/<code> → редирект на /?ref=<code>, дальше как обычно (cookie + partner_clicks).
  app.get("/r/:code", async (req, reply) => {
    const code = normCode(req.params.code);
    if (!code) return reply.code(404).send();
    const ok = await q(`SELECT 1 FROM partners WHERE code = $1 AND active`, [code]);
    if (!ok.rowCount) return reply.code(404).send();
    return reply.redirect(`/?ref=${code}`, 302);
  });

  // ============ QR со ссылкой ?ref=<code> ============
  app.get("/qr/:code.png", async (req, reply) => {
    const code = normCode(req.params.code);
    if (!code) return reply.code(404).send();
    const ok = await q(`SELECT custom_domain, qr_token FROM partners WHERE code = $1 AND active`, [code]);
    if (!ok.rowCount) return reply.code(404).send();
    const { custom_domain, qr_token } = ok.rows[0];
    const withCode = !!qr_token && String(req.query?.k || "") === qr_token;
    const link = withCode ? qrLink(req, code, custom_domain, qr_token) : refLink(req, code, custom_domain);
    const png = await QRCode.toBuffer(link, {
      type: "png",
      width: 512,
      margin: 1,
      errorCorrectionLevel: "M",
      color: { dark: "#1b3a5b", light: "#ffffff" },
    });
    return reply
      .type("image/png")
      .header("Cache-Control", "public, max-age=86400")
      .send(png);
  });

  // ============ АДМИН: создать / список партнёров, разрешить выплату ============
  app.post("/api/admin/partners", { onRequest: app.basicAuth }, async (req, reply) => {
    const b = req.body || {};
    const title = clean(b.title, 120);
    const phoneRaw = clean(b.phone, 24);
    const password = String(b.password || "");
    const tier = TIERS.includes(b.tier) ? b.tier : "base";
    const commissionPct = b.commission_pct != null && b.commission_pct !== ""
      ? Number(b.commission_pct) : null;
    let code = normCode(b.code);

    if (title.length < 2) return reply.code(400).send({ ok: false, error: "укажите название" });
    if (!PHONE_RE.test(phoneRaw)) return reply.code(400).send({ ok: false, error: "проверьте телефон" });
    const phone = normPhone(phoneRaw);
    if (phone.length < 10) return reply.code(400).send({ ok: false, error: "проверьте телефон" });
    if (password.length < 6) return reply.code(400).send({ ok: false, error: "пароль от 6 символов" });
    if (commissionPct != null && (!Number.isFinite(commissionPct) || commissionPct < 0 || commissionPct > 100))
      return reply.code(400).send({ ok: false, error: "комиссия 0–100" });

    if (code) {
      if ((await q(`SELECT 1 FROM partners WHERE code = $1`, [code])).rowCount)
        return reply.code(409).send({ ok: false, error: "code занят" });
    } else {
      code = await uniqueCode(title);
    }
    if ((await q(`SELECT 1 FROM partners WHERE phone = $1`, [phone])).rowCount)
      return reply.code(409).send({ ok: false, error: "партнёр с таким телефоном уже есть" });

    const ins = await q(
      `INSERT INTO partners (code, title, phone, password_hash, tier, active, commission_pct, qr_token)
       VALUES ($1,$2,$3,$4,$5,true, COALESCE($6, 5.0), $7)
       RETURNING code, id, tier, commission_pct, qr_token`,
      [code, title, phone, await hashPassword(password), tier, commissionPct, newToken(5)],
    );
    const row = ins.rows[0];
    return {
      ok: true,
      code: row.code,
      id: Number(row.id),
      tier: row.tier,
      commission_pct: Number(row.commission_pct),
      ref_link: refLink(req, row.code),
      qr_url: qrUrl(row.code, row.qr_token),
      login_url: "/p",
    };
  });

  // Добавить ещё одну точку продаж тому же партнёру (своя ref-ссылка/QR для статистики по точке,
  // вход/баланс/выплаты — общие с главным кодом). Нельзя добавить точку к точке — только к главному.
  app.post("/api/admin/partners/:code/locations", { onRequest: app.basicAuth }, async (req, reply) => {
    const parentCode = normCode(req.params.code);
    const parent = (await q(`SELECT code, parent_code FROM partners WHERE code = $1`, [parentCode])).rows[0];
    if (!parent) return reply.code(404).send({ ok: false, error: "партнёр не найден" });
    if (parent.parent_code)
      return reply.code(400).send({ ok: false, error: "это уже точка продаж — добавьте новую точку главному партнёру" });
    const b = req.body || {};
    const title = clean(b.title, 120);
    if (title.length < 2) return reply.code(400).send({ ok: false, error: "укажите название точки" });
    let code = normCode(b.code);
    if (code) {
      if ((await q(`SELECT 1 FROM partners WHERE code = $1`, [code])).rowCount)
        return reply.code(409).send({ ok: false, error: "code занят" });
    } else {
      code = await uniqueCode(title);
    }
    const customDomain = clean(b.custom_domain, 80).toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "") || null;
    if (customDomain && (await q(`SELECT 1 FROM partners WHERE custom_domain = $1`, [customDomain])).rowCount)
      return reply.code(409).send({ ok: false, error: "этот домен уже привязан к другой точке" });
    const qrToken = newToken(5);
    await q(
      `INSERT INTO partners (code, title, parent_code, active, commission_pct, custom_domain, qr_token)
       VALUES ($1,$2,$3,true,(SELECT commission_pct FROM partners WHERE code = $3),$4,$5)`,
      [code, title, parentCode, customDomain, qrToken],
    );
    return { ok: true, code, title, ref_link: refLink(req, code, customDomain), qr_url: qrUrl(code, qrToken) };
  });

  // Обзор партнёров для владельца (вкладка «Партнёры» в /admin).
  // Деньги — как в кабинете партнёра (partnerMe): начислено = Σ partner_commission_rub по ВЫПОЛНЕННЫМ
  // заказам; к выплате сейчас = начислено − выплачено − уже запрошено. Когда выплата записана как
  // 'paid', «к выплате сейчас» уменьшается (при полной выплате — обнуляется), «начислено всего» и
  // «выплачено» остаются как история.
  app.get("/api/admin/partners", { onRequest: app.basicAuth }, async (req) => {
    // Список — только главные партнёры (без точек продаж); суммы — по всей группе точек каждого.
    const rows = (await q(
      `WITH grp AS (
         SELECT p.code AS root, array_agg(c.code) AS codes
           FROM partners p JOIN partners c ON c.code = p.code OR c.parent_code = p.code
          WHERE p.parent_code IS NULL
          GROUP BY p.code
       )
       SELECT p.code, p.title, p.phone, p.tier, p.commission_pct, p.active, p.created_at, p.custom_domain, p.qr_token,
              (p.password_hash IS NOT NULL) AS has_login,
              (SELECT COUNT(*)::int FROM partner_clicks c WHERE c.partner_code = ANY(g.codes)) AS clicks,
              (SELECT COUNT(*)::int FROM partner_clicks c WHERE c.partner_code = ANY(g.codes) AND c.via_qr) AS scans,
              (SELECT COUNT(*)::int FROM clients cl WHERE cl.ref = ANY(g.codes)) AS clients_count,
              (SELECT COUNT(*)::int FROM orders o WHERE o.ref = ANY(g.codes) AND o.status <> 'duplicate') AS orders_count,
              (SELECT COUNT(*)::int FROM orders o WHERE o.ref = ANY(g.codes) AND o.status = 'done') AS done_count,
              (SELECT COALESCE(SUM(o.partner_commission_rub),0)::int FROM orders o
                 WHERE o.ref = ANY(g.codes) AND o.status = 'done') AS earned_rub,
              (SELECT COALESCE(SUM(o.partner_commission_rub),0)::int FROM orders o
                 WHERE o.ref = ANY(g.codes) AND o.status IN ('assigned','agreed','en_route','working')) AS expected_rub,
              (SELECT COALESCE(SUM(pp.amount_rub),0)::int FROM partner_payouts pp
                 WHERE pp.partner_code = ANY(g.codes) AND pp.status = 'paid') AS paid_rub,
              (SELECT COALESCE(SUM(pp.amount_rub),0)::int FROM partner_payouts pp
                 WHERE pp.partner_code = ANY(g.codes) AND pp.status = 'requested') AS pending_payout_rub
         FROM partners p JOIN grp g ON g.root = p.code
        WHERE p.parent_code IS NULL
        ORDER BY p.created_at DESC`,
    )).rows;
    const kids = (await q(
      `SELECT k.code, k.title, k.parent_code, k.custom_domain, k.qr_token,
              (SELECT COUNT(*)::int FROM partner_clicks WHERE partner_code = k.code) AS clicks,
              (SELECT COUNT(*)::int FROM partner_clicks WHERE partner_code = k.code AND via_qr) AS scans,
              (SELECT COUNT(*)::int FROM orders WHERE ref = k.code AND status <> 'duplicate') AS orders_count,
              (SELECT COUNT(*)::int FROM orders WHERE ref = k.code AND status = 'done') AS done_count,
              (SELECT COALESCE(SUM(o.partner_commission_rub),0)::int FROM orders o
                 WHERE o.ref = k.code AND o.status = 'done') AS earned_rub
         FROM partners k WHERE k.parent_code IS NOT NULL ORDER BY k.id`,
    )).rows;
    const kidsByParent = {};
    for (const k of kids)
      (kidsByParent[k.parent_code] ||= []).push({
        code: k.code, title: k.title, clicks: k.clicks, scans: k.scans, orders_count: k.orders_count,
        done_count: k.done_count, earned_rub: k.earned_rub,
        ref_link: refLink(req, k.code, k.custom_domain), qr_url: qrUrl(k.code, k.qr_token),
      });
    const pays = (await q(
      `SELECT id, partner_code, amount_rub, status, requested_at, paid_at, note
         FROM partner_payouts ORDER BY requested_at DESC, id DESC LIMIT 1000`,
    )).rows;
    const byCode = {};
    for (const x of pays) (byCode[x.partner_code] ||= []).push({ ...x, id: Number(x.id) });
    return {
      ok: true,
      partners: rows.map(({ custom_domain, qr_token, ...r }) => ({
        ...r,
        commission_pct: Number(r.commission_pct),
        balance_rub: Math.max(0, r.earned_rub - r.paid_rub - r.pending_payout_rub),
        ref_link: refLink(req, r.code, custom_domain),
        qr_url: qrUrl(r.code, qr_token),
        payouts: (byCode[r.code] || []).slice(0, 10),
        locations: kidsByParent[r.code] || [],
      })),
    };
  });

  // Владелец записывает, что перевёл партнёру деньги (без запроса от партнёра).
  // amount_rub не указан — выплачивается весь доступный остаток. Сумма больше остатка — отказ.
  app.post("/api/admin/partners/:code/payout", { onRequest: app.basicAuth }, async (req, reply) => {
    let p = (await q(`SELECT * FROM partners WHERE code = $1`, [normCode(req.params.code)])).rows[0];
    if (!p) return reply.code(404).send({ ok: false, error: "партнёр не найден" });
    // Выплата всегда пишется на главный код точки — баланс и история выплат общие на группу.
    if (p.parent_code) p = (await q(`SELECT * FROM partners WHERE code = $1`, [p.parent_code])).rows[0];
    const me = await partnerMe(p, req);
    const b = req.body || {};
    const amount = b.amount_rub == null || b.amount_rub === "" ? me.balance_rub : toInt(b.amount_rub);
    if (!amount || amount < 1) return reply.code(400).send({ ok: false, error: "нечего выплачивать" });
    if (amount > me.balance_rub)
      return reply.code(400).send({ ok: false, error: `больше доступного (${me.balance_rub} ₽)` });
    await q(
      `INSERT INTO partner_payouts (partner_code, amount_rub, status, note, paid_at)
       VALUES ($1,$2,'paid',$3, now())`,
      [p.code, amount, clean(b.note, 300) || "выплата владельцем"],
    );
    return { ok: true, paid_rub: amount, balance_rub: me.balance_rub - amount };
  });

  // Разрешить/отклонить запрос на вывод. 'paid'/'rejected' — только из 'requested'.
  app.post("/api/admin/partners/payouts/:id", { onRequest: app.basicAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ ok: false });
    const action = (req.body || {}).action;
    if (!["paid", "rejected"].includes(action))
      return reply.code(400).send({ ok: false, error: "action: paid | rejected" });
    const r = await q(`SELECT status FROM partner_payouts WHERE id = $1`, [id]);
    if (!r.rowCount) return reply.code(404).send({ ok: false });
    if (r.rows[0].status !== "requested")
      return reply.code(409).send({ ok: false, error: `выплата уже ${r.rows[0].status}` });
    await q(
      `UPDATE partner_payouts
          SET status = $2,
              note = COALESCE($3, note),
              paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE paid_at END
        WHERE id = $1`,
      [id, action, clean((req.body || {}).note, 300) || null],
    );
    return { ok: true };
  });

  // ============ ПАРТНЁР: вход / выход ============
  app.post("/api/partner/login", RL_LOGIN, async (req, reply) => {
    const b = req.body || {};
    const phone = normPhone(clean(b.phone, 24));
    const password = String(b.password || "");
    const r = await q(
      `SELECT id, password_hash, active FROM partners WHERE phone = $1`, [phone],
    );
    if (!r.rowCount || !r.rows[0].password_hash)
      return reply.code(401).send({ ok: false, error: "неверный телефон или пароль" });
    const p = r.rows[0];
    if (!p.active) return reply.code(403).send({ ok: false, error: "аккаунт отключён" });
    if (!(await verifyPassword(password, p.password_hash)))
      return reply.code(401).send({ ok: false, error: "неверный телефон или пароль" });

    const sess = await createSession("partner", Number(p.id), req);
    setSidCookie(reply, sess.token, sess.expires);
    return { ok: true };
  });

  app.post("/api/partner/logout", async (req, reply) => {
    await destroySession(req.cookies?.[SID_COOKIE]);
    clearSidCookie(reply);
    return { ok: true };
  });

  // ============ ПАРТНЁР: кабинет ============
  app.get("/api/partner/me", { preHandler: requirePartner }, async (req) => {
    return partnerMe(req.partner, req);
  });

  app.get("/api/partner/orders", { preHandler: requirePartner }, async (req, reply) => {
    const filter = req.query?.status;
    const after = req.query?.after;
    if ((filter !== undefined && (typeof filter !== "string" || !Object.hasOwn(PARTNER_ORDER_STATUSES, filter))) ||
        (after !== undefined && (typeof after !== "string" || !/^[1-9]\d*$/.test(after) || !Number.isSafeInteger(Number(after)))))
      return reply.code(400).send({ ok: false, error: "Неверный фильтр заказов" });
    const codes = await groupCodes(req.partner.code);
    const limit = filter === undefined ? 200 : 25;
    const rows = (await q(
      `SELECT o.id, o.items, o.addons, o.status, o.agreed_price_rub, o.partner_commission_rub, o.category,
              o.created_at, o.scheduled_at, o.completed_at, p.title AS location_title
         FROM orders o
         LEFT JOIN partners p ON p.code = o.ref
        WHERE o.ref = ANY($1) AND o.status <> 'duplicate'
          AND ($2::text[] IS NULL OR o.status = ANY($2))
          AND ($3::bigint IS NULL OR (o.created_at, o.id) < (
            SELECT cursor_order.created_at, cursor_order.id FROM orders cursor_order
             WHERE cursor_order.id = $3 AND cursor_order.ref = ANY($1)
          ))
        ORDER BY o.created_at DESC, o.id DESC LIMIT $4`,
      [codes, filter === undefined ? null : PARTNER_ORDER_STATUSES[filter], after ?? null, limit + 1],
    )).rows;
    return {
      orders: rows.slice(0, limit).map((o) => ({
        id: Number(o.id),
        title: orderTitle(o.items, o.id),
        category: o.category,
        category_label: categoryLabel(o.category),
        status: o.status,
        agreed_price_rub: o.agreed_price_rub,
        partner_commission_rub: o.partner_commission_rub,
        created_at: o.created_at,
        scheduled_at: o.scheduled_at,
        completed_at: o.completed_at,
        location_title: codes.length > 1 ? o.location_title : null,
        items: (Array.isArray(o.items) ? o.items : []).filter(i => i?.nm).map(i => ({ nm: i.nm, qty: i.qty, unit: i.unit })),
        addons: (Array.isArray(o.addons) ? o.addons : []).map(a => a?.nm).filter(Boolean),
      })),
      next_after: rows.length > limit ? Number(rows[limit - 1].id) : null,
    };
  });

  app.get("/api/partner/payouts", { preHandler: requirePartner }, async (req) => {
    const rows = (await q(
      `SELECT requested_at, amount_rub, status
         FROM partner_payouts WHERE partner_code = $1
        ORDER BY requested_at DESC LIMIT 100`,
      [req.partner.code],
    )).rows;
    return {
      payouts: rows.map((p) => ({
        requested_at: p.requested_at instanceof Date ? p.requested_at.toISOString() : p.requested_at,
        amount_rub: p.amount_rub,
        status: p.status,
      })),
    };
  });

  // Запрос на вывод. Сумма резервируется сразу (уходит из доступного баланса как
  // 'requested'); админ переводит в 'paid'/'rejected' через /api/admin/partners/payouts/:id.
  app.post("/api/partner/payout", { preHandler: requirePartner }, async (req, reply) => {
    const b = req.body || {};
    const amount = toInt(b.amount_rub);
    const details = clean(b.details, 300);
    if (!amount || amount < 1) return reply.code(400).send({ ok: false, error: "укажите сумму" });
    if (!details) return reply.code(400).send({ ok: false, error: "укажите куда перевести" });

    if (req.partner.code === DEMO_CODE)
      return reply.code(400).send({ ok: false, error: "в демо-кабинете вывод недоступен" });
    const me = await partnerMe(req.partner, req);
    if (amount > me.balance_rub)
      return reply.code(400).send({ ok: false, error: `больше доступного (${me.balance_rub} ₽)` });

    await q(
      `INSERT INTO partner_payouts (partner_code, amount_rub, status, note)
       VALUES ($1,$2,'requested',$3)`,
      [req.partner.code, amount, details],
    );
    await q(
      `UPDATE partners
          SET payout_details = jsonb_build_object('text', $2::text, 'updated_at', now()::text)
        WHERE code = $1`,
      [req.partner.code, details],
    ).catch(() => {});
    return { ok: true };
  });
}
