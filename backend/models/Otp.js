const mongoose = require('mongoose');

// OTPs are stored in MongoDB (not in server memory) so they still work
// after a server restart or when a free host sleeps between requests.
const otpSchema = new mongoose.Schema({
  email:    { type: String, required: true, unique: true, lowercase: true },
  otp:      { type: String, required: true },
  expiry:   { type: Date,   required: true },
  verified: { type: Boolean, default: false }
}, { timestamps: true });

// MongoDB removes the record automatically when it expires.
otpSchema.index({ expiry: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.Otp || mongoose.model('Otp', otpSchema);
