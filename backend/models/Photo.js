const mongoose = require('mongoose');

// PG photos are stored in MongoDB because free hosts (like Render) use a
// temporary disk: files written to disk are lost on every restart/redeploy.
const photoSchema = new mongoose.Schema({
  filename:    { type: String, required: true, unique: true },
  contentType: { type: String, default: 'image/jpeg' },
  data:        { type: Buffer, required: true }
}, { timestamps: true });

module.exports = mongoose.models.Photo || mongoose.model('Photo', photoSchema);
