const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'bitchord_dev_secret_key_change_in_production_2026';

/**
 * Optional client/mobile app key check (enabled when REQUIRE_MOBILE_APP_KEY=true)
 */
function verifyAppKey(req, res, next) {
  if (process.env.REQUIRE_MOBILE_APP_KEY !== 'true') {
    return next();
  }
  const expectedKey = process.env.MOBILE_APP_API_KEY;
  if (!expectedKey) {
    return next();
  }
  // Allow native <audio> stream requests without custom headers
  if (req.path.startsWith('/music/stream/')) {
    return next();
  }

  const providedKey = String(req.headers['x-app-key'] || req.query.appKey || '');
  const expectedBuf = Buffer.from(expectedKey);
  const providedBuf = Buffer.from(providedKey);

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return res.status(403).json({
      error: 'invalid_app_key',
      message: 'Valid x-app-key is required to access this API.',
    });
  }
  next();
}

/**
 * Verify JWT token middleware for protected routes
 */
function verifyAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        error: 'unauthorized',
        message: 'Authentication token required.',
      });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);

    req.user = decoded; // { id, userName, email }
    next();
  } catch (err) {
    return res.status(401).json({
      error: 'invalid_token',
      message: 'Session expired or invalid token. Please sign in again.',
    });
  }
}

/**
 * Optional auth middleware: extracts user if token present, does not fail if absent
 */
function optionalAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      const decoded = jwt.verify(token, JWT_SECRET);
      req.user = decoded;
    }
  } catch (err) {
    // Silently continue as guest
  }
  next();
}

module.exports = {
  verifyAuth,
  optionalAuth,
  verifyAppKey,
  JWT_SECRET,
};
