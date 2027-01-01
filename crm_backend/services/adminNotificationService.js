/**
 * Admin Notification Service
 * Writes notifications to Firebase RTDB at /notifications/{company}
 * These are read by the CRM web NotificationBell component in real-time.
 * 
 * Notification types:
 *   order_request    - New dealer order from app
 *   sales_order      - Credit limit exceeded / needs approval
 *   leave_request    - Employee leave application
 *   payment          - New SE collection received
 *   new_dealer       - New dealer registered
 *   expense          - New expense claim submitted
 *   delivery_completed - Delivery completed
 *   delivery_failed    - Delivery failed
 *   no_punch          - Employee didn't punch in
 *   system            - General system notifications
 */
import admin from 'firebase-admin';
import { initFirebaseAdmin } from './firebaseNotificationService.js';
import { getCompanyConnection } from '../config/multiDatabase.js';
import { userSchema } from '../models/User.js';

const WEB_NOTIFICATION_ROUTES = {
  order_request: '/dealer-app/order-requests',
  sales_order: '/sales/orders',
  leave_request: '/hrms/leave-management',
  payment: '/se-app/collections',
  new_dealer: '/masters/dealers',
  expense: '/se-app/expenses',
  delivery_completed: '/de-app/monitoring',
  delivery_failed: '/de-app/monitoring',
  no_punch: '/hrms-admin/absent-review',
  po_expiring: '/purchase-orders',
  system: '/notifications',
};

const ALL_COMPANIES = ['jain-impex', 'ridhi', 'shree-jain-impex'];

// Ensure Firebase admin is initialized before any notification write
const ensureFirebase = () => {
  if (!admin.apps.length) {
    initFirebaseAdmin();
  }
};

/**
 * Send a notification to the admin panel (visible in the bell icon).
 * Writes to all company paths so any admin on any company sees it.
 * 
 * @param {object} opts
 * @param {string} opts.type - Notification type (matches NOTIFICATION_ROUTES in frontend)
 * @param {string} opts.title - Short title
 * @param {string} opts.message - Descriptive message
 * @param {string} [opts.priority='medium'] - low | medium | high
 * @param {string} [opts.company] - If set, only write to this company. Otherwise all.
 * @param {object} [opts.data] - Extra metadata (orderId, employeeName, etc.)
 */
export const sendAdminNotification = async ({ type, title, message, priority = 'medium', company = null, allowBroadcast = false, data = {} }) => {
  try {
    ensureFirebase();
    if (!admin.apps.length) {
      console.warn('⚠️ Firebase not initialized — admin notification skipped');
      return;
    }

    if (!company && !allowBroadcast) {
      console.warn(`⚠️ Admin notification "${title}" skipped — missing company identifier (prevents cross-company leak)`);
      return;
    }

    const db = admin.database();
    const notif = {
      type,
      title,
      message,
      priority,
      read: false,
      createdAt: Date.now(),
      company: company || 'all',
      ...data,
    };

    const companies = company ? [company] : ALL_COMPANIES;
    for (const c of companies) {
      try {
        await db.ref(`/notifications/${c}`).push(notif);
      } catch (e) {
        console.error(`adminNotification RTDB write error (${c}):`, e.message);
      }

      // Send FCM Web Push to registered admin browsers for this company (non-blocking)
      try {
        const conn = getCompanyConnection(c);
        const User = conn.models.User || conn.model('User', userSchema);
        const roleFilter = Array.isArray(data?.visibleToRoles) && data.visibleToRoles.length > 0
          ? { $in: data.visibleToRoles }
          : { $nin: ['dealer', 'sales_executive', 'delivery_executive'] };

        const admins = await User.find({
          status: 'Active',
          role: roleFilter,
          webPushTokens: { $exists: true, $ne: [] },
        })
          .select('webPushTokens')
          .lean();

        const tokens = [...new Set(admins.flatMap((u) => u.webPushTokens || []).filter(Boolean))];
        if (tokens.length > 0) {
          const targetRoute = data?.route || WEB_NOTIFICATION_ROUTES[type] || '/notifications';
          const resp = await admin.messaging().sendEachForMulticast({
            tokens,
            webpush: {
              notification: {
                title,
                body: message,
                icon: '/logo.jpeg',
                badge: '/logo.jpeg',
                tag: `${c}_${type}`,
              },
              fcmOptions: {
                link: targetRoute,
              },
            },
            data: {
              type: String(type || 'system'),
              company: String(c),
              route: String(targetRoute),
              title: String(title || ''),
              body: String(message || ''),
            },
          });

          // Prune expired/invalid web push tokens automatically
          const invalidTokens = [];
          resp.responses.forEach((r, idx) => {
            if (
              !r.success &&
              ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'].includes(
                r.error?.code
              )
            ) {
              invalidTokens.push(tokens[idx]);
            }
          });
          if (invalidTokens.length > 0) {
            await User.updateMany(
              { webPushTokens: { $in: invalidTokens } },
              { $pull: { webPushTokens: { $in: invalidTokens } } }
            );
          }
        }
      } catch (pushErr) {
        console.warn(`adminNotification Web Push error (${c}):`, pushErr.message);
      }
    }
  } catch (e) {
    console.error('adminNotification error:', e.message);
  }
};

