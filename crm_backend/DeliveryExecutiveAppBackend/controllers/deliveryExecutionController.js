import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { getDeModels } from '../utils/deDbHelper.js';
import { generateInvoicePDF } from '../../utils/pdfGenerator.js';
import { sendPushNotification } from '../../services/firebaseNotificationService.js';
import { notifyDeliveryCompleted, notifyDeliveryFailed, notifyDeliveryRescheduled } from '../../services/adminNotificationService.js';
import StockMovementService from '../../services/stockMovementService.js';
import { updateSalesOrderStatus } from '../../controllers/salesOrderController.js';
import { uploadToCloudinary } from '../../utils/mediaStorage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Multer config for POD images
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(__dirname, '../../uploads/pod');
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, `pod-${uniqueSuffix}${path.extname(file.originalname)}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|webp|heic|pdf/;
    if (allowed.test(path.extname(file.originalname).toLowerCase()) && allowed.test(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only jpeg, jpg, png, webp, heic, pdf files allowed'));
    }
  },
});

export const uploadPOD = upload.array('podImages', 5);

// Helper: get models from request
const de = (req) => req.deModels;

// ─────────────────────────────────────────────────────────────
// REQUEST DELIVERY OTP (Executive calls this when arriving at dealer)
// Generates fresh OTP → sends FCM push to dealer
// ─────────────────────────────────────────────────────────────
export const requestDeliveryOTP = async (req, res) => {
  try {
    const { DeliveryAssignment, Dealer } = de(req);
    const { assignmentId } = req.params;

    const assignment = await DeliveryAssignment.findById(assignmentId)
      .populate('salesOrder', 'orderNumber totalAmount')
      .populate('dealer', 'name phone fcmToken');

    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found' });
    }

    // Verify executive owns this
    const executiveId = req.user.userId || req.user._id;
    if (assignment.deliveryExecutive.toString() !== executiveId.toString()) {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    // Check resend limit (max 3)
    const resendCount = assignment.otpResendCount || 0;
    if (resendCount >= 3) {
      return res.status(429).json({ success: false, message: 'Maximum OTP resend limit reached (3). Contact admin.' });
    }

    // Generate fresh 4-digit OTP
    const otp = String(Math.floor(1000 + Math.random() * 9000));

    // Save to assignment
    assignment.deliveryOTP = otp;
    assignment.otpGeneratedAt = new Date();
    assignment.otpResendCount = resendCount + 1;
    assignment.otpVerified = false;
    assignment.otpAttempts = 0;
    await assignment.save();

    // Send FCM push to dealer
    const dealer = assignment.dealer;
    if (dealer?.fcmToken) {
      await sendPushNotification({
        token: dealer.fcmToken,
        title: `🔑 OTP: ${otp}`,
        body: `Order #${assignment.salesOrder?.orderNumber || ''} — Share this OTP with delivery person`,
        data: {
          type: 'delivery_otp',
          otp: otp,
          orderNumber: assignment.salesOrder?.orderNumber || '',
          assignmentId: assignmentId,
        },
        channelId: 'dealer_notifications',
      });
      console.log(`📱 OTP ${otp} sent to dealer ${dealer.name} via FCM`);
    } else {
      console.log(`⚠️ Dealer ${dealer?.name} has no FCM token — OTP generated but not pushed`);
    }

    // Save notification to dealer's Notification collection (so it shows in-app)
    try {
      const { Notification } = de(req);
      await Notification.create({
        dealer: dealer._id,
        type: 'delivery_otp',
        title: `🔑 Delivery OTP: ${otp}`,
        message: `Your OTP for Order #${assignment.salesOrder?.orderNumber || ''} is ${otp}. Share this code with the delivery person to confirm receipt.`,
        orderNumber: assignment.salesOrder?.orderNumber || null,
        priority: 'high',
        metadata: { otp, assignmentId },
      });
      console.log(`💾 OTP notification saved to dealer DB`);
    } catch (dbErr) {
      console.error('⚠️ Failed to save OTP notification to DB (non-blocking):', dbErr.message);
    }

    res.json({
      success: true,
      message: 'OTP sent to dealer',
      data: {
        otpSent: true,
        resendCount: resendCount + 1,
        maxResends: 3,
        expiresInMinutes: 10,
        dealerName: dealer?.name,
        dealerHasFcm: !!dealer?.fcmToken,
      },
    });
  } catch (error) {
    console.error('Request OTP error:', error);
    res.status(500).json({ success: false, message: 'Failed to send OTP', error: error.message });
  }
};

