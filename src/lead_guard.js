export async function leadIpGuard(req, reply, query) {
  const blocked = await query('SELECT 1 FROM lead_ip_blocks WHERE ip = $1::inet', [req.ip]);
  if (blocked.rowCount) {
    return reply.code(403).send({ ok: false, error: 'Приём заявок ограничен. Обратитесь в поддержку.' });
  }
}
