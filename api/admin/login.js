const { adminConfigured, checkAdminCredentials, signAdminToken, adminCookie, noStore } = require('../_lib/auth');
const { clientIp, isBlocked, recordFailure, clearFailures, WINDOW_MIN } = require('../_lib/rate-limit');

module.exports = async function handler(req, res) {
  noStore(res);
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });

  if (!adminConfigured()) {
    console.error('Login do admin desligado: configure ADMIN_USER, ADMIN_PASS e JWT_SECRET (mín. 16 caracteres).');
    return res.status(503).json({ error: 'Login do admin não configurado no servidor.' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const ip = clientIp(req);
  if (await isBlocked(ip)) {
    res.setHeader('Retry-After', String(WINDOW_MIN * 60));
    return res.status(429).json({ error: `Muitas tentativas. Aguarde ${WINDOW_MIN} minutos e tente de novo.` });
  }

  if (!checkAdminCredentials(body.username, body.password)) {
    await recordFailure(ip);
    return res.status(401).json({ error: 'Usuário ou senha incorretos.' });
  }
  await clearFailures(ip);

  const token = signAdminToken();
  res.setHeader('Set-Cookie', adminCookie(token));
  return res.status(200).json({ token });
};