// ─────────────────────────────────────────────────────────────
// VERIFY DELIVERY OTP
// ─────────────────────────────────────────────────────────────
export const verifyDeliveryOTP = async (req, res) => {
  try {
    const { DeliveryAssignment } = de(req);
    const { assignmentId } = req.params;
    const { otp } = req.body;

    if (!otp) {
      return res.status(400).json({ success: false, message: 'OTP is required' });
    }

    const assignment = await DeliveryAssignment.findById(assignmentId)
      .populate('salesOrder', 'orderNumber totalAmount')
      .populate('dealer', 'name phone');

    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found' });
    }

    // Verify executive owns this
    const executiveId = req.user.userId || req.user._id;
    if (assignment.deliveryExecutive.toString() !== executiveId.toString()) {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    // Check OTP expiry (10 minutes) if otpGeneratedAt is present
    if (assignment.otpGeneratedAt) {
      const otpAge = Date.now() - new Date(assignment.otpGeneratedAt).getTime();
      if (otpAge > 10 * 60 * 1000) {
        return res.status(400).json({ success: false, message: 'OTP expired. Please request a new one.' });
      }
    }

    // Check attempts (max 5)
    if ((assignment.otpAttempts || 0) >= 5) {
      return res.status(429).json({ success: false, message: 'Too many attempts. Request a new OTP.' });
    }

    // Verify OTP
    if (assignment.deliveryOTP !== otp) {
      assignment.otpAttempts = (assignment.otpAttempts || 0) + 1;
      await assignment.save();
      return res.status(400).json({
        success: false,
        message: `Invalid OTP. ${5 - assignment.otpAttempts} attempts remaining.`,
      });
    }

    // OTP verified
    assignment.otpVerified = true;
    await assignment.save();

    res.json({
      success: true,
      message: 'OTP verified successfully. You can now complete the delivery.',
      data: { otpVerified: true },
    });
  } catch (error) {
    console.error('Verify OTP error:', error);
    res.status(500).json({ success: false, message: 'Failed to verify OTP', error: error.message });
  }
};

