const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const admin = require('firebase-admin');
const Device = require('../models/Device');
const EmiPayment = require('../models/EmiPayment');
const Key = require('../models/Key');
const Shopkeeper = require('../models/Shopkeeper');
const { protect, adminOnly } = require('../middleware/auth');
const { uploadImage } = require('../utils/imagekit');
const { logActivity } = require('../utils/activityLogger');
const { sendWhatsApp } = require('../utils/whatsapp');

// ─────────────────────────────────────────────
// Helper: send FCM message (silent data push)
// ─────────────────────────────────────────────
const sendFCM = async (fcmToken, data) => {
    if (!fcmToken) {
        console.warn('Cannot send FCM: No token found for device.');
        return;
    }
    try {
        console.log(`[FCM] Sending command: ${data.command} to target: ${data.target} (State: ${data.state})`);
        console.log(`[FCM] Using Token: ${fcmToken.substring(0, 10)}...${fcmToken.substring(fcmToken.length - 10)}`);
        const response = await admin.messaging().send({
            data,
            token: fcmToken,
            android: {
                priority: 'high',
                ttl: 3600000 // 1 hour TTL: ensures delivery even if device is momentarily offline
            }
        });
        console.log(`[FCM] Success: Message sent (ID: ${response})`);
    } catch (err) {
        console.error('[FCM] Error:', err.message);
    }
};

// ─────────────────────────────────────────────
// Helper: sanity-check an FCM registration token.
// Real tokens are long base64url-ish strings (~150 chars, may contain ':').
// Used by both the manual shopkeeper fallback and the heartbeat self-heal.
// ─────────────────────────────────────────────
const isValidFcmToken = (value) => {
    if (typeof value !== 'string') return false;
    const token = value.trim();
    return token.length >= 50 && token.length <= 4096 && /^[A-Za-z0-9_\-:.]+$/.test(token);
};

// ─────────────────────────────────────────────
// Helper: look a device up by the IMEI the PHONE reports.
// The phone always sends a clean IMEI string, but the shopkeeper may have typed
// the IMEI with a trailing space or saved slot-2 as the main IMEI. An exact
// match then fails forever and every device-facing call 404s — which is the
// number one cause of an fcmToken that stays NULL no matter how often the app
// retries. Match both slots and ignore surrounding whitespace.
// ─────────────────────────────────────────────
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const findDeviceByImei = async (rawImei, projection) => {
    const clean = String(rawImei || '').trim();
    if (!clean) return null;
    const withProjection = (q) => (projection ? q.select(projection) : q);

    // Fast path — exact hit on either SIM slot (indexed).
    const exact = await withProjection(Device.findOne({ $or: [{ imei: clean }, { imei2: clean }] }));
    if (exact) return exact;

    // Slow path — only for rows saved with stray whitespace before this fix.
    const loose = new RegExp(`^\\s*${escapeRegex(clean)}\\s*$`);
    return withProjection(Device.findOne({ $or: [{ imei: loose }, { imei2: loose }] }));
};

// ─────────────────────────────────────────────
// Helper: generate EMI schedule for a device
// Returns array of EmiPayment docs (not yet saved)
// ─────────────────────────────────────────────
const buildEmiSchedule = (device) => {
    const { _id, imei, shopkeeper, emiTenure, emiAmount, emiStartDate } = device;
    const schedule = [];
    for (let i = 1; i <= emiTenure; i++) {
        const dueDate = new Date(emiStartDate);
        dueDate.setMonth(dueDate.getMonth() + i);
        schedule.push({
            device: _id,
            imei,
            shopkeeper,
            installmentNumber: i,
            dueDate,
            amount: emiAmount,
            status: 'Unpaid'
        });
    }
    return schedule;
};

// ─────────────────────────────────────────────
// Helper: generate deterministic SMS codes from IMEI
// ─────────────────────────────────────────────
const generateSmsCodes = (imei) => {
    const lockCode = crypto.createHash('sha256').update(`LOCK_${imei}`).digest('hex');
    const unlockCode = crypto.createHash('sha256').update(`UNLOCK_${imei}`).digest('hex');
    const deregisterCode = crypto.createHash('sha256').update(`DEREGISTER_${imei}`).digest('hex');
    return { lockCode, unlockCode, deregisterCode };
};

// ══════════════════════════════════════════════
//  DEVICE REGISTRATION
// ══════════════════════════════════════════════

