const express = require('express');
const router  = express.Router();
const multer  = require('multer');
const path    = require('path');
const fs      = require('fs');
const PG      = require('../models/pg');
const Photo   = require('../models/Photo');
const User    = require('../models/User');
const authMW  = require('../middleware/auth');

const uploadsDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// Keep uploaded files in memory, then save them in MongoDB.
// (Free hosts like Render use a temporary disk, so disk files disappear.)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!/^image\//i.test(file.mimetype)) {
      return cb(new Error('Only image files are allowed.'));
    }
    cb(null, true);
  }
});

// Wrap multer so upload errors return JSON (not an HTML error page).
function uploadPhotos(req, res, next) {
  upload.array('photos', 10)(req, res, err => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Each photo must be under 10 MB.'
        : err.message || 'Photo upload failed.';
      return res.status(400).json({ message: msg });
    }
    next();
  });
}

// POST /api/pg/upload — seller subscription required
router.post('/upload', authMW, uploadPhotos, async (req, res) => {
  try {
    const seller = await User.findById(req.user.userId);
    const isSubscribed = seller && seller.isPaid && seller.subscriptionExpiry && seller.subscriptionExpiry > new Date();
    if (!isSubscribed) {
      return res.status(402).json({
        message: 'Active subscription required to list a PG.',
        requiresPayment: true
      });
    }
    const { pgName, location, lat, lng, genderAllowed, roomSize, rules } = req.body;
    if (!pgName || !location || !genderAllowed || !roomSize)
      return res.status(400).json({ message: 'Required fields missing.' });

    const photos = [];
    for (const f of req.files || []) {
      const ext = (path.extname(f.originalname) || '.jpg').toLowerCase();
      const filename = `pg_${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`;
      await Photo.create({ filename, contentType: f.mimetype, data: f.buffer });
      photos.push(filename);
    }

    const pg = await PG.create({
      sellerId: req.user.userId, pgName, location,
      coordinates: { lat: lat || null, lng: lng || null },
      genderAllowed, roomSize, rules: rules || '', photos
    });
    res.json({ message: 'PG listed successfully!', pg });
  } catch (err) {
    console.error('pg upload error:', err.message);
    res.status(500).json({ message: err.message });
  }
});

// GET /api/pg/my-listings
router.get('/my-listings', authMW, async (req, res) => {
  try {
    const pgs = await PG.find({ sellerId: req.user.userId }).sort({ createdAt: -1 });
    res.json(pgs);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// GET /api/pg/all
router.get('/all', async (req, res) => {
  try {
    const { location, roomSize, gender } = req.query;
    const filter = {};
    if (location) filter.location = { $regex: location, $options: 'i' };
    if (roomSize)  filter.roomSize = roomSize;
    if (gender && gender !== 'Any') filter.genderAllowed = { $in: [gender, 'Any'] };
    // Only show fullName — no phone/email exposed
    const pgs = await PG.find(filter)
      .populate('sellerId', 'fullName')
      .sort({ createdAt: -1 });
    res.json(pgs);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// GET /api/pg/:id
router.get('/:id', async (req, res) => {
  try {
    const pg = await PG.findById(req.params.id).populate('sellerId', 'fullName');
    if (!pg) return res.status(404).json({ message: 'PG not found.' });
    res.json(pg);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// POST /api/pg/:id/view
router.post('/:id/view', async (req, res) => {
  try {
    const pg = await PG.findByIdAndUpdate(req.params.id, { $inc: { views: 1 } }, { new: true });
    res.json({ views: pg.views });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// DELETE /api/pg/:id
router.delete('/:id', authMW, async (req, res) => {
  try {
    const pg = await PG.findOne({ _id: req.params.id, sellerId: req.user.userId });
    if (!pg) return res.status(404).json({ message: 'Not found or unauthorized.' });

    await Photo.deleteMany({ filename: { $in: pg.photos } });

    // Also remove old disk files, if any.
    pg.photos.forEach(p => {
      const f = path.join(uploadsDir, p);
      if (fs.existsSync(f)) fs.unlinkSync(f);
    });
    await PG.deleteOne({ _id: req.params.id });
    res.json({ message: 'PG deleted.' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