// ─────────────────────────────────────────────────────────────
// COMPLETE DELIVERY (OTP must be verified + mandatory images)
// Does NOT update SalesOrder — admin confirms later
// ─────────────────────────────────────────────────────────────
export const completeDelivery = async (req, res) => {
  try {
    const { DeliveryAssignment } = de(req);
    const { assignmentId } = req.params;
    const { notes, location } = req.body;

    const assignment = await DeliveryAssignment.findById(assignmentId)
      .populate('salesOrder', 'orderNumber')
      .populate('dealer', 'name');

    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found' });
    }

    // Verify executive owns this
    const executiveId = req.user.userId || req.user._id;
    if (assignment.deliveryExecutive.toString() !== executiveId.toString()) {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    // OTP must be verified first (unless fallback reason provided for offline/no-app dealer)
    const { receiverName, receiverPhone, deliveryType, deliveredItems, otpFallbackReason } = req.body;
    if (!assignment.otpVerified) {
      if (otpFallbackReason && String(otpFallbackReason).trim()) {
        assignment.otpFallbackReason = String(otpFallbackReason).trim();
      } else {
        return res.status(400).json({ success: false, message: 'OTP not verified. Please verify OTP first.' });
      }
    }

    // Images are mandatory (at least 1)
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ success: false, message: 'At least 1 proof of delivery image is required.' });
    }
    const podUploads = await Promise.all(
      req.files.map((file) =>
        uploadToCloudinary(file, { folder: 'de_pod', localDir: 'pod', maxWidth: 1080, maxHeight: 1080, quality: 78 })
      )
    );
    const podImages = podUploads.map((u) => u.url);

    // Parse location safely from multipart/form-data
    let parsedLoc = location;
    if (typeof location === 'string' && location.trim()) {
      try { parsedLoc = JSON.parse(location); } catch (e) { parsedLoc = null; }
    }
    let parsedItems = deliveredItems;
    if (typeof deliveredItems === 'string' && deliveredItems.trim()) {
      try { parsedItems = JSON.parse(deliveredItems); } catch (e) { parsedItems = null; }
    }

    // Update assignment — status = "delivered" (pending admin confirmation)
    // SalesOrder is NOT touched here
    assignment.status = 'delivered';
    assignment.deliveryTime = new Date();
    assignment.podImages = podImages;
    if (notes) assignment.notes = notes;
    if (receiverName) assignment.receiverName = String(receiverName).trim();
    if (receiverPhone) assignment.receiverPhone = String(receiverPhone).trim();
    if (deliveryType === 'partial' || deliveryType === 'full') {
      assignment.deliveryType = deliveryType;
    }
    if (Array.isArray(parsedItems) && parsedItems.length > 0) {
      assignment.deliveredItems = parsedItems;
    }
    if (parsedLoc && !Number.isNaN(parseFloat(parsedLoc.latitude)) && !Number.isNaN(parseFloat(parsedLoc.longitude))) {
      assignment.deliveryLocation = {
        latitude: parseFloat(parsedLoc.latitude),
        longitude: parseFloat(parsedLoc.longitude),
        address: parsedLoc.address || '',
      };
    }

    await assignment.save();

    // Notify admin via Firebase RTDB
    const company = req.company || req.deModels?.company || 'jain-impex';
    notifyDeliveryCompleted(
      req.user.name || 'Executive',
      assignment.dealer?.name || '',
      company
    );

    console.log(`✅ Delivery completed by executive for order #${assignment.salesOrder?.orderNumber} — awaiting admin confirmation`);

    res.json({
      success: true,
      message: 'Delivery marked as completed. Awaiting admin confirmation.',
      data: assignment,
    });
  } catch (error) {
    console.error('Complete delivery error:', error);
    res.status(500).json({ success: false, message: 'Failed to complete delivery', error: error.message });
  }
};

