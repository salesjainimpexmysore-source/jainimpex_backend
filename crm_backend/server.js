import cluster from "cluster";
import { cpus } from "os";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import dotenv from "dotenv";
import connectDB from "./config/db.js";
import { initializeAllConnections } from "./config/multiDatabase.js"; // Add multi-database support
import authRoutes from "./routes/authRoutes.js";
import { enforceRoutePermissions } from "./middleware/routePermissions.js";
import biometricRoutes from "./routes/biometricRoutes.js";
import biometricViewRoutes from "./routes/biometricViewRoutes.js";
import hrmsRoutes from "./routes/hrmsRoutes.js";
import userRoutes from "./routes/userRoutes.js"; // Add this import
import dealertypeRoutes from "./routes/dealertypeRoutes.js";
import dealercategoryRouter from "./routes/dealerCategoryRoutes.js";
import dealerRoutes from "./routes/dealerRoutes.js";
import expenseCategoryRoutes from "./routes/expenseCategoryRoutes.js";
import expenseTypeRoutes from "./routes/expenseTypeRoutes.js";
import claimTypeRoutes from "./routes/claimTypeRoutes.js";
import expenseRoutes from "./routes/expenseRoutes.js";
import claimRoutes from "./routes/claimRoutes.js";

import { protect } from "./middleware/authMiddleware.js";
import {
  generalLimiter,
  authLimiter,
  uploadLimiter,
  strictLimiter,
} from "./middleware/rateLimit.js";
import fs from "fs";
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import employeeRoutes from "./routes/employeeRoutes.js";
import attendanceRoutes from "./routes/attendanceRoutes.js";
import absentReviewRoutes from "./routes/absentReviewRoutes.js";
import salaryBreakdownRoutes from "./routes/salaryBreakdownRoutes.js";
import "./cron/attendanceCron.js";
import categoryRoutes from "./routes/categoryRoutes.js"; // Add this
import subcategoryRoutes from "./routes/subcategoryRoutes.js"; // Add this
import brandRoutes from "./routes/brandRoutes.js"; // Add this
import extendedSubcategoryRoutes from "./routes/extendedSubcategoryRoutes.js"; // Add extended subcategory routes
import salaryRoutes from "./routes/salaryRoutes.js";
import productRoutes from "./routes/productRoutes.js";
import dealerPricingRoutes from "./routes/dealerPricingRoutes.js";
import regionRoutes from "./routes/regionRoutes.js";
import routeRoutes from "./routes/routeRoutes.js";
import supplierRoutes from "./routes/supplierRoutes.js";
import referenceRoutes from "./routes/referenceRoutes.js";
import discountMappingRoutes from "./routes/discountMappingRoutes.js";
import purchaseDiscountRoutes from "./routes/purchaseDiscountRoutes.js";
import pointsRoutes from "./routes/pointsRoutes.js";
import turnoverDiscountRoutes from "./routes/turnoverDiscountRoutes.js";
import dealerTurnoverDiscountRoutes from "./routes/dealerTurnoverDiscountRoutes.js";
import schemeRoutes from "./routes/schemeRoutes.js";
import warehouseRoutes from "./routes/warehouseRoutes.js";
import purchaseOrderRoutes from "./routes/purchaseOrderRoutes.js";
import grnRoutes from './routes/grnRoutes.js';
import stockRoutes from './routes/stockRoutes.js';
import stockAdjustmentRoutes from './routes/stockAdjustmentRoutes.js';
import purchaseWishlistRoutes from './routes/purchaseWishlistRoutes.js';
import salesOrderRoutes from './routes/salesOrderRoutes.js';
import chequeRoutes from './routes/chequeRoutes.js';
import dealerInvoiceRoutes from './routes/dealerInvoiceRoutes.js';
import supplierInvoiceRoutes from './routes/supplierInvoiceRoutes.js';
import supplierPaymentRoutes from './routes/supplierPaymentRoutes.js';
import debitNoteRoutes from './routes/debitNoteRoutes.js';
import creditNoteRoutes from './routes/creditNoteRoutes.js';
import dealerPaymentRoutes from './routes/dealerPaymentRoutes.js';
import dealerLedgerRoutes from './routes/dealerLedgerRoutes.js';
import supplierLedgerRoutes from './routes/supplierLedgerRoutes.js';
import reconciliationRoutes from './routes/reconciliationRoutes.js';
import voucherRoutes from './routes/voucherRoutes.js';
import journalVoucherRoutes from './routes/journalVoucherRoutes.js';
import accountMasterRoutes from './routes/accountMasterRoutes.js';
import bankAccountRoutes from './routes/bankAccountRoutes.js';
import paymentAllocationRoutes from './routes/paymentAllocationRoutes.js';
import profitAnalysisRoutes from './routes/profitAnalysisRoutes.js';
import marginAnalysisRoutes from './routes/marginAnalysisRoutes.js';
import dealerPerformanceRoutes from './routes/dealerPerformanceRoutes.js';
import productRecommendationRoutes from './routes/productRecommendationRoutes.js';
import activityLogRoutes from './routes/activityLogRoutes.js';
import balanceSheetRoutes from './routes/balanceSheetRoutes.js';
import auditTrailRoutes from './routes/auditTrailRoutes.js';
import trialBalanceRoutes from './routes/trialBalanceRoutes.js';
import dayBookRoutes from './routes/dayBookRoutes.js';
import ratioAnalysisRoutes from './routes/ratioAnalysisRoutes.js';
import fundsFlowRoutes from './routes/fundsFlowRoutes.js';
import financialReportsRoutes from './routes/financialReportsRoutes.js';
import gstReportRoutes from './routes/gstReportRoutes.js';
import agingReportRoutes from './routes/agingReportRoutes.js';
import tdsRoutes from './routes/tdsRoutes.js';
import yearEndRoutes from './routes/yearEndRoutes.js';
import bankReconciliationRoutes from './routes/bankReconciliationRoutes.js';
import cashFlowRoutes from './routes/cashFlowRoutes.js';
import capitalRoutes from './routes/capitalRoutes.js';
import loanRoutes from './routes/loanRoutes.js';
import fixedAssetRoutes from './routes/fixedAssetRoutes.js';
import downloadLogRoutes from './routes/downloadLogRoutes.js';
import deletedRecordRoutes from './routes/deletedRecordRoutes.js';
import priceDeviationRoutes from './routes/priceDeviationRoutes.js';
import testRoutes from './routes/testRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';
import chatRoutes from './routes/chatRoutes.js';
import collectionRoutes from './routes/collectionRoutes.js';
import invoicePrintTemplateRoutes from './routes/invoicePrintTemplateRoutes.js';
import salesAnalyticsRoutes from './routes/salesAnalyticsRoutes.js';
import dealerOrderRequestRoutes from './routes/dealerOrderRequestRoutes.js';
import appSettingsRoutes from './routes/appSettingsRoutes.js';
import serviceChargeMasterRoutes from './routes/serviceChargeMasterRoutes.js';

