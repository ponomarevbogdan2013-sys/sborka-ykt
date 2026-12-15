export async function leadIpGuard(req, reply, query) {
  const blocked = await query('SELECT 1 FROM lead_ip_blocks WHERE ip = $1::inet', [req.ip]);
  if (blocked.rowCount) {
    return reply.code(403).send({ ok: false, error: 'Приём заявок ограничен. Обратитесь в поддержку.' });
  }
}

export function createLeadOptions(app, query) {
  // Один экземпляр ограничителя на оба маршрута, включая хранилище счётчика.
  const throttle = app.rateLimit({ max: 10, timeWindow: '10 minutes',
    errorResponseBuilder: () => ({ statusCode: 429, error: 'Слишком много попыток. Попробуйте через 10 минут.' }) });
  return { onRequest: [throttle, async (req, reply) => leadIpGuard(req, reply, query)] };
}