// ─────────────────────────────────────────────────────────────
// RESCHEDULE DELIVERY (Executive requests, admin reviews)
// Does NOT update SalesOrder
// ─────────────────────────────────────────────────────────────
export const rescheduleDelivery = async (req, res) => {
  try {
    const { DeliveryAssignment } = de(req);
    const { assignmentId } = req.params;
    const { newDate, reason, note } = req.body;

    if (!newDate || !reason) {
      return res.status(400).json({ success: false, message: 'New date and reason are required' });
    }

    const assignment = await DeliveryAssignment.findById(assignmentId).populate('dealer', 'name');
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found' });
    }

    // Verify executive owns this
    const executiveId = req.user.userId || req.user._id;
    if (assignment.deliveryExecutive.toString() !== executiveId.toString()) {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    // Max 2 reschedules
    const rescheduleCount = assignment.rescheduleHistory?.length || 0;
    if (rescheduleCount >= 2) {
      return res.status(400).json({ success: false, message: 'Maximum reschedule limit (2) reached. Contact admin.' });
    }

    // Validate future date
    const requestedDate = new Date(newDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (requestedDate < today) {
      return res.status(400).json({ success: false, message: 'Cannot reschedule to a past date' });
    }

    // Add to reschedule history
    if (!assignment.rescheduleHistory) assignment.rescheduleHistory = [];
    assignment.rescheduleHistory.push({
      rescheduledBy: executiveId,
      rescheduledAt: new Date(),
      originalDate: assignment.scheduledDate,
      newDate: requestedDate,
      reason,
      note: note || '',
    });

    assignment.status = 'rescheduled';
    assignment.scheduledDate = requestedDate;
    // SalesOrder NOT touched

    await assignment.save();

    // Notify admin
    const company = req.company || req.deModels?.company || 'jain-impex';
    notifyDeliveryRescheduled(
      req.user.name || 'Executive',
      assignment.dealer?.name || '',
      requestedDate.toLocaleDateString('en-IN'),
      company
    );

    console.log(`🔄 Delivery rescheduled to ${requestedDate.toDateString()} — reason: ${reason}`);

    res.json({
      success: true,
      message: `Delivery rescheduled to ${requestedDate.toLocaleDateString('en-IN')}. Admin will review.`,
      data: assignment,
    });
  } catch (error) {
    console.error('Reschedule error:', error);
    res.status(500).json({ success: false, message: 'Failed to reschedule', error: error.message });
  }
};

// ─────────────────────────────────────────────────────────────
// FAIL DELIVERY (Mandatory reason + photo)
// Does NOT update SalesOrder — admin decides next step
// ─────────────────────────────────────────────────────────────
export const failDelivery = async (req, res) => {
  try {
    const { DeliveryAssignment } = de(req);
    const { assignmentId } = req.params;
    const { reason, note, location } = req.body;

    if (!reason) {
      return res.status(400).json({ success: false, message: 'Failure reason is required' });
    }

    const assignment = await DeliveryAssignment.findById(assignmentId).populate('dealer', 'name');
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found' });
    }

    // Verify executive owns this
    const executiveId = req.user.userId || req.user._id;
    if (assignment.deliveryExecutive.toString() !== executiveId.toString()) {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    // Images mandatory for failed delivery
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ success: false, message: 'At least 1 photo is required for failed delivery (proof).' });
    }
    const failureUploads = await Promise.all(
      req.files.map((file) =>
        uploadToCloudinary(file, { folder: 'de_pod', localDir: 'pod', maxWidth: 1080, maxHeight: 1080, quality: 78 })
      )
    );
    const failureImages = failureUploads.map((u) => u.url);

    let parsedFailLoc = location;
    if (typeof location === 'string' && location.trim()) {
      try { parsedFailLoc = JSON.parse(location); } catch (e) { parsedFailLoc = null; }
    }
    assignment.status = 'failed';
    assignment.failureReason = reason;
    assignment.failureDetails = {
      reason,
      note: note || '',
      images: failureImages,
      failedAt: new Date(),
      failedBy: executiveId,
      location: parsedFailLoc && !Number.isNaN(parseFloat(parsedFailLoc.latitude)) && !Number.isNaN(parseFloat(parsedFailLoc.longitude))
        ? { latitude: parseFloat(parsedFailLoc.latitude), longitude: parseFloat(parsedFailLoc.longitude) }
        : null,
    };
    // SalesOrder NOT touched — admin decides

    await assignment.save();

    // Notify admin
    const company = req.company || req.deModels?.company || 'jain-impex';
    notifyDeliveryFailed(
      req.user.name || 'Executive',
      assignment.dealer?.name || '',
      reason,
      company
    );

    console.log(`❌ Delivery failed — reason: ${reason}`);

    res.json({
      success: true,
      message: 'Delivery marked as failed. Admin will review and decide next steps.',
      data: assignment,
    });
  } catch (error) {
    console.error('Fail delivery error:', error);
    res.status(500).json({ success: false, message: 'Failed to mark delivery as failed', error: error.message });
  }
};

