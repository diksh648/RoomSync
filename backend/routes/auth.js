const express    = require('express');
const router     = express.Router();
const bcrypt     = require('bcryptjs');
const jwt        = require('jsonwebtoken');
const https      = require('https');
const nodemailer = require('nodemailer');
const User       = require('../models/User');
const Otp        = require('../models/Otp');

// ── OTP storage ───────────────────────────────────────────────────────────────
// OTPs are stored in MongoDB (not in memory) so verification still works
// after a server restart or when the free host sleeps between requests.
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes

function generateOTP() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// ── Email sending ─────────────────────────────────────────────────────────────
// Render free web services block outbound SMTP ports (25, 465, 587).
// So email is sent over HTTPS with the Brevo API when BREVO_API_KEY is set.
// Nodemailer SMTP is kept as a fallback for local use or paid hosts.
function postJson(url, headers, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, res => {
      let out = '';
      res.on('data', c => out += c);
      res.on('end', () => resolve({ status: res.statusCode, body: out }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function sendViaBrevo(to, subject, html) {
  const fromEmail = process.env.MAIL_FROM || process.env.SMTP_USER;
  if (!fromEmail) throw new Error('MAIL_FROM (sender email) is not set.');

  const { status, body } = await postJson(
    'https://api.brevo.com/v3/smtp/email',
    { 'api-key': process.env.BREVO_API_KEY, 'Accept': 'application/json' },
    {
      sender: { name: 'RoomSync', email: fromEmail },
      to: [{ email: to }],
      subject,
      htmlContent: html
    }
  );

  if (status < 200 || status >= 300) {
    throw new Error(`Brevo API error (${status}): ${body}`);
  }
}

async function sendViaSMTP(to, subject, html) {
  const port = Number(process.env.SMTP_PORT || 587);
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
  await transporter.sendMail({
    from: `"RoomSync" <${process.env.MAIL_FROM || process.env.SMTP_USER}>`,
    to,
    subject,
    html
  });
}

async function sendOTPEmail(to, otp, subject) {
  const html = `
    <div style="font-family:Arial,sans-serif;background:#0d0d1a;padding:40px;text-align:center;">
      <h1 style="font-size:36px;color:#FF6B35;margin-bottom:4px;">RoomSync</h1>
      <p style="color:#aaa;margin-bottom:30px;">Sync your room with your Buddy!</p>
      <div style="background:#1a1a2e;border-radius:16px;padding:30px;display:inline-block;">
        <p style="color:#ccc;margin-bottom:12px;">Your One-Time Password:</p>
        <h2 style="color:#FF6B35;font-size:48px;letter-spacing:12px;margin:0;">${otp}</h2>
        <p style="color:#888;margin-top:16px;font-size:13px;">
          Valid for <strong style="color:#FF4444;">10 minutes</strong>. Do not share with anyone.
        </p>
      </div>
    </div>`;

  if (process.env.BREVO_API_KEY) {
    return sendViaBrevo(to, subject, html);
  }
  if (process.env.SMTP_HOST) {
    return sendViaSMTP(to, subject, html);
  }
  throw new Error('No email provider configured. Set BREVO_API_KEY (or SMTP_HOST) in the server environment.');
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/send-otp
// body: { email, type: 'signup' | 'forgot' }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/send-otp', async (req, res) => {
  try {
    const { email, type } = req.body;

    if (!email) return res.status(400).json({ message: 'Email is required.' });
    const key = email.toLowerCase();

    // For forgot password, user must already exist
    if (type === 'forgot') {
      const user = await User.findOne({ email: key });
      if (!user) return res.status(404).json({ message: 'No account found with this email.' });
    }

    const otp    = generateOTP();
    const expiry = new Date(Date.now() + OTP_TTL_MS);

    await Otp.findOneAndUpdate(
      { email: key },
      { email: key, otp, expiry, verified: false },
      { upsert: true, new: true }
    );

    const subject = type === 'forgot'
      ? 'RoomSync — Password Reset OTP'
      : 'RoomSync — Email Verification OTP';

    try {
      await sendOTPEmail(email, otp, subject);
    } catch (mailErr) {
      console.error('send-otp mail error:', mailErr.message);
      return res.status(500).json({ message: 'Failed to send OTP. Please try again later.' });
    }

    res.json({ message: 'OTP sent to your email successfully.' });
  } catch (err) {
    console.error('send-otp error:', err.message);
    res.status(500).json({ message: 'Failed to send OTP. Please try again later.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/verify-otp
// body: { email, otp }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body;
    const key = email?.toLowerCase();
    if (!key || !otp) return res.status(400).json({ message: 'Email and OTP are required.' });

    const entry = await Otp.findOne({ email: key });

    if (!entry)                    return res.status(400).json({ message: 'OTP not requested. Please request a new one.' });
    if (Date.now() > entry.expiry) return res.status(400).json({ message: 'OTP expired. Please request a new one.' });
    if (entry.otp !== String(otp).trim())
                                   return res.status(400).json({ message: 'Incorrect OTP. Please try again.' });

    entry.verified = true;
    await entry.save();

    res.json({ message: 'OTP verified successfully.' });
  } catch (err) {
    console.error('verify-otp error:', err.message);
    res.status(500).json({ message: 'Could not verify OTP. Please try again.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/signup
// body: { fullName, email, phone, profession, gender, password }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/signup', async (req, res) => {
  try {
    const { fullName, email, phone, profession, gender, password } = req.body;
    const key = email?.toLowerCase();

    // Validate required fields
    if (!fullName || !email || !phone || !password)
      return res.status(400).json({ message: 'Full name, email, phone and password are required.' });

    if (password.length < 6)
      return res.status(400).json({ message: 'Password must be at least 6 characters.' });

    // Check OTP was verified
    const entry = await Otp.findOne({ email: key });
    if (!entry || !entry.verified || Date.now() > entry.expiry)
      return res.status(400).json({ message: 'Please verify your email with OTP first.' });

    // Check if already registered
    const existing = await User.findOne({ email: key });
    if (existing && existing.isVerified)
      return res.status(400).json({ message: 'Email already registered. Please sign in.' });

    const hashedPassword = await bcrypt.hash(password, 12);

    if (existing) {
      // Update the incomplete user record
      existing.fullName   = fullName.trim();
      existing.phone      = phone;
      existing.profession = profession || '';
      existing.gender     = gender     || '';
      existing.password   = hashedPassword;
      existing.isVerified = true;
      await existing.save();
    } else {
      // Create fresh user
      await User.create({
        fullName:   fullName.trim(),
        email:      key,
        phone,
        profession: profession || '',
        gender:     gender     || '',
        password:   hashedPassword,
        isVerified: true
      });
    }

    // Remove OTP after successful signup
    await Otp.deleteOne({ email: key });

    res.json({ message: 'Account created successfully!' });
  } catch (err) {
    console.error('signup error:', err.message);
    res.status(500).json({ message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/signin
// body: { email, password }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/signin', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password)
      return res.status(400).json({ message: 'Email and password are required.' });

    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user)
      return res.status(404).json({ message: 'No account found with this email.' });

    if (!user.isVerified)
      return res.status(400).json({ message: 'Please verify your email before signing in.' });

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch)
      return res.status(400).json({ message: 'Incorrect password. Please try again.' });

    const token = jwt.sign(
      { userId: user._id, email: user.email },
      process.env.JWT_SECRET || 'roomsync_super_secret_key_2024',
      { expiresIn: '7d' }
    );

    res.json({
      token,
      user: {
        id:       user._id,
        fullName: user.fullName,
        email:    user.email,
        role:     user.role,
        phone:    user.phone,
        gender:   user.gender
      }
    });
  } catch (err) {
    console.error('signin error:', err.message);
    res.status(500).json({ message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/reset-password
// body: { email, newPassword }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/reset-password', async (req, res) => {
  try {
    const { email, newPassword } = req.body;
    const key = email?.toLowerCase();
    const entry = await Otp.findOne({ email: key });

    if (!entry || !entry.verified || Date.now() > entry.expiry)
      return res.status(400).json({ message: 'Please verify OTP first before resetting password.' });

    if (!newPassword || newPassword.length < 6)
      return res.status(400).json({ message: 'Password must be at least 6 characters.' });

    const user = await User.findOne({ email: key });
    if (!user) return res.status(404).json({ message: 'User not found.' });

    user.password = await bcrypt.hash(newPassword, 12);
    await user.save();

    // Clear OTP after use
    await Otp.deleteOne({ email: key });

    res.json({ message: 'Password reset successfully. Please sign in.' });
  } catch (err) {
    console.error('reset-password error:', err.message);
    res.status(500).json({ message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/set-role
// body: { userId, role }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/set-role', async (req, res) => {
  try {
    const { userId, role } = req.body;

    if (!['customer', 'seller'].includes(role))
      return res.status(400).json({ message: 'Role must be customer or seller.' });

    await User.findByIdAndUpdate(userId, { role });
    res.json({ message: 'Role updated successfully.', role });
  } catch (err) {
    console.error('set-role error:', err.message);
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