// Convenience helpers for common notification types
export const notifyNewDealerOrder = (dealerName, orderNumber, company) =>
  sendAdminNotification({
    type: 'order_request',
    title: 'New Dealer Order',
    message: `${dealerName} placed order ${orderNumber} from the app`,
    priority: 'high',
    company,
    data: { dealerName, orderNumber },
  });

export const notifyCreditLimitExceeded = (dealerName, orderNumber, amount, company) =>
  sendAdminNotification({
    type: 'sales_order',
    title: 'Credit Limit Exceeded',
    message: `Order ${orderNumber} for ${dealerName} exceeds credit limit by ₹${Math.round(amount).toLocaleString()}. Approval required.`,
    priority: 'high',
    company,
    data: { dealerName, orderNumber, amount },
  });

export const notifyLeaveRequest = (employeeName, leaveType, startDate, endDate, company) =>
  sendAdminNotification({
    type: 'leave_request',
    title: 'Leave Application',
    message: `${employeeName} applied for ${leaveType} (${startDate} to ${endDate})`,
    priority: 'medium',
    company,
    data: { employeeName, leaveType },
  });

export const notifyNewCollection = (seName, amount, dealerName, company) =>
  sendAdminNotification({
    type: 'payment',
    title: 'Collection Received',
    message: `${seName} collected ₹${Math.round(amount).toLocaleString()} from ${dealerName}`,
    priority: 'medium',
    company,
    data: { seName, amount, dealerName },
  });

// Alias for backward compatibility
export const notifyPaymentCollected = (company, { salesExecutive, dealerName, amount, mode }) =>
  sendAdminNotification({
    type: 'payment',
    title: 'Payment Collected',
    message: `${salesExecutive} collected ₹${Math.round(amount).toLocaleString()} from ${dealerName} (${mode})`,
    priority: 'medium',
    company,
    data: { salesExecutive, dealerName, amount, mode },
  });

export const notifyNoPunchIn = (employeeName, company) =>
  sendAdminNotification({
    type: 'no_punch',
    title: 'No Punch-In Alert',
    message: `${employeeName} has not punched in today`,
    priority: 'high',
    company,
    data: { employeeName },
  });

export const notifyNewExpenseClaim = (employeeName, amount, company) =>
  sendAdminNotification({
    type: 'expense',
    title: 'New Expense Claim',
    message: `${employeeName} submitted expense claim of ₹${Math.round(amount).toLocaleString()}`,
    priority: 'medium',
    company,
    data: { employeeName, amount },
  });

export const notifyDeliveryCompleted = (executiveName, dealerName, company) =>
  sendAdminNotification({
    type: 'delivery_completed',
    title: 'Delivery Completed',
    message: `${executiveName} delivered to ${dealerName}`,
    priority: 'low',
    company,
    data: { executiveName, dealerName },
  });

export const notifyDeliveryFailed = (executiveName, dealerName, reason, company) =>
  sendAdminNotification({
    type: 'delivery_failed',
    title: 'Delivery Failed',
    message: `${executiveName} failed delivery to ${dealerName}${reason ? ': ' + reason : ''}`,
    priority: 'high',
    company,
    data: { executiveName, dealerName, reason },
  });

export const notifyDeliveryRescheduled = (executiveName, dealerName, newDate, company) =>
  sendAdminNotification({
    type: 'delivery_rescheduled',
    title: 'Delivery Rescheduled',
    message: `${executiveName} rescheduled delivery to ${dealerName}${newDate ? ' for ' + newDate : ''}`,
    priority: 'medium',
    company,
    data: { executiveName, dealerName, newDate },
  });

