const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { nanoid } = require('nanoid');
const User = require('../models/User');
const { bcryptHash, bcryptCOMPARE } = require('../utils/bycriptUtils');
const { JWT_SECRET } = require('../middleware/authMiddleware');
const { connectDB, isDbConnected } = require('../config/db');
const { redisSet, redisGet, redisDel } = require('../config/redis.connection');
const { sendOtpEmail } = require('../services/emailService');

const OTP_TTL_SECONDS = 600; // 10 minutes

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Register a new user
 * POST /api/auth/register
 */
async function register(req, res) {
  try {
    const { userName, email, password } = req.body;

    if (!userName || !email || !password) {
      return res.status(400).json({
        error: 'missing_fields',
        message: 'All fields (username, email, password) are required.',
      });
    }

    const trimmedUser = userName.trim();
    const cleanEmail = email.toLowerCase().trim();

    if (trimmedUser.length < 3 || trimmedUser.length > 30) {
      return res.status(400).json({
        error: 'invalid_username',
        message: 'Username must be between 3 and 30 characters.',
      });
    }

    if (!EMAIL_REGEX.test(cleanEmail)) {
      return res.status(400).json({
        error: 'invalid_email',
        message: 'Please provide a valid email address.',
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        error: 'weak_password',
        message: 'Password must be at least 6 characters long.',
      });
    }

    // Ensure database connection is active
    if (!isDbConnected()) {
      await connectDB();
      if (!isDbConnected()) {
        return res.status(503).json({
          error: 'database_unavailable',
          message: 'Database connection is initializing. Please try again in a few moments.',
        });
      }
    }

    // Check existing by email or username
    const existing = await User.findOne({
      $or: [
        { email: cleanEmail },
        { userName: { $regex: new RegExp(`^${trimmedUser}$`, 'i') } },
      ],
    });

    if (existing) {
      if (existing.email.toLowerCase() === cleanEmail) {
        return res.status(409).json({
          error: 'email_taken',
          message: 'An account with this email already exists. Try signing in.',
        });
      }
      return res.status(409).json({
        error: 'username_taken',
        message: 'This username is already taken. Please choose another.',
      });
    }

    // Hash password and store pending registration + 6-digit OTP in Redis (10 min TTL)
    const hashedPassword = await bcryptHash(password, 10);
    const otp = String(crypto.randomInt(100000, 1000000));
    const redisKey = `otp:register:${cleanEmail}`;

    await redisSet(
      redisKey,
      {
        userName: trimmedUser,
        email: cleanEmail,
        hashedPassword,
        otp,
      },
      OTP_TTL_SECONDS
    );

    try {
      await sendOtpEmail({
        to: cleanEmail,
        otp,
        purpose: 'register',
        userName: trimmedUser,
      });
    } catch (emailErr) {
      await redisDel(redisKey);
      return res.status(400).json({
        error: 'email_send_failed',
        message: emailErr.message || 'Could not send verification email. Please check the email address.',
      });
    }

    return res.status(200).json({
      success: true,
      requiresOtp: true,
      email: cleanEmail,
      message: 'Verification code sent to your email. Enter the 6-digit OTP to complete registration.',
    });
  } catch (error) {
    console.error('[Auth] Registration error:', error);
    return res.status(500).json({
      error: 'server_error',
      message: 'Failed to create user account. Please try again.',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
}

/**
 * Sign in an existing user
 * POST /api/auth/login
 */
async function login(req, res) {
  try {
    const { identifier, email, userName, password } = req.body;
    const loginTarget = (identifier || email || userName || '').trim();

    if (!loginTarget || !password) {
      return res.status(400).json({
        error: 'missing_fields',
        message: 'Please provide your email or username, and password.',
      });
    }

    // Ensure database connection is active
    if (!isDbConnected()) {
      await connectDB();
      if (!isDbConnected()) {
        return res.status(503).json({
          error: 'database_unavailable',
          message: 'Database connection is initializing. Please try again in a few moments.',
        });
      }
    }

    // Look up by email or case-insensitive username
    const user = await User.findOne({
      $or: [
        { email: loginTarget.toLowerCase() },
        { userName: { $regex: new RegExp(`^${loginTarget}$`, 'i') } },
      ],
    }).select('+password');

    if (!user) {
      return res.status(401).json({
        error: 'invalid_credentials',
        message: 'Invalid email/username or password.',
      });
    }

    const isMatch = await bcryptCOMPARE(password, user.password);
    if (!isMatch) {
      return res.status(401).json({
        error: 'invalid_credentials',
        message: 'Invalid email/username or password.',
      });
    }

    // Generate JWT token
    const token = jwt.sign(
      {
        id: user.id,
        userName: user.userName,
        email: user.email,
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.json({
      success: true,
      message: 'Signed in successfully',
      token,
      user: {
        id: user.id,
        userName: user.userName,
        email: user.email,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[Auth] Login error:', error);
    return res.status(500).json({
      error: 'server_error',
      message: 'Authentication failed. Please try again.',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
}

/**
 * Fetch current authenticated user's profile
 * GET /api/auth/me
 */
async function getMe(req, res) {
  try {
    if (!isDbConnected()) {
      await connectDB();
      if (!isDbConnected()) {
        return res.status(503).json({
          error: 'database_unavailable',
          message: 'Database connection is initializing.',
        });
      }
    }

    const user = await User.findOne({ id: req.user.id });
    if (!user) {
      return res.status(404).json({
        error: 'user_not_found',
        message: 'User profile not found.',
      });
    }

    return res.json({
      success: true,
      user: {
        id: user.id,
        userName: user.userName,
        email: user.email,
        createdAt: user.createdAt,
        stats: {
          favorites: user.favourites?.length || 0,
          playlists: user.playlists?.length || 0,
          history: user.history?.length || 0,
        },
      },
    });
  } catch (error) {
    console.error('[Auth] getMe error:', error);
    return res.status(500).json({
      error: 'server_error',
      message: 'Could not retrieve user profile.',
    });
  }
}

/**
 * Verify registration OTP from Redis and create user in MongoDB
 * POST /api/auth/verify-register-otp
 */
async function verifyRegisterOtp(req, res) {
  try {
    const cleanEmail = (req.body.email || '').toLowerCase().trim();
    const otp = String(req.body.otp || '').trim();

    if (!cleanEmail || !otp) {
      return res.status(400).json({
        error: 'missing_fields',
        message: 'Email and 6-digit OTP code are required.',
      });
    }

    const redisKey = `otp:register:${cleanEmail}`;
    const pending = await redisGet(redisKey);
    if (!pending) {
      return res.status(400).json({
        error: 'otp_expired',
        message: 'Verification code expired or not found. Please register again.',
      });
    }

    if (String(pending.otp) !== otp) {
      return res.status(400).json({
        error: 'invalid_otp',
        message: 'Invalid verification code. Please check your email and try again.',
      });
    }

    if (!isDbConnected()) {
      await connectDB();
      if (!isDbConnected()) {
        return res.status(503).json({
          error: 'database_unavailable',
          message: 'Database connection is initializing. Please try again.',
        });
      }
    }

    const userId = `user-${nanoid(8)}`;
    const newUser = await User.create({
      id: userId,
      userName: pending.userName,
      email: pending.email,
      password: pending.hashedPassword,
    });

    await redisDel(redisKey);

    const token = jwt.sign(
      {
        id: newUser.id,
        userName: newUser.userName,
        email: newUser.email,
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.status(201).json({
      success: true,
      message: 'Email verified and account created successfully',
      token,
      user: {
        id: newUser.id,
        userName: newUser.userName,
        email: newUser.email,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[Auth] verifyRegisterOtp error:', error);
    return res.status(500).json({
      error: 'server_error',
      message: 'Failed to verify OTP. Please try again.',
    });
  }
}

/**
 * Send password reset 6-digit OTP via Resend & store in Redis
 * POST /api/auth/forgot-password
 */
async function forgotPassword(req, res) {
  try {
    const cleanEmail = (req.body.email || '').toLowerCase().trim();
    if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) {
      return res.status(400).json({
        error: 'invalid_email',
        message: 'Please provide a valid email address.',
      });
    }

    if (!isDbConnected()) {
      await connectDB();
      if (!isDbConnected()) {
        return res.status(503).json({
          error: 'database_unavailable',
          message: 'Database connection is initializing. Please try again.',
        });
      }
    }

    const user = await User.findOne({ email: cleanEmail });
    if (!user) {
      return res.status(404).json({
        error: 'user_not_found',
        message: 'No account found with this email address.',
      });
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const redisKey = `otp:reset:${cleanEmail}`;
    await redisSet(redisKey, { otp, userId: user.id }, OTP_TTL_SECONDS);

    try {
      await sendOtpEmail({
        to: cleanEmail,
        otp,
        purpose: 'reset',
        userName: user.userName,
      });
    } catch (emailErr) {
      await redisDel(redisKey);
      return res.status(400).json({
        error: 'email_send_failed',
        message: emailErr.message || 'Failed to send password reset email.',
      });
    }

    return res.json({
      success: true,
      email: cleanEmail,
      message: 'Password reset code sent to your email.',
    });
  } catch (error) {
    console.error('[Auth] forgotPassword error:', error);
    return res.status(500).json({
      error: 'server_error',
      message: 'Failed to process password reset request.',
    });
  }
}

/**
 * Verify reset OTP from Redis and update password in MongoDB
 * POST /api/auth/reset-password
 */
async function resetPassword(req, res) {
  try {
    const cleanEmail = (req.body.email || '').toLowerCase().trim();
    const otp = String(req.body.otp || '').trim();
    const newPassword = req.body.newPassword || req.body.password || '';

    if (!cleanEmail || !otp || newPassword.length < 6) {
      return res.status(400).json({
        error: 'validation_failed',
        message: 'Email, 6-digit OTP, and a new password (min 6 chars) are required.',
      });
    }

    const redisKey = `otp:reset:${cleanEmail}`;
    const stored = await redisGet(redisKey);
    if (!stored) {
      return res.status(400).json({
        error: 'otp_expired',
        message: 'Reset code expired or not found. Please request a new one.',
      });
    }

    if (String(stored.otp) !== otp) {
      return res.status(400).json({
        error: 'invalid_otp',
        message: 'Invalid reset code. Please check your email and try again.',
      });
    }

    if (!isDbConnected()) {
      await connectDB();
    }

    const hashedPassword = await bcryptHash(newPassword, 10);
    await User.updateOne({ email: cleanEmail }, { $set: { password: hashedPassword } });
    await redisDel(redisKey);

    return res.json({
      success: true,
      message: 'Password reset successfully. You can now sign in.',
    });
  } catch (error) {
    console.error('[Auth] resetPassword error:', error);
    return res.status(500).json({
      error: 'server_error',
      message: 'Failed to reset password.',
    });
  }
}

module.exports = {
  register,
  verifyRegisterOtp,
  forgotPassword,
  resetPassword,
  login,
  getMe,
};