// Dealer App Routes
import appAuthRoutes from './app/routes/authRoutes.js';
import appProductRoutes from './app/routes/productRoutes.js';
import appOrderRoutes from './app/routes/orderRoutes.js';
import appInvoiceRoutes from './app/routes/invoiceRoutes.js';
import appLedgerRoutes from './app/routes/ledgerRoutes.js';
import appPaymentRoutes from './app/routes/paymentRoutes.js';
import appDashboardRoutes from './app/routes/dashboardRoutes.js';
import appPointsRoutes from './app/routes/pointsRoutes.js';
import appChatRoutes from './app/routes/chatRoutes.js';
import appDealerRoutes from './app/routes/dealerRoutes.js';
import appCreditNoteRoutes from './app/routes/creditNoteRoutes.js';
import appDealerOrderRequestRoutes from './app/routes/dealerOrderRequestRoutes.js';

// Sales Executive App Routes
import seAuthRoutes from './SalesExecutiveAppBackend/routes/authRoutes.js';
import seAttendanceRoutes from './SalesExecutiveAppBackend/routes/attendanceRoutes.js';
import seRoutePlanRoutes from './SalesExecutiveAppBackend/routes/routePlanRoutes.js';
import seDealerInsightsRoutes from './SalesExecutiveAppBackend/routes/dealerInsightsRoutes.js';
import seDealerRoutes from './SalesExecutiveAppBackend/routes/dealerRoutes.js';
import seSalesOrderRoutes from './SalesExecutiveAppBackend/routes/salesOrderRoutes.js';
import seOrderRequestRoutes from './SalesExecutiveAppBackend/routes/orderRequestRoutes.js';
import seCollectionRoutes from './SalesExecutiveAppBackend/routes/collectionRoutes.js';
import seTargetRoutes from './SalesExecutiveAppBackend/routes/targetRoutes.js';
import seExpenseRoutes from './SalesExecutiveAppBackend/routes/expenseRoutes.js';
import seNotificationRoutes from './SalesExecutiveAppBackend/routes/notificationRoutes.js';
import seDealerVisitRoutes from './SalesExecutiveAppBackend/routes/dealerVisitRoutes.js';
import seDailySummaryRoutes from './SalesExecutiveAppBackend/routes/dailySummaryRoutes.js';
import sePostCheckoutRoutes from './SalesExecutiveAppBackend/routes/postCheckoutActivityRoutes.js';

