// ============================================
// Rate Limiters — COMPLETE
// ============================================

const rateLimit = require('express-rate-limit');
const config = require('../config');
const { logWarn } = require('../utils/logger');

// ============================================
// Helper: build limiter
// ============================================
const buildLimiter = ({
  windowMs,
  max,
  message,
  keyGenerator,
  skipSuccessfulRequests = false,
}) => {
  const opts = {
    windowMs,
    max,
    message: {
      success: false,
      message,
      data: null,
      error: 'Rate limit exceeded',
      timestamp: new Date().toISOString(),
    },
    standardHeaders: true,
    legacyHeaders: false,
    skipFailedRequests: false,
    skipSuccessfulRequests,
  };

  if (keyGenerator) opts.keyGenerator = keyGenerator;

  return rateLimit(opts);
};

// ============================================
// Key generator: user id if authenticated, else IP
// ============================================
const userOrIpKey = (req) => {
  if (req.user?.id) return `user:${req.user.id}`;
  return `ip:${req.ip}`;
};

// ============================================
// General API limiter
// ============================================
const limiter = buildLimiter({
  windowMs: config.RATE_LIMIT_WINDOW * 60 * 1000,
  max: config.RATE_LIMIT_MAX,
  message: 'Too many requests, please try again later.',
});

// ============================================
// Auth limiter
// ✅ Successful logins do NOT consume quota
// ✅ Dev: loose (200), Prod: strict (10 per 15 min)
// ============================================
const authLimiter = buildLimiter({
  windowMs: 15 * 60 * 1000,
  max: config.IS_PRODUCTION ? 10 : 200,
  message: 'Too many authentication attempts, please try again later.',
  skipSuccessfulRequests: true,
});

// ============================================
// OTP limiter (very strict in prod)
// ============================================
const otpLimiter = buildLimiter({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: config.IS_PRODUCTION ? 10 : 100,
  message: 'Too many OTP requests, please try again after an hour.',
  skipSuccessfulRequests: false,
});

// ============================================
// API limiter (per minute)
// ============================================
const apiLimiter = buildLimiter({
  windowMs: 60 * 1000,
  max: 100,
  message: 'Too many API requests, please slow down.',
});

// ============================================
// Upload limiter
// ============================================
const uploadLimiter = buildLimiter({
  windowMs: 60 * 1000,
  max: 10,
  message: 'Too many uploads, please try again later.',
});

// ============================================
// Create generic limiter (for custom use)
// ============================================
const createLimiter = (
  windowMinutes = 15,
  maxRequests = 100,
  msg = 'Too many requests'
) =>
  buildLimiter({
    windowMs: windowMinutes * 60 * 1000,
    max: maxRequests,
    message: msg,
  });

module.exports = {
  limiter,
  authLimiter,
  otpLimiter,
  apiLimiter,
  uploadLimiter,
  createLimiter,
  userOrIpKey,
};