export const notifyNewSEOrder = (seName, dealerName, orderNumber, company) =>
  sendAdminNotification({
    type: 'sales_order',
    title: 'New SE Order',
    message: `${seName} placed order ${orderNumber} for ${dealerName}`,
    priority: 'medium',
    company,
    data: { seName, dealerName, orderNumber },
  });

export const notifyTurnoverAchieved = ({ supplierName, targetName, achievements = [], turnoverId, company }) => {
  const periodLabel = (t) => ({ monthly: 'Monthly', quarterly: 'Quarterly', yearly: 'Yearly' }[t] || t);
  const multiple = achievements.length > 1;
  let message;
  if (multiple) {
    const parts = achievements.map(a => `${periodLabel(a.periodType)} (${a.discountPercentage}%)`).join(', ');
    message = `${supplierName} — ${targetName}: multiple turnover targets achieved — ${parts}. You can now claim these discounts.`;
  } else {
    const a = achievements[0];
    message = `${supplierName} — ${targetName}: ${periodLabel(a.periodType)} turnover target of ₹${Math.round(a.targetAmount).toLocaleString()} achieved. You can now claim ${a.discountPercentage}% discount.`;
  }
  return sendAdminNotification({
    type: 'turnover_achieved',
    title: multiple ? 'Multiple Turnover Targets Achieved' : 'Turnover Target Achieved',
    message,
    priority: 'high',
    company,
    data: { supplierName, targetName, turnoverId, achievementsCount: achievements.length },
  });
};

export const notifyNewOrderRequest = (company, { dealerName, orderNumber, amount }) =>
  sendAdminNotification({
    type: 'order_request',
    title: 'New Dealer App Order',
    message: `${dealerName || 'Dealer'} placed order ${orderNumber || ''}${amount ? ` for ₹${Math.round(Number(amount)).toLocaleString('en-IN')}` : ''}`,
    priority: 'high',
    company,
    data: { dealerName, orderNumber, amount },
  });

export const notifyNewSalesOrder = (company, { salesExecutive, dealerName, orderNumber, amount }) =>
  sendAdminNotification({
    type: 'sales_order',
    title: 'New SE Sales Order',
    message: `${salesExecutive || 'SE'} created order ${orderNumber || ''} for ${dealerName || 'Dealer'}${amount ? ` (₹${Math.round(Number(amount)).toLocaleString('en-IN')})` : ''}`,
    priority: 'medium',
    company,
    data: { salesExecutive, dealerName, orderNumber, amount },
  });

export const notifyNewDealer = (dealerName, dealerCode, company) =>
  sendAdminNotification({
    type: 'new_dealer',
    title: 'New Dealer Registered',
    message: `Dealer ${dealerName}${dealerCode ? ` (${dealerCode})` : ''} has been added`,
    priority: 'medium',
    company,
    data: { dealerName, dealerCode },
  });

export const notifyChequeStatus = (chequeNo, status, dealerName, amount, company, reason = '') =>
  sendAdminNotification({
    type: status === 'Bounced' ? 'cheque_bounced' : 'cheque_update',
    title: status === 'Bounced' ? 'Cheque Bounced' : `Cheque ${status}`,
    message: `Cheque ${chequeNo || ''} (${dealerName || 'Dealer'}, ₹${Math.round(Number(amount) || 0).toLocaleString('en-IN')}) marked ${status}${reason ? `: ${reason}` : ''}`,
    priority: status === 'Bounced' ? 'high' : 'medium',
    company,
    data: { chequeNo, status, dealerName, amount, reason },
  });

export const notifyDiscountPendingApproval = (discountName, targetType, company) =>
  sendAdminNotification({
    type: 'discount_approval',
    title: 'Discount Pending Approval',
    message: `"${discountName}" (${targetType}) is waiting for Super Admin approval`,
    priority: 'medium',
    company,
    data: { discountName, targetType, visibleToRoles: ['super_admin'] },
  });

export const notifyVoucherCancelled = (voucherNumber, voucherType, amount, reason, company) =>
  sendAdminNotification({
    type: 'voucher_cancelled',
    title: `${voucherType} Voucher Cancelled`,
    message: `${voucherNumber} (₹${Math.round(Number(amount) || 0).toLocaleString('en-IN')}) was cancelled${reason ? `: ${reason}` : ''}`,
    priority: 'high',
    company,
    data: { voucherNumber, voucherType, amount, reason, visibleToRoles: ['super_admin'] },
  });

export default sendAdminNotification;