// ─────────────────────────────────────────────────────────────
// ADMIN: CONFIRM DELIVERY (Updates SalesOrder to "Delivered")
// ─────────────────────────────────────────────────────────────
export const adminConfirmDelivery = async (req, res) => {
  try {
    const { DeliveryAssignment, SalesOrder, DealerInvoice } = de(req);
    const { assignmentId } = req.params;

    const assignment = await DeliveryAssignment.findById(assignmentId).populate('dealer', 'name');
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found' });
    }

    if (assignment.status !== 'delivered') {
      return res.status(400).json({ success: false, message: 'Assignment is not in delivered status' });
    }

    const salesOrderDoc = await SalesOrder.findById(assignment.salesOrder).select('status');
    if (!salesOrderDoc) {
      return res.status(404).json({ success: false, message: 'Sales order not found' });
    }

    if (salesOrderDoc.status !== 'Delivered') {
      let delegateStatusCode = 200;
      let delegatePayload = null;
      const mockRes = {
        status(code) {
          delegateStatusCode = code;
          return this;
        },
        json(payload) {
          delegatePayload = payload;
          return payload;
        }
      };

      const plainUser = typeof req.user?.toObject === 'function' ? req.user.toObject() : (req.user || {});
      await updateSalesOrderStatus(
        {
          dbConnection: req.dbConnection,
          user: {
            ...plainUser,
            _id: plainUser._id || plainUser.userId
          },
          params: { id: assignment.salesOrder.toString() },
          body: {
            status: 'Delivered',
            remarks: `Delivery confirmed by admin for assignment ${assignment.assignmentNumber || assignmentId}`
          }
        },
        mockRes
      );

      if (delegateStatusCode >= 400 || delegatePayload?.success === false) {
        return res.status(delegateStatusCode >= 400 ? delegateStatusCode : 400).json(
          delegatePayload || { success: false, message: 'Failed to mark Sales Order Delivered' }
        );
      }
    }

    if (DealerInvoice && assignment.salesOrder) {
      await DealerInvoice.updateMany(
        {
          salesOrder: assignment.salesOrder,
          isDeleted: { $ne: true },
          status: { $in: ['Approved', 'Dispatched'] },
        },
        {
          $set: {
            status: 'Delivered',
            deliveredAt: assignment.deliveryTime || new Date(),
          },
        }
      ).catch((err) => console.warn('DealerInvoice delivery sync warning:', err.message));
    }

    // Update assignment only after SalesOrder stock/lifecycle transition succeeds
    assignment.adminConfirmed = true;
    assignment.adminConfirmedAt = new Date();
    assignment.adminConfirmedBy = req.user.userId || req.user._id;
    await assignment.save();

    console.log(`✅ Admin confirmed delivery for assignment ${assignmentId}`);

    res.json({
      success: true,
      message: 'Delivery confirmed. Sales order marked as Delivered.',
    });
  } catch (error) {
    console.error('Admin confirm error:', error);
    res.status(500).json({ success: false, message: 'Failed to confirm delivery', error: error.message });
  }
};

// ─────────────────────────────────────────────────────────────
// ADMIN: REJECT DELIVERY (Sends back to executive)
// ─────────────────────────────────────────────────────────────
export const adminRejectDelivery = async (req, res) => {
  try {
    const { DeliveryAssignment } = de(req);
    const { assignmentId } = req.params;
    const { reason } = req.body;

    const assignment = await DeliveryAssignment.findById(assignmentId).populate('dealer', 'name');
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found' });
    }

    // Revert to assigned so executive must redo
    assignment.status = 'assigned';
    assignment.adminRejection = {
      reason: reason || 'Delivery not confirmed by admin',
      rejectedAt: new Date(),
      rejectedBy: req.user.userId || req.user._id,
    };
    assignment.otpVerified = false;
    assignment.podImages = [];
    await assignment.save();

    res.json({
      success: true,
      message: 'Delivery rejected. Assignment sent back to executive.',
    });
  } catch (error) {
    console.error('Admin reject error:', error);
    res.status(500).json({ success: false, message: 'Failed to reject delivery', error: error.message });
  }
};