// Delivery Executive App Routes
import deAuthRoutes from './DeliveryExecutiveAppBackend/routes/authRoutes.js';
import deAttendanceRoutes from './DeliveryExecutiveAppBackend/routes/attendanceRoutes.js';
import deAssignmentRoutes from './DeliveryExecutiveAppBackend/routes/assignmentRoutes.js';
import dePaymentRoutes from './DeliveryExecutiveAppBackend/routes/paymentRoutes.js';
import deRoutePlanRoutes from './DeliveryExecutiveAppBackend/routes/routePlanRoutes.js';
import deDeliveryHistoryRoutes from './DeliveryExecutiveAppBackend/routes/deliveryHistoryRoutes.js';
import deDeliveriesRoutes from './DeliveryExecutiveAppBackend/routes/deliveriesRoutes.js';
import deNotificationRoutes from './DeliveryExecutiveAppBackend/routes/notificationRoutes.js';
import deAdminDeliveryRoutes from './DeliveryExecutiveAppBackend/routes/adminDeliveryRoutes.js';

// Seed controller
import { seedTypesForAllCompanies } from './controllers/seedController.js';

import dns from 'dns';
try {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
} catch (e) {
  // Ignore if not supported in environment
}

dotenv.config();

// Suppress verbose debug logs in production unless explicitly enabled
if (process.env.NODE_ENV === "production" && process.env.ENABLE_DEBUG_LOGS !== "true") {
  console.log = () => {};
  console.debug = () => {};
  console.info = () => {};
}

const numCPUs = cpus().length;

// Disable cluster mode for free Render.com tier to avoid memory issues
const useCluster = process.env.NODE_ENV === 'production' && process.env.USE_CLUSTER === 'true';

