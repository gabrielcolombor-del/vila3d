const { adminCookie, noStore } = require('../_lib/auth');

module.exports = async function handler(req, res) {
  noStore(res);
  res.setHeader('Set-Cookie', adminCookie('', 0));
  return res.status(200).json({ success: true });
};