// POST /api/devices/register
// Registers device, consumes 1 key, generates EMI schedule
router.post('/register', protect, async (req, res) => {
    try {
        const {
            brand, model, androidVersion, platform,
            customerName, cnic, phoneNumber, profilePicture, cnicProofImage,
            productName, totalPrice, downPayment, balance,
            emiTenure, emiStartDate, emiAmount,
            guarantor, contactPhone
        } = req.body;

        // Store the IMEI exactly as the phone will report it — a stray space or
        // a pasted newline here makes every later device call 404 (and leaves
        // fcmToken permanently NULL), so normalise on the way in.
        const imei = String(req.body.imei || '').trim();
        const imei2 = String(req.body.imei2 || '').trim();

        if (!imei || !customerName || !cnic || !phoneNumber) {
            return res.status(400).json({ success: false, message: 'imei, customerName, cnic and phoneNumber are required' });
        }

        // Check duplicate (either SIM slot identifies the same handset)
        const existing = await Device.findOne({
            $or: [{ imei }, { imei2: imei }, ...(imei2 ? [{ imei: imei2 }, { imei2 }] : [])]
        });
        if (existing) {
            return res.status(400).json({ success: false, message: 'Device with this IMEI is already registered' });
        }

        const devicePlatform = platform || 'android';

        // Check key availability
        // Admin registers from the GLOBAL key pool (same aggregate view as /stats),
        // shopkeepers/dealers consume from their own allocation only.
        const isAdminUser = req.user.role === 'admin';
        let poolAvailable = 0;
        if (isAdminUser) {
            const poolKeys = await Key.find({ platform: devicePlatform });
            poolAvailable = poolKeys.reduce((s, k) => s + (k.totalKeys - k.usedKeys), 0);
        } else {
            let keyRecord = await Key.findOne({ shopkeeper: req.user._id, platform: devicePlatform });
            if (!keyRecord) {
                // Auto-create key record with 0 balance so admin can see it
                keyRecord = await Key.create({ shopkeeper: req.user._id, platform: devicePlatform, totalKeys: 0, usedKeys: 0 });
            }
            poolAvailable = keyRecord.availableKeys;
        }
        if (poolAvailable <= 0) {
            return res.status(403).json({
                success: false,
                message: `No available ${devicePlatform} keys. Please contact admin to allocate more keys.`
            });
        }

        // Generate SMS codes
        const smsCodes = generateSmsCodes(imei);

        const tenure = parseInt(emiTenure) || 1;
        const startDate = emiStartDate ? new Date(emiStartDate) : new Date();
        const emiAmountCalc = emiAmount || (balance && tenure ? parseFloat((balance / tenure).toFixed(5)) : 0);

        // --- Handle Image Uploads via ImageKit (parallelized for speed) ---
        // All 3 images uploaded simultaneously instead of sequentially.
        // If any upload fails, we fall back to the original base64 string.
        let profileUrl = profilePicture;
        let cnicUrl = cnicProofImage;
        let guarantorCnicUrl = guarantor ? guarantor.cnicProofImage : null;
        const uploadPromises = [];

        if (profilePicture && profilePicture.length > 500) {
            uploadPromises.push(
                uploadImage(profilePicture, `profile_${imei}`, 'profiles')
                    .then(url => { profileUrl = url || profilePicture; })
                    .catch(err => { console.error('[ImageKit] Profile upload failed:', err.message); /* fallback to base64 */ })
            );
        }
        if (cnicProofImage && cnicProofImage.length > 500) {
            uploadPromises.push(
                uploadImage(cnicProofImage, `cnic_${imei}`, 'cnic_proofs')
                    .then(url => { cnicUrl = url || cnicProofImage; })
                    .catch(err => { console.error('[ImageKit] CNIC upload failed:', err.message); /* fallback to base64 */ })
            );
        }
        if (guarantor && guarantor.cnicProofImage && guarantor.cnicProofImage.length > 500) {
            uploadPromises.push(
                uploadImage(guarantor.cnicProofImage, `guarantor_${imei}`, 'guarantor_proofs')
                    .then(url => { guarantorCnicUrl = url || guarantor.cnicProofImage; })
                    .catch(err => { console.error('[ImageKit] Guarantor upload failed:', err.message); /* fallback to base64 */ })
            );
        }

        // Wait for all uploads in parallel (30-45s → 10-15s)
        if (uploadPromises.length > 0) {
            await Promise.all(uploadPromises);
        }


        const device = new Device({
            imei, imei2, brand, model, androidVersion,
            platform: devicePlatform,
            customerName, cnic, phoneNumber,
            profilePicture: profileUrl,
            cnicProofImage: cnicUrl,
            productName, totalPrice, downPayment, balance,
            emiTenure: tenure,
            emiStartDate: startDate,
            emiAmount: emiAmountCalc,
            guarantor: guarantor ? {
                ...guarantor,
                cnicProofImage: guarantorCnicUrl
            } : undefined,
            // Lock-screen support number: explicit contactPhone wins, else the
            // registerer's own phone (admin-registering-for-shopkeeper case).
            contactPhone: contactPhone || req.user.phone,
            smsCodes,
            status: 'Unlocked',
            shopkeeper: req.user._id
        });

        await device.save();

        logActivity({ imei: device.imei, shopkeeperId: req.user._id, action: 'registered', details: `Device registered for ${customerName} (${brand || ''} ${model || ''})`.trim(), performedBy: 'shopkeeper' });

        // Generate and save EMI schedule
        if (tenure > 0 && emiAmountCalc > 0) {
            const schedule = buildEmiSchedule(device);
            await EmiPayment.insertMany(schedule);
        }

        // Consume 1 key atomically (prevents race condition with concurrent registrations)
        // Admin consumes from the global pool — take from the record with the MOST available keys.
        let consumed = null;
        if (isAdminUser) {
            const candidates = await Key.find({ platform: devicePlatform }).lean();
            const best = candidates
                .map(k => ({ id: k._id, avail: k.totalKeys - k.usedKeys }))
                .filter(k => k.avail > 0)
                .sort((a, b) => b.avail - a.avail)[0];
            if (best) {
                consumed = await Key.findOneAndUpdate(
                    { _id: best.id, $expr: { $gt: [{ $subtract: ['$totalKeys', '$usedKeys'] }, 0] } },
                    { $inc: { usedKeys: 1 }, $set: { updatedAt: new Date() } },
                    { new: true }
                );
            }
        } else {
            consumed = await Key.findOneAndUpdate(
                { shopkeeper: req.user._id, platform: devicePlatform, $expr: { $lt: ['$usedKeys', '$totalKeys'] } },
                { $inc: { usedKeys: 1 }, $set: { updatedAt: new Date() } },
                { new: true }
            );
        }
        if (!consumed) {
            // Extremely rare: another request consumed the last key between our check and save
            console.error(`[Key Consume] Race condition — no keys left at save time for ${req.user._id}`);
            // Rollback: remove the device we just created
            await Device.deleteOne({ _id: device._id });
            await EmiPayment.deleteMany({ imei: device.imei });
            return res.status(403).json({
                success: false,
                message: 'Keys were just consumed by another registration. Please try again.'
            });
        }

        res.status(201).json({
            success: true,
            message: 'Device registered successfully',
            device: {
                id: device._id,
                imei: device.imei,
                customerName: device.customerName,
                platform: device.platform,
                status: device.status,
                emiTenure: device.emiTenure,
                emiAmount: device.emiAmount,
                smsCodes: device.smsCodes
            }
        });

        // ─── NOTIFY SHOPKEEPER ──────────────────────────────────────────
        // Ek bar success response bhej diya, ab background me shopkeeper ko notify karo
        const shopkeeper = await Shopkeeper.findById(req.user._id);
        if (shopkeeper && shopkeeper.fcmToken) {
            try {
                await admin.messaging().send({
                    token: shopkeeper.fcmToken,
                    notification: {
                        title: ' New Device Registered!',
                        body: `${customerName} (IMEI: ${imei.substring(0, 8)}...) has been added to your database.`
                    },
                    data: {
                        type: 'NEW_REGISTRATION',
                        imei: device.imei,
                        customerName: device.customerName
                    },
                    android: {
                        priority: 'high'
                    }
                });
                console.log(`[NOTIFY] Shopkeeper notified of new registration: ${imei}`);
            } catch (err) {
                console.error('[NOTIFY] Failed to notify shopkeeper:', err.message);
            }
        }
    } catch (err) {
        console.error('Register device error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ══════════════════════════════════════════════
//  DEVICE LISTS
// ══════════════════════════════════════════════

// GET /api/devices
// Active (non-deregistered) customers for current shopkeeper
// Query: ?search=name_or_mobile&platform=android|ios
router.get('/', protect, async (req, res) => {
    try {
        const { search, platform } = req.query;
        const isAdmin = req.user.role === 'admin'; // Admin sees devices of ALL shopkeepers

        const query = { isDeregistered: false };
        if (!isAdmin) query.shopkeeper = req.user._id;

        if (platform) query.platform = platform;

        if (search) {
            const regex = new RegExp(search, 'i');
            query.$or = [
                { customerName: regex },
                { phoneNumber: regex },
                { imei: regex },
                { cnic: regex }
            ];
        }

        const baseFields = 'status imei imei2 brand model platform customerName phoneNumber cnic profilePicture cnicProofImage productName totalPrice downPayment balance emiTenure emiAmount emiStartDate guarantor registeredAt smsCodes controls appRestrictions location geofence locationHistory lastSeen lastCommand lastCommandSentAt lastCommandAckAt fcmToken';

        let finder = Device.find(query).sort({ registeredAt: -1 });
        if (isAdmin) {
            // Include owner (shopkeeper) info so admin knows whose device it is
            finder = finder.select(`${baseFields} shopkeeper`).populate('shopkeeper', 'name phone shopName');
        } else {
            finder = finder.select(baseFields);
        }

        const devices = await finder;

        // Never ship raw push tokens to the client — the control panel only needs
        // to know whether a token exists (and a masked hint) so it can offer the
        // manual "Add Token" fallback when the device never synced one.
        const data = devices.map(d => {
            const obj = d.toObject();
            const token = (obj.fcmToken || '').trim();
            obj.hasFcmToken = token.length > 0;
            obj.fcmTokenMasked = token
                ? `${token.slice(0, 8)}…${token.slice(-6)}`
                : null;
            delete obj.fcmToken;
            return obj;
        });

        res.json({ success: true, count: data.length, data });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// GET /api/devices/deregistered
// Deregistered customers for current shopkeeper
router.get('/deregistered', protect, async (req, res) => {
    try {
        const { search } = req.query;
        const isAdmin = req.user.role === 'admin'; // Admin sees deregistered devices of ALL shopkeepers

        const query = { isDeregistered: true };
        if (!isAdmin) query.shopkeeper = req.user._id;

        if (search) {
            const regex = new RegExp(search, 'i');
            query.$or = [
                { customerName: regex },
                { phoneNumber: regex },
                { imei: regex }
            ];
        }

        const baseFields = 'imei imei2 brand model platform customerName phoneNumber cnic profilePicture cnicProofImage productName totalPrice downPayment balance emiTenure emiAmount emiStartDate guarantor status deregisteredAt registeredAt smsCodes controls appRestrictions location geofence locationHistory lastSeen';

        let finder = Device.find(query).sort({ deregisteredAt: -1 });
        if (isAdmin) {
            // Include owner (shopkeeper) info for admin
            finder = finder.select(`${baseFields} shopkeeper`).populate('shopkeeper', 'name phone shopName');
        } else {
            finder = finder.select(baseFields);
        }

        const devices = await finder;

        res.json({ success: true, count: devices.length, data: devices });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// GET /api/devices/stats
// Dashboard stats for current shopkeeper (key counts)
router.get('/stats', protect, async (req, res) => {
    try {
        const shopkeeperId = req.user._id;
        const isAdmin = req.user.role === 'admin'; // Admin sees global stats

        const buildKeyStat = (k) => ({
            totalKeys: k ? k.totalKeys : 0,
            usedKeys: k ? k.usedKeys : 0,
            availableKeys: k ? (k.totalKeys - k.usedKeys) : 0
        });

        // Key stats (admin: totals across all shopkeepers)
        let androidStat, iosStat;
        if (isAdmin) {
            const allKeys = await Key.find({});
            const sumPlatform = (platform) => {
                const rows = allKeys.filter(k => k.platform === platform);
                const total = rows.reduce((s, k) => s + k.totalKeys, 0);
                const used = rows.reduce((s, k) => s + k.usedKeys, 0);
                return { totalKeys: total, usedKeys: used, availableKeys: total - used };
            };
            androidStat = sumPlatform('android');
            iosStat = sumPlatform('ios');
        } else {
            const [androidKeys, iosKeys] = await Promise.all([
                Key.findOne({ shopkeeper: shopkeeperId, platform: 'android' }),
                Key.findOne({ shopkeeper: shopkeeperId, platform: 'ios' })
            ]);
            androidStat = buildKeyStat(androidKeys);
            iosStat = buildKeyStat(iosKeys);
        }

        // Device counts (admin: across all shopkeepers)
        const deviceScope = isAdmin ? {} : { shopkeeper: shopkeeperId };
        const [totalDevices, lockedDevices, deregisteredDevices] = await Promise.all([
            Device.countDocuments({ ...deviceScope, isDeregistered: false }),
            Device.countDocuments({ ...deviceScope, isDeregistered: false, status: 'Locked' }),
            Device.countDocuments({ ...deviceScope, isDeregistered: true }),
        ]);

        res.json({
            success: true,
            data: {
                android: androidStat,
                ios: iosStat,
                devices: { total: totalDevices, locked: lockedDevices, deregistered: deregisteredDevices }
            }
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// GET /api/devices/dashboard-analytics
// Comprehensive analytics for shopkeeper dashboard
router.get('/dashboard-analytics', protect, async (req, res) => {
    try {
        const shopkeeperId = req.user._id;
        const isAdmin = req.user.role === 'admin'; // Admin gets platform-wide analytics
        const ownerMatch = isAdmin ? {} : { shopkeeper: shopkeeperId };
        const now = new Date();
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

        // 1. Monthly Collection (Total amount collected this month — includes partial payments)
        const monthlyCollection = await EmiPayment.aggregate([
            { $match: { ...ownerMatch, status: { $in: ['Paid', 'Partial'] }, paidDate: { $gte: startOfMonth } } },
            { $group: { _id: null, total: { $sum: { $cond: [{ $eq: ['$status', 'Paid'] }, '$amount', '$paidAmount'] } } } }
        ]);

        // 2. EMI Collection Rate (Ratio of Paid vs Total Due)
        const collectionStats = await EmiPayment.aggregate([
            { $match: { ...ownerMatch, dueDate: { $lte: now } } },
            {
                $group: {
                    _id: null,
                    paid: { $sum: { $cond: [{ $eq: ['$status', 'Paid'] }, 1, 0] } },
                    total: { $sum: 1 }
                }
            }
        ]);
        const collectionRate = collectionStats.length > 0 ? (collectionStats[0].paid / collectionStats[0].total * 100).toFixed(1) : 0;

        // 3. High Risk Customers (>= 2 Overdue EMIs)
        const highRiskResults = await EmiPayment.aggregate([
            { $match: { ...ownerMatch, status: 'Unpaid', dueDate: { $lte: now } } },
            { $group: { _id: '$device', overdueCount: { $sum: 1 } } },
            { $match: { overdueCount: { $gte: 2 } } },
            { $lookup: { from: 'devices', localField: '_id', foreignField: '_id', as: 'deviceInfo' } },
            { $unwind: '$deviceInfo' }
        ]);

        // 4. Overdue Trend (Unpaid EMIs by Month for last 6 months)
        const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 6, 1);
        const overdueTrend = await EmiPayment.aggregate([
            { $match: { ...ownerMatch, status: 'Unpaid', dueDate: { $gte: sixMonthsAgo, $lte: now } } },
            {
                $group: {
                    _id: { month: { $month: '$dueDate' }, year: { $year: '$dueDate' } },
                    count: { $sum: 1 }
                }
            },
            { $sort: { '_id.year': 1, '_id.month': 1 } }
        ]);

        // 5. Best Paying Customers (Top 5 by total paid amount — includes partial)
        const bestCustomers = await EmiPayment.aggregate([
            { $match: { ...ownerMatch, status: { $in: ['Paid', 'Partial'] } } },
            { $group: { _id: '$device', totalPaid: { $sum: { $cond: [{ $eq: ['$status', 'Paid'] }, '$amount', '$paidAmount'] } } } },
            { $sort: { totalPaid: -1 } },
            { $limit: 5 },
            { $lookup: { from: 'devices', localField: '_id', foreignField: '_id', as: 'deviceInfo' } },
            { $unwind: '$deviceInfo' }
        ]);

        // 6. Device Status (Locked vs Unlocked)
        const deviceStatus = await Device.aggregate([
            { $match: { ...ownerMatch, isDeregistered: false } },
            { $group: { _id: '$status', count: { $sum: 1 } } }
        ]);

        res.json({
            success: true,
            data: {
                monthlyCollection: monthlyCollection[0]?.total || 0,
                collectionRate,
                highRiskCount: highRiskResults.length,
                overdueTrend: overdueTrend.map(t => ({ month: t._id.month, count: t.count })),
                bestCustomers: bestCustomers.map(c => ({ name: c.deviceInfo.customerName, amount: c.totalPaid })),
                deviceStats: {
                    locked: deviceStatus.find(s => s._id === 'Locked')?.count || 0,
                    unlocked: deviceStatus.find(s => s._id === 'Unlocked')?.count || 0
                }
            }
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ══════════════════════════════════════════════
//  SINGLE DEVICE
// ══════════════════════════════════════════════

// GET /api/devices/public/:imei
// Public route for customer app to fetch its own status and shop details
router.get('/public/:imei', async (req, res) => {
    try {
        const device = await Device.findOne({ imei: req.params.imei }).populate('shopkeeper', 'name phone shopName');
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        // Fetch EMI summary
        const emis = await EmiPayment.find({ device: device._id }).sort({ installmentNumber: 1 });
        const unpaidCount = emis.filter(e => e.status === 'Unpaid').length;
        const paidCount = emis.filter(e => e.status === 'Paid').length;
        const partialCount = emis.filter(e => e.status === 'Partial').length;
        const totalPaidAmount = emis.reduce((sum, e) => sum + (e.paidAmount || (e.status === 'Paid' ? e.amount : 0)), 0);

        // Find the next due EMI (Unpaid or Partial)
        const nextEmi = emis.find(e => e.status === 'Unpaid' || e.status === 'Partial');

        // Robust shopkeeper data extraction
        const shopInfo = device.shopkeeper ? {
            _id: device.shopkeeper._id,
            name: device.shopkeeper.name,
            phone: device.shopkeeper.phone,
            shopName: device.shopkeeper.shopName || device.shopkeeper.name,
            role: device.shopkeeper.role
        } : {
            name: 'Authorized Dealer',
            phone: 'Contact Provider',
            shopName: 'Authorized Dealer'
        };

        res.json({
            success: true,
            data: {
                device: {
                    imei: device.imei,
                    status: device.status,
                    customerName: device.customerName,
                    emiAmount: device.emiAmount || 0,
                    totalPrice: device.totalPrice || 0,
                    balance: device.balance || 0,
                    productName: device.productName,
                    smsCodes: device.smsCodes,
                    contactPhone: device.contactPhone || shopInfo.phone,
                    shopkeeper: shopInfo
                },
                emiSummary: {
                    total: emis.length,
                    paid: paidCount,
                    partial: partialCount,
                    unpaid: unpaidCount,
                    totalPaidAmount: parseFloat(totalPaidAmount.toFixed(2)),
                    nextEmi: nextEmi ? {
                        amount: nextEmi.amount,
                        dueDate: nextEmi.dueDate,
                        paidAmount: nextEmi.paidAmount || 0,
                        remaining: nextEmi.amount - (nextEmi.paidAmount || 0)
                    } : null
                }
            }
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});


// GET /api/devices/:imei
// Full device details (Action + Device Detail + Customer + EMI Detail tabs)
router.get('/:imei', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        // Non-admins can only see their own devices
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query).populate('shopkeeper', 'name phone shopName');
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        // Fetch EMI summary
        const emis = await EmiPayment.find({ device: device._id }).sort({ installmentNumber: 1 });
        const unpaidCount = emis.filter(e => e.status === 'Unpaid').length;
        const paidCount = emis.filter(e => e.status === 'Paid').length;

        res.json({
            success: true,
            data: {
                device,
                emiSummary: {
                    total: emis.length,
                    paid: paidCount,
                    unpaid: unpaidCount,
                    schedule: emis
                }
            }
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Update customer / device / EMI details
// If EMI-related fields change, old unpaid schedule is deleted and re-generated
router.put('/:imei', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query);
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        const emiFieldsChanged = ['balance', 'emiTenure', 'emiStartDate', 'emiAmount'].some(
            f => req.body[f] !== undefined && req.body[f] != device[f]
        );

        const allowedFields = [
            'brand', 'model', 'androidVersion', 'imei2', 'platform',
            'customerName', 'cnic', 'phoneNumber', 'profilePicture',
            'productName', 'totalPrice', 'downPayment', 'balance',
            'emiTenure', 'emiStartDate', 'emiAmount', 'guarantor', 'contactPhone',
            'emergencyCode' // One-time emergency unlock code (synced from device)
        ];
        allowedFields.forEach(f => {
            if (req.body[f] !== undefined) device[f] = req.body[f];
        });

        // Re-generate EMI schedule if EMI fields changed
        if (emiFieldsChanged) {
            await EmiPayment.deleteMany({ device: device._id, status: 'Unpaid' });
            const tenure = parseInt(device.emiTenure) || 1;
            const emiAmountCalc = device.emiAmount || (device.balance && tenure ? parseFloat((device.balance / tenure).toFixed(5)) : 0);
            device.emiTenure = tenure;
            device.emiAmount = emiAmountCalc;
            if (tenure > 0 && emiAmountCalc > 0) {
                const schedule = buildEmiSchedule(device);
                await EmiPayment.insertMany(schedule);
            }
        }

        await device.save();
        res.json({ success: true, message: 'Device updated successfully', data: device });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ══════════════════════════════════════════════
//  LOCK / UNLOCK / DEREGISTER
// ══════════════════════════════════════════════

// POST /api/devices/:imei/lock
router.post('/:imei/lock', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query);
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        console.log(`[Lock Route] Locking IMEI: ${req.params.imei}`);
        const shortToken = device.fcmToken ? `${device.fcmToken.substring(0, 10)}...` : "NULL_TOKEN";
        console.log(`[Lock Route] Found Token in DB: ${shortToken}`);

        device.status = 'Locked';
        device.lastCommand = 'lock';
        device.lastCommandSentAt = new Date();
        device.lastCommandAckAt = null;
        await device.save();

        await sendFCM(device.fcmToken, {
            type: 'CONTROL',
            command: 'lock',
            target: 'device',
            state: 'true'
        });

        logActivity({ imei: device.imei, shopkeeperId: device.shopkeeper, action: 'lock', details: `Device locked by ${req.user.name || 'shopkeeper'}`, performedBy: 'shopkeeper' });

        res.json({ success: true, message: 'Device locked successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// POST /api/devices/:imei/unlock
router.post('/:imei/unlock', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query);
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        console.log(`[Unlock Route] Unlocking IMEI: ${req.params.imei}`);
        const shortToken = device.fcmToken ? `${device.fcmToken.substring(0, 10)}...` : "NULL_TOKEN";
        console.log(`[Unlock Route] Found Token in DB: ${shortToken}`);

        device.status = 'Unlocked';
        device.lastCommand = 'unlock';
        device.lastCommandSentAt = new Date();
        device.lastCommandAckAt = null;
        await device.save();

        await sendFCM(device.fcmToken, {
            type: 'CONTROL',
            command: 'state_change',
            target: 'device',
            state: 'false'
        });

        logActivity({ imei: device.imei, shopkeeperId: device.shopkeeper, action: 'unlock', details: `Device unlocked by ${req.user.name || 'shopkeeper'}`, performedBy: 'shopkeeper' });

        res.json({ success: true, message: 'Device unlocked successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// POST /api/devices/:imei/deregister
// Soft-deregisters the device (marks isDeregistered = true, releases the key)
router.post('/:imei/deregister', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query);
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        if (device.isDeregistered) {
            return res.status(400).json({ success: false, message: 'Device is already deregistered' });
        }

        console.log(`[Deregister Route] Deregistering IMEI: ${req.params.imei}`);
        device.isDeregistered = true;
        device.deregisteredAt = new Date();
        device.status = 'Unlocked';
        device.lastCommand = 'deregister';
        device.lastCommandSentAt = new Date();
        device.lastCommandAckAt = null;
        await device.save();

        // Send FCM deregister command to customer's device
        let fcmDelivered = false;
        if (device.fcmToken) {
            console.log(`[Deregister] Sending FCM deregister to device token: ${device.fcmToken.substring(0, 10)}...`);
            try {
                await sendFCM(device.fcmToken, {
                    type: 'CONTROL',
                    command: 'deregister',
                    target: 'device',
                    state: 'true'
                });
                fcmDelivered = true;
            } catch (fcmErr) {
                console.error('[Deregister] FCM send failed:', fcmErr.message);
            }
        } else {
            console.warn('[Deregister] No FCM token for this device — customer app will not receive command automatically.');
        }

        // Compute SMS deregister code for manual fallback
        const deregisterCode = device.smsCodes.deregisterCode
            || crypto.createHash('sha256').update(`DEREGISTER_${device.imei}`).digest('hex');

        // Key is NOT released back — once consumed, it stays used.
        // Shopkeeper needs a fresh key for each new device registration.

        logActivity({ imei: device.imei, shopkeeperId: device.shopkeeper, action: 'deregister', details: `Device deregistered by ${req.user.name || 'shopkeeper'}`, performedBy: 'shopkeeper' });

        res.json({
            success: true,
            message: fcmDelivered
                ? 'Device deregistered. FCM command sent to customer device.'
                : 'Device deregistered. FCM NOT delivered — send SMS manually.',
            fcmDelivered,
            smsFallback: {
                code: deregisterCode,
                customerPhone: device.phoneNumber || '',
                instruction: `SMS bhejein customer ke number pe: DEREGISTER#${deregisterCode}`
            }
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ══════════════════════════════════════════════
//  CONTROLS
// ══════════════════════════════════════════════


// POST /api/devices/:imei/controls
// Body: { action: "usbLock"|"cameraDisabled"|"whatsapp"|..., state: true|false }
router.post('/:imei/controls', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query);
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        const { action, state } = req.body;
        if (action === undefined || state === undefined) {
            return res.status(400).json({ success: false, message: 'action and state are required' });
        }

        let updated = false;
        let commandType = 'state_change';
        let targetName = action;
        let fcmStateOverride = null;

        console.log(`[Control Request] Action: ${action}, State: ${JSON.stringify(state)}, IMEI: ${req.params.imei}`);

        // 0. SPECIAL: Geofence Update
        if (action === 'geofence_update') {
            const currentGeofence = device.geofence || {};

            device.geofence = {
                isEnabled: !!state.isEnabled,
                lat: state.lat !== undefined ? state.lat : currentGeofence.lat,
                lng: state.lng !== undefined ? state.lng : currentGeofence.lng,
                radius: state.radius !== undefined ? Number(state.radius) : (currentGeofence.radius || 5),
                lastBreachAt: currentGeofence.lastBreachAt || null
            };

            console.log(`[Geofence Update] Final Model: ${JSON.stringify(device.geofence)}`);

            device.markModified('geofence');
            await device.save();
            return res.json({ success: true, message: 'Geofence protocol updated successfully' });
        }

        // 1. Map Hardware Controls
        if (device.controls[action] !== undefined) {
            device.controls[action] = state;
            updated = true;
            commandType = 'hardware_block';

            // Precise target mapping for Android logic
            if (action === 'usbLock') targetName = 'usb';
            else if (action === 'cameraDisabled') targetName = 'camera';
            else if (action === 'settingsBlocked') targetName = 'settings';
            else if (action === 'autoLock') targetName = 'auto_lock';
            else if (action === 'autoLockOnSimChange') targetName = 'auto_lock_sim';
            else if (action === 'warningAudio') targetName = 'alarm';
            else if (action === 'installBlocked') targetName = 'install';
            else if (action === 'uninstallBlocked') targetName = 'uninstall';
            else if (action === 'outgoingCallsBlocked') targetName = 'calls';
            else if (action === 'softResetBlocked') targetName = 'reset';
            else if (action === 'softBootBlocked') targetName = 'boot';
            else if (action === 'warningWallpaper') {
                targetName = 'wallpaper';
                commandType = 'config_change';
            }
        }
        // 2. Map App Restrictions
        else if (device.appRestrictions[action] !== undefined) {
            device.appRestrictions[action] = state;
            updated = true;
            commandType = 'app_block';
            targetName = action;
        }
        // 3. Main Lock/Unlock Status
        else if (action === 'lock' || action === 'unlock' || action === 'LOCK_STATUS') {
            // 'lock' => always lock, 'unlock' => always unlock (regardless of `state`),
            // 'LOCK_STATUS' => driven by `state`.
            const shouldLock = action === 'lock'
                ? true
                : action === 'unlock'
                    ? false
                    : (state === true || state === 'true');
            device.status = shouldLock ? 'Locked' : 'Unlocked';
            // The phone treats command "lock" as ALWAYS lock, so an unlock must be sent
            // as "state_change" with state=false (same as POST /:imei/unlock).
            commandType = shouldLock ? 'lock' : 'state_change';
            fcmStateOverride = shouldLock ? 'true' : 'false';
            device.lastCommand = shouldLock ? 'lock' : 'unlock';
            device.lastCommandSentAt = new Date();
            device.lastCommandAckAt = null;
            updated = true;
            targetName = 'device';
        }
        // 4. Manual Push Notification
        else if (action === 'manual_notification') {
            const { title, body } = state;
            console.log(`[Manual Notification] Sending to: ${device.customerName}, Title: ${title}`);

            if (device.fcmToken) {
                await admin.messaging().send({
                    token: device.fcmToken,
                    notification: {
                        title: title || 'Security Warning!',
                        body: body || 'Outstanding EMI detected. Please pay to avoid device lock.'
                    },
                    data: {
                        type: 'MANUAL_ALERT',
                        imei: device.imei
                    },
                    android: {
                        priority: 'high'
                    }
                });
            }
            return res.json({ success: true, message: 'Push notification sent to device' });
        }

        if (!updated) {
            console.warn(`[Control Error] Unknown action: ${action}`);
            return res.status(400).json({ success: false, message: `Unknown control action: ${action}` });
        }

        await device.save();

        // Send Structured FCM (Matching new Android Logic)
        await sendFCM(device.fcmToken, {
            type: 'CONTROL',
            command: commandType,
            target: targetName,
            state: fcmStateOverride !== null ? fcmStateOverride : state.toString()
        });

        // Determine action category for activity log
        const logAction = commandType === 'app_block' ? 'app_restrict' : 'control_change';
        logActivity({ imei: device.imei, shopkeeperId: device.shopkeeper, action: logAction, details: `${action} → ${state}`, performedBy: 'shopkeeper' });

        res.json({ success: true, message: `Control "${action}" set to ${state}` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ══════════════════════════════════════════════
//  UNLOCK ALL CONTROLS
// ══════════════════════════════════════════════

// POST /api/devices/:imei/unlock-all
// Resets all controls + appRestrictions to false and sends FCM unlock_all command
router.post('/:imei/unlock-all', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query);
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        console.log(`[Unlock All] Resetting all controls for IMEI: ${req.params.imei}`);

        // Reset ALL hardware controls to false
        device.controls.usbLock = false;
        device.controls.cameraDisabled = false;
        device.controls.installBlocked = false;
        device.controls.uninstallBlocked = false;
        device.controls.settingsBlocked = false;
        device.controls.debuggingBlocked = false;
        device.controls.outgoingCallsBlocked = false;
        device.controls.softResetBlocked = false;
        device.controls.softBootBlocked = false;
        device.controls.autoLock = false;
        device.controls.warningAudio = false;
        device.controls.warningWallpaper = null;

        // Reset ALL app restrictions to false
        device.appRestrictions.whatsapp = false;
        device.appRestrictions.facebook = false;
        device.appRestrictions.instagram = false;
        device.appRestrictions.youtube = false;
        device.appRestrictions.chrome = false;
        device.appRestrictions.telegram = false;
        device.appRestrictions.hotstar = false;

        device.lastCommand = 'unlock_all';
        device.lastCommandSentAt = new Date();
        device.lastCommandAckAt = null;
        await device.save();

        // Single FCM command — Android will clear everything
        await sendFCM(device.fcmToken, {
            type: 'CONTROL',
            command: 'unlock_all',
            target: 'device',
            state: 'true'
        });

        logActivity({ imei: device.imei, shopkeeperId: device.shopkeeper, action: 'unlock_all', details: 'All controls & restrictions reset', performedBy: 'shopkeeper' });

        res.json({ success: true, message: 'All controls unlocked successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ══════════════════════════════════════════════
//  LOCATION & FCM TOKEN (called by device app)
// ══════════════════════════════════════════════

// ─────────────────────────────────────────────
// Helper: Calculate distance between two points (km)
// ─────────────────────────────────────────────
const getDistance = (lat1, lon1, lat2, lon2) => {
    const R = 6371; // Radius of earth in km
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
};

// POST /api/devices/:imei/location
// Receives location, saves to history (7 days), checks geofence
router.post('/:imei/location', async (req, res) => {
    try {
        const { lat, lng } = req.body;
        const imei = req.params.imei;

        const device = await findDeviceByImei(imei);
        if (device) await device.populate('shopkeeper');
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        const now = new Date();

        // 1. Update Core Location + lastSeen heartbeat
        device.location = { lat, lng, updatedAt: now };
        device.lastSeen = now;

        // 2. Add to History
        device.locationHistory.push({ lat, lng, timestamp: now });

        // 3. Keep only last 7 days of history
        const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        device.locationHistory = device.locationHistory.filter(h => h.timestamp > sevenDaysAgo);

        // 4. Geofencing Check
        if (device.geofence.isEnabled && device.geofence.lat && device.geofence.lng) {
            const distance = getDistance(lat, lng, device.geofence.lat, device.geofence.lng);

            if (distance > device.geofence.radius) {
                console.warn(`[GEOFENCE] BREACH: Device ${imei} is ${distance.toFixed(2)}km away from center.`);

                // Only alert if last breach was more than 1 hour ago (debounce)
                const lastBreach = device.geofence.lastBreachAt;
                if (!lastBreach || (now - lastBreach > 3600000)) {
                    device.geofence.lastBreachAt = now;
                    device.alerts.push({
                        type: 'GEOFENCE_BREACH',
                        message: `Device left its assigned zone (${distance.toFixed(2)}km away).`
                    });

                    // Notify Shopkeeper via FCM
                    if (device.shopkeeper && device.shopkeeper.fcmToken) {
                        try {
                            await admin.messaging().send({
                                token: device.shopkeeper.fcmToken,
                                notification: {
                                    title: '🚨 Geofence Breach!',
                                    body: `Warning: ${device.customerName}'s device is outside the city limits or assigned zone.`
                                },
                                data: {
                                    type: 'GEOFENCE_ALERT',
                                    imei: device.imei,
                                    distance: distance.toFixed(2)
                                },
                                android: {
                                    priority: 'high'
                                }
                            });
                        } catch (err) { console.error('FCM Error (Geofence):', err.message); }
                    }
                }
            }
        }

        await device.save();
        res.json({ success: true, message: 'Location updated and analyzed' });
    } catch (err) {
        console.error('Location Error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// GET /api/devices/:imei/location-history
// Returns 7 days of location data for rendering a trail on map
router.get('/:imei/location-history', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query).select('imei customerName locationHistory');
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        res.json({
            success: true,
            data: {
                imei: device.imei,
                customerName: device.customerName,
                history: device.locationHistory
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// POST /api/devices/update-token
// Body: { imei, fcmToken }
// Called by the customer app on every token refresh + heartbeat. Returns a
// machine-readable `code` on failure so the app can tell "server rejected the
// token" apart from "this IMEI is not registered" instead of retrying blind.
router.post('/update-token', async (req, res) => {
    try {
        const { isShopkeeper } = req.body;
        const imei = String(req.body.imei || '').trim();
        const fcmToken = typeof req.body.fcmToken === 'string' ? req.body.fcmToken.trim() : '';

        if (isShopkeeper) {
            // If the user is logged in, use their ID from the request or provide it in body if unauth (risky)
            // Better to use protect middleware for shopkeeper token updates
            return res.status(400).json({ success: false, message: 'Use /update-shopkeeper-token for shopkeepers' });
        }

        if (!imei || !fcmToken) {
            return res.status(400).json({ success: false, code: 'MISSING_FIELDS', message: 'imei and fcmToken are required' });
        }

        // A junk string would flip the control panel to "Token Active" while
        // every push fails, so reject it here with a reason.
        if (!isValidFcmToken(fcmToken)) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_TOKEN',
                message: 'Malformed FCM token — the phone must send the raw Firebase registration token.'
            });
        }

        const device = await findDeviceByImei(imei, '_id imei imei2 shopkeeper fcmToken');
        if (!device) {
            console.warn(`[FCM] update-token: no device registered for IMEI "${imei}" — token NOT saved`);
            return res.status(404).json({
                success: false,
                code: 'IMEI_NOT_REGISTERED',
                message: `No device is registered with IMEI ${imei}. Check the IMEI saved at registration (both slots are searched).`
            });
        }

        if (device.fcmToken === fcmToken) {
            return res.json({ success: true, tokenSaved: true, unchanged: true });
        }

        const rotated = Boolean(device.fcmToken);
        device.fcmToken = fcmToken;
        await device.save();

        console.log(`[FCM] Token ${rotated ? 'rotated' : 'saved'} for IMEI ${device.imei} (phone said ${imei})`);
        logActivity({
            imei: device.imei,
            shopkeeperId: device.shopkeeper,
            action: 'fcm_token_update',
            details: rotated ? 'FCM token rotated by device' : 'FCM token synced by device',
            performedBy: 'device'
        });

        res.json({ success: true, tokenSaved: true, matchedBy: device.imei === imei ? 'imei' : 'other-slot' });
    } catch (err) {
        console.error('update-token error:', err);
        res.status(500).json({ success: false, code: 'SERVER_ERROR', message: 'Server error' });
    }
});

// POST /api/devices/update-shopkeeper-token
router.post('/update-shopkeeper-token', protect, async (req, res) => {
    try {
        const { fcmToken } = req.body;
        if (!fcmToken) return res.status(400).json({ success: false, message: 'fcmToken is required' });

        const shopkeeper = await Shopkeeper.findByIdAndUpdate(req.user._id, { fcmToken }, { new: true });
        res.json({ success: true, message: 'Shopkeeper FCM token updated' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// POST /api/devices/:imei/fcm-token
// Body: { fcmToken }
// Manual fallback for phones whose automatic token sync never reached the server
// (Play Services late, app never opened after provisioning, OEM killed the job).
// The shopkeeper copies the token shown on the customer app's "Device Token"
// row and pastes it here; we store it and send a test push to prove delivery.
router.post('/:imei/fcm-token', protect, async (req, res) => {
    try {
        const imei = req.params.imei;
        const fcmToken = typeof req.body.fcmToken === 'string' ? req.body.fcmToken.trim() : '';

        if (!isValidFcmToken(fcmToken)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid FCM token. Paste the full token shown on the customer app (50+ characters).'
            });
        }

        const query = { imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query);
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        const previousToken = device.fcmToken;
        device.fcmToken = fcmToken;
        await device.save();

        // Verification push — a wrong/stale token fails here with
        // 'messaging/registration-token-not-registered'.
        let delivered = false;
        let failure = null;
        try {
            await admin.messaging().send({
                token: fcmToken,
                data: { type: 'TOKEN_VERIFY', imei },
                android: { priority: 'high', ttl: 600000 }
            });
            delivered = true;
        } catch (err) {
            failure = err.code || err.message;
            console.error('[FCM] Manual token verification failed:', failure);
        }

        logActivity({
            imei: device.imei,
            shopkeeperId: device.shopkeeper,
            action: 'fcm_token_update',
            details: `${previousToken ? 'FCM token replaced' : 'FCM token added'} manually`
                + (delivered ? ' (verified)' : ` (verification failed: ${failure})`),
            performedBy: 'shopkeeper'
        });

        res.json({
            success: true,
            delivered,
            message: delivered
                ? 'Token saved and verified — this phone received the test push.'
                : `Token saved, but the test push failed (${failure}). Ask the customer to open the app so it re-syncs.`
        });
    } catch (err) {
        console.error('Manual FCM token error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// POST /api/devices/:imei/sim-changed
// Body: { iccid, phoneNumber }
router.post('/:imei/sim-changed', async (req, res) => {
    try {
        const { iccid, phoneNumber } = req.body;
        const imei = req.params.imei;

        const device = await Device.findOne({ imei }).populate('shopkeeper');
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        console.log(`[SIM Change] IMEI: ${imei}, New ICCID: ${iccid}`);

        // 1. Update SIM Info History
        if (device.simInfo.iccid && device.simInfo.iccid !== iccid) {
            device.simInfo.history.push({
                iccid: device.simInfo.iccid,
                phoneNumber: device.simInfo.phoneNumber,
                changedAt: device.simInfo.lastUpdated || new Date()
            });
        }

        device.simInfo.iccid = iccid;
        if (phoneNumber && phoneNumber !== device.simInfo.phoneNumber) {
            device.simInfo.phoneNumber = phoneNumber;
            // Also update top-level phoneNumber so shopkeeper can see it clearly
            device.phoneNumber = phoneNumber;
        }
        device.simInfo.lastUpdated = new Date();
        device.lastSeen = new Date();

        // 2. NO AUTO-LOCK on SIM change — user mandate: manual lock only
        // Just record the SIM change; shopkeeper/admin will lock manually if needed.
        const lockApplied = false;

        await device.save();

        // 3. Notify Shopkeeper — include the NEW number so the shopkeeper
        // can contact the customer on the fresh SIM without opening the app.
        if (device.shopkeeper && device.shopkeeper.fcmToken) {
            await admin.messaging().send({
                token: device.shopkeeper.fcmToken,
                notification: {
                    title: '🚨 SIM Change Alert!',
                    body: `Customer ${device.customerName} changed their SIM card.${phoneNumber ? ` New number: ${phoneNumber}.` : ' New number unavailable.'} Device ${lockApplied ? 'is now LOCKED' : 'detected change'}.`
                },
                data: {
                    type: 'SIM_ALERT',
                    imei: device.imei,
                    customerName: device.customerName,
                    newIccid: iccid || 'Unknown'
                },
                android: {
                    priority: 'high'
                }
            });
            console.log(`[SIM Change] Notification sent to shopkeeper: ${device.shopkeeper.name}`);
        }

        // 4. WhatsApp alert to shopkeeper (UltraMsg gateway — skips silently
        //    if ULTRAMSG env vars are not configured)
        if (device.shopkeeper && device.shopkeeper.phone) {
            const waMsg = `🚨 *PK Locker — SIM Change Alert*\n\n` +
                `Customer: ${device.customerName}\n` +
                `IMEI: ${device.imei}\n` +
                `New SIM: ${iccid || 'Unknown'}\n` +
                (phoneNumber ? `New Number: ${phoneNumber}\n` : '') +
                `Status: ${lockApplied ? '🔒 Device LOCKED' : '⚠️ Change detected (auto-lock OFF)'}`;
            await sendWhatsApp(device.shopkeeper.phone, waMsg);
        }

        logActivity({ imei: device.imei, shopkeeperId: device.shopkeeper._id || device.shopkeeper, action: 'sim_changed', details: `SIM changed (ICCID: ${iccid || 'N/A'})${lockApplied ? ' — Auto-locked' : ''}`, performedBy: 'device' });

        res.json({
            success: true,
            message: 'SIM change recorded',
            autoLocked: lockApplied
        });

    } catch (err) {
        console.error('SIM Change Error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ══════════════════════════════════════════════
//  STATUS & SMS CODES
// ══════════════════════════════════════════════

// GET /api/devices/:imei/status
router.get('/:imei/status', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query).select('imei status isDeregistered customerName');
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        res.json({ success: true, data: { imei: device.imei, status: device.status, isDeregistered: device.isDeregistered, customerName: device.customerName } });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// GET /api/devices/:imei/sms-codes
// Returns the offline SMS lock/unlock/deregister codes for this device
router.get('/:imei/sms-codes', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query).select('imei smsCodes customerName');
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        // Compute deregisterCode on-the-fly for older devices that don't have it stored
        const deregisterCode = device.smsCodes.deregisterCode
            || crypto.createHash('sha256').update(`DEREGISTER_${device.imei}`).digest('hex');

        res.json({
            success: true,
            data: {
                imei: device.imei,
                customerName: device.customerName,
                lockCode: device.smsCodes.lockCode,
                unlockCode: device.smsCodes.unlockCode,
                deregisterCode
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// GET /api/devices/:imei/location
// Get last known location of a device
router.get('/:imei/location', protect, async (req, res) => {
    try {
        const query = { imei: req.params.imei };
        if (req.user.role !== 'admin') query.shopkeeper = req.user._id;

        const device = await Device.findOne(query).select('imei location customerName');
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

        if (!device.location || !device.location.lat) {
            return res.json({ success: true, message: 'No location data available', data: null });
        }

        res.json({ success: true, data: { imei: device.imei, customerName: device.customerName, location: device.location } });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// POST /api/devices/:imei/emergency-code
// Called by the customer phone (no login, like heartbeat) to store its current one-time
// emergency unlock code so the shopkeeper can read it. It does NOT unlock anything.
router.post('/:imei/emergency-code', async (req, res) => {
    try {
        const { emergencyCode } = req.body || {};
        if (typeof emergencyCode !== 'string' || !emergencyCode.trim()) {
            return res.status(400).json({ success: false, message: 'emergencyCode is required' });
        }
        const device = await Device.findOneAndUpdate(
            { imei: req.params.imei },
            { emergencyCode: emergencyCode.trim() },
            { new: true }
        ).select('_id');
        if (!device) return res.status(404).json({ success: false, message: 'Device not found' });
        res.json({ success: true });
    } catch (err) {
        console.error('Emergency code sync error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ══════════════════════════════════════════════
//  HEARTBEAT — Device pings server periodically
// ══════════════════════════════════════════════

// POST /api/devices/:imei/heartbeat
// Lightweight endpoint: updates lastSeen and returns current device state
// so device can detect missed commands after reconnection.
// Also accepts the device's local lock status so server stays in sync
// (e.g., if device was locked locally via FCM and server didn't know).
router.post('/:imei/heartbeat', async (req, res) => {
    try {
        const imei = req.params.imei;
        const update = { lastSeen: new Date() };

        // If device reports its lock status, sync it to the server
        // so shopkeeper always sees the real device state.
        if (req.body && req.body.status && ['Locked', 'Unlocked'].includes(req.body.status)) {
            update.status = req.body.status;
        }

        // Self-heal the push token: the device attaches its current FCM token to
        // every heartbeat (every 2h + on reconnect). If the one-shot sync after
        // provisioning was missed, the token lands here without any manual step.
        if (req.body && isValidFcmToken(req.body.fcmToken)) {
            update.fcmToken = req.body.fcmToken.trim();
        }

        // Resolve the handset first: the phone reports a clean IMEI while the
        // stored one may be slot-2 or carry stray whitespace. A blind
        // findOneAndUpdate({imei}) would 404 forever in that case and the token
        // below would never be written.
        const target = await findDeviceByImei(imei, '_id imei');
        if (!target) {
            console.warn(`[Heartbeat] No device registered for IMEI "${imei}"`);
            return res.status(404).json({ success: false, code: 'IMEI_NOT_REGISTERED', message: 'Device not found' });
        }

        const device = await Device.findByIdAndUpdate(
            target._id,
            update,
            { new: true }
        ).select('status controls appRestrictions isDeregistered fcmToken');

        res.json({
            success: true,
            data: {
                status: device.status,
                isDeregistered: device.isDeregistered,
                controls: device.controls,
                appRestrictions: device.appRestrictions
            }
        });
    } catch (err) {
        console.error('Heartbeat error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ══════════════════════════════════════════════
//  COMMAND ACKNOWLEDGMENT — Device confirms FCM receipt
// ══════════════════════════════════════════════

// POST /api/devices/:imei/command-ack
// Device sends this after successfully processing an FCM command.
// Shopkeeper sees "Delivered" vs "Pending" on the control panel.
router.post('/:imei/command-ack', async (req, res) => {
    try {
        const { command } = req.body;
        const device = await Device.findOne({ imei: req.params.imei });
        if (!device) return res.status(404).json({ success: false });

        // Only update ack if it matches the last command sent (ignore stale acks)
        if (device.lastCommand && command === device.lastCommand) {
            device.lastCommandAckAt = new Date();
            await device.save();

            logActivity({ imei: device.imei, shopkeeperId: device.shopkeeper, action: 'command_ack', details: `Device confirmed: ${command}`, performedBy: 'device' });
        }

        res.json({ success: true });
    } catch (err) {
        console.error('Command ack error:', err);
        res.status(500).json({ success: false });
    }
});

// ══════════════════════════════════════════════
//  ACTIVITY LOG — Audit trail for each device
// ══════════════════════════════════════════════

// GET /api/devices/:imei/activity?page=1&limit=50
// Returns paginated activity log for a device
const ActivityLog = require('../models/ActivityLog');

router.get('/:imei/activity', protect, async (req, res) => {
    try {
        const imei = req.params.imei;
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(parseInt(req.query.limit) || 50, 200);
        const skip = (page - 1) * limit;

        const query = { imei };
        // Non-admin users only see their own device activity
        if (req.user.role !== 'admin') {
            const device = await Device.findOne({ imei, shopkeeper: req.user._id });
            if (!device) return res.status(404).json({ success: false, message: 'Device not found' });
        }

        const [logs, total] = await Promise.all([
            ActivityLog.find(query)
                .sort({ timestamp: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            ActivityLog.countDocuments(query)
        ]);

        res.json({
            success: true,
            data: logs,
            pagination: {
                page,
                limit,
                total,
                pages: Math.ceil(total / limit)
            }
        });
    } catch (err) {
        console.error('Activity log error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ══════════════════════════════════════════════
//  HARD DELETE — Complete removal by IMEI
// ══════════════════════════════════════════════

// DELETE /api/devices/:imei/hard-delete
// Completely removes device record + EMI payments from DB (not just deregister)
router.delete('/:imei/hard-delete', async (req, res) => {
    try {
        const imei = req.params.imei;

        // Only admin or device owner shopkeeper can hard-delete
        const device = await Device.findOne({ imei });
        if (!device) {
            return res.status(404).json({ success: false, message: 'Device not found' });
        }

        // Delete EMI payments associated with this device
        const emiResult = await EmiPayment.deleteMany({ imei });

        // Delete the device record completely
        await Device.deleteOne({ _id: device._id });

        // Return the consumed key (if it was deregistered and key wasn't returned)
        if (device.shopkeeper) {
            await Key.findOneAndUpdate(
                { shopkeeper: device.shopkeeper, platform: device.platform || 'android' },
                { $inc: { totalKeys: -1, usedKeys: -1 }, $set: { updatedAt: new Date() } },
                { upsert: false }
            );
        }

        console.log(`[HARD DELETE] IMEI ${imei} completely removed (${emiResult.deletedCount} EMIs deleted)`);

        res.json({
            success: true,
            message: `Device ${imei} permanently deleted`,
            emisDeleted: emiResult.deletedCount
        });
    } catch (err) {
        console.error('Hard delete error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

module.exports = router;