// ─────────────────────────────────────────────────────────────
// ADMIN: HANDLE FAILED — Reassign or Cancel
// ─────────────────────────────────────────────────────────────
export const adminHandleFailed = async (req, res) => {
  let orderLease = null;
  try {
    const { DeliveryAssignment, SalesOrder } = de(req);
    const { assignmentId } = req.params;
    const { action } = req.body; // "reassign" or "cancel"

    const assignment = await DeliveryAssignment.findById(assignmentId).populate('dealer', 'name');
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found' });
    }

    if (assignment.status !== 'failed') {
      return res.status(400).json({ success: false, message: 'Assignment is not in failed status' });
    }

    const leaseKeys = [`SALES_ORDER:${assignment.salesOrder}`];
    orderLease = await StockMovementService.acquireStockLeases(req.dbConnection, leaseKeys);

    const salesOrderDoc = await SalesOrder.findById(assignment.salesOrder).select('status');
    if (salesOrderDoc && !['Delivered', 'Cancelled', 'Rejected'].includes(salesOrderDoc.status)) {
      await SalesOrder.findByIdAndUpdate(assignment.salesOrder, { status: 'Confirmed' });
    }
    assignment.status = 'cancelled';
    await assignment.save();

    if (action === 'cancel') {
      return res.json({ success: true, message: 'Assignment cancelled. Order reverted to Confirmed.' });
    }

    res.json({
      success: true,
      message: 'Failed assignment cancelled. Order is back in the assignment pool.',
    });
  } catch (error) {
    console.error('Admin handle failed error:', error);
    res.status(500).json({ success: false, message: 'Failed to handle', error: error.message });
  } finally {
    if (orderLease) {
      await StockMovementService.releaseStockLeases(req.dbConnection, orderLease).catch((err) => {
        console.error('Failed to release SO lease:', err.message);
      });
    }
  }
};

// ─────────────────────────────────────────────────────────────
// START DELIVERY (Marks assignment in_transit)
// ─────────────────────────────────────────────────────────────
export const startDelivery = async (req, res) => {
  try {
    const { DeliveryAssignment } = de(req);
    const { id } = req.params;
    const executiveId = req.user.userId || req.user._id;

    const assignment = await DeliveryAssignment.findById(id);
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found' });
    }

    if (assignment.deliveryExecutive.toString() !== executiveId.toString()) {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    if (!['assigned', 'rescheduled', 'in_transit'].includes(assignment.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot start delivery from status '${assignment.status}'`,
      });
    }

    assignment.status = 'in_transit';
    if (!assignment.startedAt) assignment.startedAt = new Date();
    await assignment.save();

    res.json({
      success: true,
      message: 'Delivery started',
      data: assignment,
    });
  } catch (error) {
    console.error('Start delivery error:', error);
    res.status(500).json({ success: false, message: 'Failed to start delivery', error: error.message });
  }
};

// ─────────────────────────────────────────────────────────────
// DOWNLOAD LINKED INVOICE PDF FOR DELIVERY ASSIGNMENT
// ─────────────────────────────────────────────────────────────
export const downloadDeliveryInvoicePDF = async (req, res) => {
  try {
    const { DeliveryAssignment, DealerInvoice } = de(req);
    const { deliveryId } = req.params;
    const executiveId = req.user?.userId || req.user?._id;

    const assignment = await DeliveryAssignment.findById(deliveryId).lean();
    if (!assignment) {
      return res.status(404).json({ success: false, message: 'Assignment not found' });
    }

    if (
      req.user?.role === 'delivery_executive'
      && assignment.deliveryExecutive?.toString() !== executiveId?.toString()
    ) {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    const invoice = await DealerInvoice.findOne({
      salesOrder: assignment.salesOrder,
      isDeleted: { $ne: true },
    })
      .populate('dealer', 'name code phone email address gst')
      .populate('items.product', 'itemName productCode HSNCode unit')
      .populate('salesOrder', 'orderNumber')
      .sort({ createdAt: -1 })
      .lean();

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'No invoice generated for this order yet' });
    }

    const company = req.company || req.deModels?.company;
    const pdfBuffer = await generateInvoicePDF(invoice, { company });
    const safeNumber = String(invoice.invoiceNumber || deliveryId).replace(/[^a-zA-Z0-9_-]/g, '_');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Invoice_${safeNumber}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Download delivery invoice PDF error:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to generate invoice PDF' });
  }
};