if (useCluster && cluster.isPrimary) {

  // Fork workers for each CPU core
  for (let i = 0; i < numCPUs; i++) {
    cluster.fork();
  }

  // Listen for dying workers and restart
  cluster.on("exit", (worker, code, signal) => {
    cluster.fork();
  });

  // Track when workers come online
  cluster.on("online", (worker) => {
  });
} else {
  // Single process mode (for free tier) or worker process
  const app = express();

  // Initialize multi-company database connections
  initializeAllConnections()
    .then(() => {
    })
    .catch((error) => {
      console.error('❌ Failed to initialize company databases:', error);
      // Continue anyway - connections will be created on-demand
    });

  // Also connect to legacy single database for backward compatibility
  connectDB();

  // Create uploads directory if it doesn't exist
  const uploadsDir = "./uploads";
  const facesDir = "./uploads/faces";

  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  if (!fs.existsSync(facesDir)) {
    fs.mkdirSync(facesDir, { recursive: true });
  }

  // Middleware


  app.use(
    cors({
      origin: function (origin, callback) {
        const allowedOrigins = [
          "http://localhost:5173",             // local web dev
          "https://jainimpex.netlify.app",     // Netlify domain
          "https://jainimpex.netlify.app/",    // with trailing slash
          "https://jainimpexall.netlify.app",  // new Netlify domain
          "https://jainimpexall.netlify.app/", // with trailing slash
          "https://jain-impex.web.app",        // Firebase Hosting domain
          "https://jain-impex.web.app/",       // with trailing slash
          "https://jain-impex.firebaseapp.com", // Firebase Hosting (alt domain)
          "https://jain-impex.firebaseapp.com/",// with trailing slash
          "https://mrc.jainimpexmysuru.com",   // custom domain (Firebase Hosting)
          "https://mrc.jainimpexmysuru.com/",  // with trailing slash
          "http://localhost:3000",             // local dealer app (React Native Metro)
          "http://localhost:8081",             // local dealer app (React Native alternative)
          "exp://localhost:19000",             // Expo dev
        ];

        // Allow requests with no origin (mobile apps, Postman, etc.)
        if (!origin || allowedOrigins.includes(origin)) {
          callback(null, true);
        } else {
          // For development, allow all origins to avoid issues
          if (process.env.NODE_ENV !== 'production') {
            callback(null, true);
          } else {
            callback(new Error("Not allowed by CORS"));
          }
        }
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Idempotency-Key'],
      exposedHeaders: ['Content-Type', 'Authorization'],
      // Allow preflight requests
      preflightContinue: false,
      optionsSuccessStatus: 204
    })
  );

  // ✅ Preflight requests are handled by the CORS middleware above

  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ extended: true, limit: "10mb" }));
  app.use(cookieParser());
  // Configure helmet to allow images and static files
  app.use(helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }
  }));

  // Apply general rate limiting to all routes
  app.use(generalLimiter);

  // Optional: Logging middleware (disabled for production cleanliness)
  // app.use((req, res, next) => { console.log(`[Worker ${process.pid}] ${req.method} ${req.url}`); next(); });


  // Routes
  // Health check route
  app.get("/api/", (req, res) => {
    res.json({
      success: true,
      message: "CRM API is running! 🚀",
      worker: process.pid,
      features: [
        "Employee Management ✅",
        "Face Recognition ✅",
        "Attendance Tracking ✅",
        "JWT Authentication ✅",
        "File Uploads ✅"
      ],
      availableRoutes: [
        "GET  /api/categories",
        "POST /api/categories",
        "GET  /api/categories/:categoryId/subcategories",
        "POST /api/categories/:categoryId/subcategories",
        "GET  /api/subcategories/:subcategoryId/brands",
        "POST /api/subcategories/:subcategoryId/brands",
        "GET  /api/categories/stats",
        "GET  /api/products",
        "POST /api/products",
        "GET  /api/products/:id",
        "PUT  /api/products/:id",
        "DELETE /api/products/:id",
        "GET  /api/products/stats",
        "GET  /api/sales-orders",
        "POST /api/sales-orders",
        "GET  /api/sales-orders/:id",
        "PUT  /api/sales-orders/:id",
        "DELETE /api/sales-orders/:id",
        "GET  /api/sales-orders/stats/summary",
        "GET  /api/sales-orders/overdue",
        "GET  /api/cheques",
        "POST /api/cheques",
        "GET  /api/cheques/:id",
        "PUT  /api/cheques/:id",
        "DELETE /api/cheques/:id",
        "GET  /api/cheques/stats/summary",
        "PATCH /api/cheques/:id/status"
      ]
    });
  });

  app.use("/api/auth", authRoutes);

  // Biometric device sync agent (API-key auth, NOT user JWT) — mounted before the
  // permission middleware so it isn't blocked by user-permission enforcement.
  app.use("/api/biometric", biometricRoutes);

  // Enforce route-level permissions globally before feature routes. For mapped
  // CRM prefixes the middleware authenticates first; app-specific/null mappings
  // continue to their own router authentication. Super_admin bypasses authorization.
  app.use('/api', enforceRoutePermissions);

  app.use("/api/users", userRoutes);
  app.use("/api/employees", employeeRoutes);
  app.use("/api/attendance", attendanceRoutes);
  app.use("/api/absent-review", absentReviewRoutes);
  app.use("/api/salary-breakdown", salaryBreakdownRoutes);
  app.use("/api/biometric-view", biometricViewRoutes);
  app.use("/api/hrms", hrmsRoutes);
  app.use("/api/dealer-types", dealertypeRoutes);
  app.use("/api/dealer-categories", dealercategoryRouter);
  app.use("/api/dealers", dealerRoutes);
  app.use("/api/expense-categories", expenseCategoryRoutes);
  app.use("/api/expense-types", expenseTypeRoutes);
  app.use("/api/claim-types", claimTypeRoutes);
  app.use("/api/expenses", expenseRoutes);
  app.use("/api/claims", claimRoutes);

  app.use("/api/categories", categoryRoutes);
  app.use("/api/subcategories", subcategoryRoutes);
  app.use("/api/brands", brandRoutes);
  app.use("/api/extended-subcategories", extendedSubcategoryRoutes); // Add extended subcategory routes
  app.use("/api/salary", salaryRoutes);
  app.use("/api/products", productRoutes);
  // Register dealer pricing routes
  app.use("/api/dealer-pricing", dealerPricingRoutes);
  app.use("/api/regions", regionRoutes);
  app.use("/api/routes", routeRoutes);
  app.use("/api/suppliers", supplierRoutes);
  app.use("/api/reference", referenceRoutes);
  app.use("/api/discount-mappings", discountMappingRoutes);
  app.use("/api/purchase-discounts", purchaseDiscountRoutes);
  app.use("/api/points", pointsRoutes);
  app.use("/api/turnover-discounts", turnoverDiscountRoutes);
  app.use("/api/dealer-turnover-discounts", dealerTurnoverDiscountRoutes);
  app.use("/api/schemes", schemeRoutes);
  app.use("/api/warehouses", warehouseRoutes);
  app.use("/api/purchase-orders", purchaseOrderRoutes);
  app.use('/api/grn', grnRoutes);
  app.use('/api/stock', stockRoutes);
  app.use('/api/stock-adjustments', stockAdjustmentRoutes);
  app.use('/api/purchase-wishlists', purchaseWishlistRoutes);
  app.use('/api/sales-orders', salesOrderRoutes);
  app.use('/api/sales-analytics', salesAnalyticsRoutes);
  app.use('/api/dealer-order-requests', dealerOrderRequestRoutes);
  app.use('/api/settings', appSettingsRoutes);
  app.use('/api/service-charges', serviceChargeMasterRoutes);
  app.use('/api/cheques', chequeRoutes);
  app.use('/api/dealer-invoices', dealerInvoiceRoutes);
  app.use('/api/invoice-print-templates', invoicePrintTemplateRoutes);
  app.use('/api/supplier-invoices', supplierInvoiceRoutes);
  app.use('/api/supplier-payments', supplierPaymentRoutes);
  app.use('/api/dealer-payments', dealerPaymentRoutes);
  app.use('/api/debit-notes', debitNoteRoutes);
  app.use('/api/credit-notes', creditNoteRoutes);
  app.use('/api/dealer-ledger', dealerLedgerRoutes);
  app.use('/api/supplier-ledger', supplierLedgerRoutes);
  app.use('/api/reconciliation', reconciliationRoutes);
  app.use('/api/vouchers', voucherRoutes);
  app.use('/api/journal-vouchers', journalVoucherRoutes);
  app.use('/api/account-master', accountMasterRoutes);
  app.use('/api/bank-accounts', bankAccountRoutes);
  app.use('/api/payment-allocations', paymentAllocationRoutes);
  app.use('/api/profit-analysis', profitAnalysisRoutes);
  app.use('/api/margin-analysis', marginAnalysisRoutes);
  app.use('/api/dealer-performance', dealerPerformanceRoutes);
  app.use('/api/product-recommendations', productRecommendationRoutes);
  app.use('/api/activity-logs', activityLogRoutes);
  app.use('/api/download-logs', downloadLogRoutes);
  app.use('/api/deleted-records', deletedRecordRoutes);
  app.use('/api/reports', priceDeviationRoutes);
  app.use('/api/balance-sheet', balanceSheetRoutes);
  app.use('/api/audit-trail', auditTrailRoutes);
  app.use('/api/trial-balance', trialBalanceRoutes);
  app.use('/api/day-book', dayBookRoutes);
  app.use('/api/ratio-analysis', ratioAnalysisRoutes);
  app.use('/api/funds-flow', fundsFlowRoutes);
  app.use('/api/financial-reports', financialReportsRoutes);
  app.use('/api/gst-reports', gstReportRoutes);
  app.use('/api/aging-reports', agingReportRoutes);
  app.use('/api/tds', tdsRoutes);
  app.use('/api/year-end', yearEndRoutes);
  app.use('/api/bank-reconciliation', bankReconciliationRoutes);
  app.use('/api/cash-flow', cashFlowRoutes);
  app.use('/api/capital', capitalRoutes);
  app.use('/api/loans', loanRoutes);
  app.use('/api/fixed-assets', fixedAssetRoutes);
  app.use('/api/test', testRoutes);
  app.use('/api/notifications', notificationRoutes);

  // Public Staff App version check endpoint (used by Force Update & Play Store fallback)
  app.get('/api/app-version', (req, res) => {
    const latestVersionCode = parseInt(process.env.STAFF_APP_LATEST_VERSION_CODE || '1', 10);
    const minVersionCode = parseInt(process.env.STAFF_APP_MIN_VERSION_CODE || '1', 10);
    const latestVersionName = process.env.STAFF_APP_LATEST_VERSION_NAME || '1.0';
    const forceUpdate = process.env.STAFF_APP_FORCE_UPDATE !== 'false';
    const message =
      process.env.STAFF_APP_UPDATE_MESSAGE ||
      'A new version of Jain Impex Staff App is available on Play Store. Please update to continue.';
    const playStoreUrl =
      process.env.STAFF_APP_PLAY_STORE_URL ||
      'https://play.google.com/store/apps/details?id=com.jainimpex.staff';

    res.json({
      success: true,
      packageId: 'com.jainimpex.staff',
      latestVersionCode,
      minVersionCode,
      latestVersionName,
      forceUpdate,
      message,
      playStoreUrl,
    });
  });
  app.use('/api/support/chat', chatRoutes);
  app.use('/api/collections', collectionRoutes);

  // Dealer App Routes (separate API prefix for app)
  app.use('/api/app/auth', appAuthRoutes);
  app.use('/api/app/products', appProductRoutes);
  app.use('/api/app/orders', appOrderRoutes);
  app.use('/api/app/invoices', appInvoiceRoutes);
  app.use('/api/app/ledger', appLedgerRoutes);
  app.use('/api/app/payments', appPaymentRoutes);
  app.use('/api/app/dashboard', appDashboardRoutes);
  app.use('/api/app/points', appPointsRoutes);
  app.use('/api/app/support/chat', appChatRoutes);
  app.use('/api/app/dealer', appDealerRoutes);
  app.use('/api/app/credit-notes', appCreditNoteRoutes);
  app.use('/api/app/order-requests', appDealerOrderRequestRoutes);

  // Sales Executive App Routes (separate API prefix for SE app)

  // Add logging middleware for SE routes (disabled)
  app.use('/api/se', (req, res, next) => { next(); });

  app.use('/api/se/auth', seAuthRoutes);
  app.use('/api/se/attendance', seAttendanceRoutes);
  app.use('/api/se/route-plan', seRoutePlanRoutes);
  app.use('/api/se/dealer-insights', seDealerInsightsRoutes);
  app.use('/api/se/dealers', seDealerRoutes);
  app.use('/api/se/sales-orders', seSalesOrderRoutes);
  app.use('/api/se/order-requests', seOrderRequestRoutes);
  app.use('/api/se/collections', seCollectionRoutes);
  app.use('/api/se/targets', seTargetRoutes);
  app.use('/api/se/expenses', seExpenseRoutes);
  app.use('/api/se/notifications', seNotificationRoutes);
  app.use('/api/se/dealer-visits', seDealerVisitRoutes);
  app.use('/api/se/daily-summary', seDailySummaryRoutes);
  app.use('/api/se/post-checkout-activity', sePostCheckoutRoutes);

  // Delivery Executive App Routes (separate API prefix for DE app)
  app.use('/api/de/auth', deAuthRoutes);
  app.use('/api/de/attendance', deAttendanceRoutes);
  app.use('/api/de/assignments', deAssignmentRoutes);
  app.use('/api/de/payments', dePaymentRoutes);
  app.use('/api/de/route-plan', deRoutePlanRoutes);
  app.use('/api/de/delivery-history', deDeliveryHistoryRoutes);
  app.use('/api/de/notifications', deNotificationRoutes);
  // Mobile app compatibility routes (using different paths)
  app.use('/api/de/route', deRoutePlanRoutes); // Mobile app uses /route instead of /route-plan
  app.use('/api/de/deliveries', deDeliveriesRoutes); // Mobile app uses /deliveries/today
  app.use('/api/de/deliveries', deDeliveryHistoryRoutes); // Mobile app uses /deliveries/history
  // Admin routes for delivery management (web app)
  app.use('/api/admin/deliveries', deAdminDeliveryRoutes);

  // ── Seed route — seeds standard ClaimTypes & ExpenseTypes across all company DBs ──
  app.post('/api/admin/seed-types', protect, seedTypesForAllCompanies);

  // Migration: Fix MRP for products (run once per company)
  app.post('/api/admin/migrate-mrp', protect, async (req, res) => {
    try {
      const company = req.body?.company || req.query?.company || 'jain-impex';
      const { getCompanyConnection } = await import('./config/multiDatabase.js');
      const { productSchema } = await import('./models/Product.js');

      const db = getCompanyConnection(company);
      const Product = db.models.Product || db.model('Product', productSchema);

      const products = await Product.find({ mrp: { $in: [null, undefined, 0] } }).lean();
      let updated = 0;

      for (const product of products) {
        if (!product.unitPrice || product.unitPrice <= 0) continue;
        const mrp = product.unitPrice;
        const gst = product.gst || 0;
        const newUnitPrice = gst > 0 ? parseFloat((mrp / (1 + gst / 100)).toFixed(2)) : mrp;

        await Product.updateOne({ _id: product._id }, { $set: { mrp, unitPrice: newUnitPrice, totalAmount: mrp } });
        updated++;
      }

      res.json({ success: true, message: `MRP migration completed for ${company}. Updated ${updated} products.` });
    } catch (error) {
      console.error('Migration error:', error);
      res.status(500).json({ success: false, message: error.message });
    }
  });

  // Serve uploaded files statically - use absolute path
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);

  // Serve uploaded files statically with proper headers
  app.use("/uploads", express.static(join(__dirname, "uploads"), {
    setHeaders: (res, path) => {
      // Set CORS headers for images
      res.set('Access-Control-Allow-Origin', '*');
      res.set('Access-Control-Allow-Methods', 'GET');
      res.set('Cache-Control', 'public, max-age=31536000'); // Cache for 1 year
    }
  }));

  // Serve public files (logo, etc.)
  app.use("/public", express.static(join(__dirname, "public")));

  // Root route
  app.get("/", (req, res) => {
    res.json({
      success: true,
      message: "CRM API is running! 🚀",
      worker: process.pid,
      features: [
        "Employee Management ✅",
        "Face Recognition ✅",
        "Attendance Tracking ✅",
        "JWT Authentication ✅",
        "File Uploads ✅",
      ],
      availableRoutes: [
        "GET  /api/categories",
        "POST /api/categories",
        "GET  /api/categories/:categoryId/subcategories",
        "POST /api/categories/:categoryId/subcategories",
        "GET  /api/subcategories/:subcategoryId/brands",
        "POST /api/subcategories/:subcategoryId/brands",
        "GET  /api/categories/stats",
        "GET  /api/products",
        "POST /api/products",
        "GET  /api/products/:id",
        "PUT  /api/products/:id",
        "DELETE /api/products/:id",
        "GET  /api/products/stats",
        "GET  /api/sales-orders",
        "POST /api/sales-orders",
        "GET  /api/sales-orders/:id",
        "PUT  /api/sales-orders/:id",
        "DELETE /api/sales-orders/:id",
        "GET  /api/sales-orders/stats/summary",
        "GET  /api/sales-orders/overdue",
        "GET  /api/cheques",
        "POST /api/cheques",
        "GET  /api/cheques/:id",
        "PUT  /api/cheques/:id",
        "DELETE /api/cheques/:id",
        "GET  /api/cheques/stats/summary",
        "PATCH /api/cheques/:id/status",
      ],
    });
  });

  // 404 handler
  app.use((req, res) => {
    res.status(404).json({
      success: false,
      message: `Route ${req.method} ${req.originalUrl} not found`,
      worker: process.pid,
    });
  });

  // Error handler
  app.use((err, req, res, next) => {
    console.error(`[Worker ${process.pid}] Error:`, err.message);
    res.status(500).json({
      success: false,
      message: err.message || "Internal Server Error",
      worker: process.pid,
    });
  });

  // Direct processing mode - no queue system needed

  // Initialize discount expiration cron job
  try {
    const scheduleDiscountExpiration = (await import('./cron/discountExpiration.js')).default;
    scheduleDiscountExpiration();
  } catch (error) {
    console.error('❌ Failed to initialize discount expiration cron job:', error);
  }

  // Initialize log cleanup cron job
  try {
    const scheduleLogCleanup = (await import('./cron/logCleanup.js')).default;
    scheduleLogCleanup();
  } catch (error) {
    console.error('❌ Failed to initialize log cleanup cron job:', error);
  }

  // Initialize scheduled pricing cron job
  try {
    const { startScheduledPricingJob } = await import('./cron/scheduledPricing.js');
    startScheduledPricingJob();
  } catch (error) {
    console.error('❌ Failed to initialize scheduled pricing cron job:', error);
  }

  // Initialize stock status auto-refresh cron job (every 3 hours)
  try {
    const scheduleStockStatusRefresh = (await import('./cron/stockStatusRefresh.js')).default;
    scheduleStockStatusRefresh();
  } catch (error) {
    console.error('❌ Failed to initialize stock status refresh cron job:', error);
  }

  // Expire pending Sales Orders centrally instead of making every open browser
  // run the same global mutation job.
  try {
    const { startSalesOrderExpirationCron } = await import('./cron/salesOrderExpiration.js');
    startSalesOrderExpirationCron();
  } catch (error) {
    console.error('❌ Failed to initialize Sales Order expiration cron job:', error);
  }

  // Initialize overdue payment reminder cron (daily 9 AM IST)
  try {
    const { startOverduePaymentCron } = await import('./cron/overduePaymentCron.js');
    startOverduePaymentCron();
  } catch (error) {
    console.error('❌ Failed to initialize overdue payment cron:', error);
  }

  // Initialize notification cleanup cron (daily 2 AM IST — deletes notifications > 7 days)
  try {
    const { startNotificationCleanupCron } = await import('./cron/notificationCleanup.js');
    startNotificationCleanupCron();
  } catch (error) {
    console.error('❌ Failed to initialize notification cleanup cron:', error);
  }

  // Initialize HRMS crons (leave accrual + no-punch-in alert)
  try {
    const { startHrmsCrons } = await import('./cron/hrmsCron.js');
    startHrmsCrons();
  } catch (error) {
    console.error('❌ Failed to initialize HRMS crons:', error);
  }

  // Initialize SE trail-history cleanup cron (keeps Firebase RTDB small)
  try {
    const { startTrackingHistoryCleanupCron } = await import('./cron/trackingHistoryCleanup.js');
    startTrackingHistoryCleanupCron();
  } catch (error) {
    console.error('❌ Failed to initialize trail-history cleanup cron:', error);
  }

  // Initialize SE Daily Summary cron (9 PM IST — generates daily performance reports)
  try {
    const { startSEDailySummaryCron } = await import('./cron/seDailySummary.js');
    startSEDailySummaryCron();
  } catch (error) {
    console.error('❌ Failed to initialize SE daily summary cron:', error);
  }

  // Initialize PO Expiration cron (8 AM IST — expire old POs + notify before expiry)
  try {
    const { startPOExpirationCron } = await import('./cron/poExpiration.js');
    startPOExpirationCron();
  } catch (error) {
    console.error('❌ Failed to initialize PO expiration cron:', error);
  }

  // Initialize SE Tracking Auto-Stop cron (11:59 PM IST — privacy: stop all tracking)
  try {
    await import('./cron/seTrackingAutoStop.js');
  } catch (error) {
    console.error('❌ Failed to initialize SE tracking auto-stop cron:', error);
  }

  // Initialize SE Selfie 60-day auto-cleanup cron (2:30 AM IST daily)
  try {
    const { startSelfieCleanupCron } = await import('./cron/selfieCleanup.js');
    startSelfieCleanupCron();
  } catch (error) {
    console.error('❌ Failed to initialize SE selfie cleanup cron:', error);
  }

  // Start server
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, '0.0.0.0', () => {
  });
}
