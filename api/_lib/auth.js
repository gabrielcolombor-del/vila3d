const crypto = require('node:crypto');

/*
 * Login do painel /admin (mesma regra da Saving Throw):
 * sem ADMIN_USER, ADMIN_PASS e JWT_SECRET configurados na Vercel, o login fica desligado.
 * Não existe senha padrão no código, porque o repositório é público.
 *
 * O token é um JWT HS256 assinado com JWT_SECRET, válido por 7 dias. Vai no header
 * Authorization (o painel guarda no navegador) e também num cookie httpOnly.
 */

const ADMIN_COOKIE = 'v3d_admin';
const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

function getSecret() {
  const s = process.env.JWT_SECRET;
  return s && s.length >= 16 ? s : null;
}

function adminConfigured() {
  return Boolean(process.env.ADMIN_USER && process.env.ADMIN_PASS && getSecret());
}

// Comparação em tempo constante: não revela pelo tempo de resposta quantos caracteres acertou.
function safeEqual(input, expected) {
  if (typeof input !== 'string') return false;
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function checkAdminCredentials(username, password) {
  if (!adminConfigured()) return false;
  const userOk = safeEqual(username, process.env.ADMIN_USER);
  const passOk = safeEqual(password, process.env.ADMIN_PASS);
  return userOk && passOk;
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function signAdminToken() {
  const secret = getSecret();
  if (!secret) throw new Error('JWT_SECRET não configurado');
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ role: 'admin', iat: now, exp: now + TOKEN_TTL_SECONDS }));
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

function verifyToken(token) {
  const secret = getSecret();
  if (!secret || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return false;
  try {
    const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    return head.alg === 'HS256' && payload.role === 'admin' && payload.exp > Date.now() / 1000;
  } catch {
    return false;
  }
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

function isAdminRequest(req) {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ') && verifyToken(auth.slice(7))) return true;
  return verifyToken(readCookie(req, ADMIN_COOKIE));
}

function adminCookie(token, maxAge = TOKEN_TTL_SECONDS) {
  const secure = process.env.VERCEL ? '; Secure' : '';
  return `${ADMIN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/** Respostas do admin nunca vão para cache nem para buscadores. */
function noStore(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
}

module.exports = { adminConfigured, checkAdminCredentials, signAdminToken, isAdminRequest, adminCookie, noStore };
