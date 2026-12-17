import { dealerPricingSchema } from "../models/DealerPricing.js";
import { dealerPricingHistorySchema } from "../models/DealerPricingHistory.js";
import { productSchema } from "../models/Product.js";
import { discountMappingSchema } from "../models/DiscountMapping.js";
import { purchaseDiscountMappingSchema } from "../models/PurchaseDiscountMapping.js";
import { supplierInvoiceSchema } from "../models/SupplierInvoice.js";
import { supplierSchema } from "../models/Supplier.js";
import { brandSchema } from "../models/Brand.js";
import { categorySchema } from "../models/Category.js";
import { subcategorySchema } from "../models/Subcategory.js";
import { extendedSubcategorySchema } from "../models/ExtendedSubcategory.js";

const ensureSyncModels = (dbConnection) => ({
  DealerPricing:
    dbConnection.models.DealerPricing ||
    dbConnection.model("DealerPricing", dealerPricingSchema),
  DealerPricingHistory:
    dbConnection.models.DealerPricingHistory ||
    dbConnection.model("DealerPricingHistory", dealerPricingHistorySchema),
  Product:
    dbConnection.models.Product || dbConnection.model("Product", productSchema),
  DiscountMapping:
    dbConnection.models.DiscountMapping ||
    dbConnection.model("DiscountMapping", discountMappingSchema),
  PurchaseDiscountMapping:
    dbConnection.models.PurchaseDiscountMapping ||
    dbConnection.model("PurchaseDiscountMapping", purchaseDiscountMappingSchema),
  SupplierInvoice:
    dbConnection.models.SupplierInvoice ||
    dbConnection.model("SupplierInvoice", supplierInvoiceSchema),
  Supplier:
    dbConnection.models.Supplier ||
    dbConnection.model("Supplier", supplierSchema),
  Brand: dbConnection.models.Brand || dbConnection.model("Brand", brandSchema),
  Category:
    dbConnection.models.Category ||
    dbConnection.model("Category", categorySchema),
  Subcategory:
    dbConnection.models.Subcategory ||
    dbConnection.model("Subcategory", subcategorySchema),
  ExtendedSubcategory:
    dbConnection.models.ExtendedSubcategory ||
    dbConnection.model("ExtendedSubcategory", extendedSubcategorySchema),
});

const computeEffectiveInvoiceUnitCost = (item) => {
  const afterCost = Number(item?.afterDiscountCost || 0);
  if (afterCost > 0) return parseFloat(afterCost.toFixed(2));

  const qty = Number(item?.quantity || 0);
  const total = Number(item?.totalPrice || 0);
  if (qty > 0 && total > 0) return parseFloat((total / qty).toFixed(2));

  let price = Number(item?.unitPrice || 0);
  if (price <= 0) return 0;

  const directPct = Number(
    item?.purchaseDiscount?.directDiscountPercentage ||
      item?.directDiscount ||
      0
  );
  const extraPct = Number(
    item?.purchaseDiscount?.supplierExtraDiscountPercentage || 0
  );
  const floatPct = Number(
    item?.purchaseDiscount?.floatingDiscountPercentage ||
      item?.floatingDiscount ||
      0
  );

  if (directPct > 0) price -= (price * directPct) / 100;
  if (extraPct > 0) price -= (price * extraPct) / 100;
  if (floatPct > 0) price -= (price * floatPct) / 100;

  return parseFloat(Math.max(0, price).toFixed(2));
};

export const syncDealerPricingFromSupplierInvoice = async (
  dbConnection,
  supplierInvoice,
  userId = null,
  { session = null } = {}
) => {
  if (!dbConnection || !supplierInvoice?.items?.length) return;

  const { DealerPricing, DealerPricingHistory, Product } =
    ensureSyncModels(dbConnection);
  const supplierId = supplierInvoice.supplier?._id || supplierInvoice.supplier;
  const invoiceDate = supplierInvoice.invoiceDate || new Date();

  for (const item of supplierInvoice.items) {
    const productId = item?.product?._id || item?.product;
    if (!productId) continue;

    const effectiveCost = computeEffectiveInvoiceUnitCost(item);
    if (effectiveCost <= 0) continue;

    try {
      const existingQuery = DealerPricing.findOne({
        product: productId,
        isActive: true,
      });
      if (session) existingQuery.session(session);
      let pricing = await existingQuery;

      if (pricing) {
        pricing.purchasePrice = effectiveCost;
        pricing.purchasePriceSource = "supplier_invoice";
        pricing.lastPurchasePriceUpdate = new Date();
        pricing.lastPurchaseDate = invoiceDate;
        if (supplierId) pricing.lastPurchaseSupplier = supplierId;
        pricing.lastSupplierInvoice = supplierInvoice._id;
        if (userId) pricing.updatedBy = userId;
        await pricing.save(session ? { session } : undefined);

        try {
          await DealerPricingHistory.logPriceChange({
            product: productId,
            oldPrice: pricing.sellingPrice,
            newPrice: pricing.sellingPrice,
            changeType: "manual",
            changeMethod: "direct_update",
            reason: `Purchase price auto-updated from approved Supplier Invoice: ${supplierInvoice.invoiceNumber}`,
            changedBy: userId || null,
          });
        } catch (historyError) {
          console.error(
            "DealerPricingHistory warning (supplier invoice):",
            historyError.message
          );
        }
      } else {
        const prodQuery = Product.findById(productId);
        if (session) prodQuery.session(session);
        const product = await prodQuery;
        if (!product) continue;

        const gstRate = Number(product.gst) || 0;
        const mrpVal = Number(product.mrp) || 0;
        const unitVal = Number(product.unitPrice) || 0;
        const slabVal = Number(product.rateSlabs?.[0]?.rate) || 0;
        const sellingPrice =
          unitVal > 0
            ? parseFloat(unitVal.toFixed(2))
            : mrpVal > 0
            ? parseFloat((mrpVal / (1 + gstRate / 100)).toFixed(2))
            : slabVal > 0
            ? slabVal
            : effectiveCost;

        pricing = new DealerPricing({
          product: productId,
          purchasePrice: effectiveCost,
          sellingPrice,
          mrp: mrpVal > 0 ? mrpVal : undefined,
          lastPurchaseDate: invoiceDate,
          lastPurchaseSupplier: supplierId || undefined,
          lastPurchasePriceUpdate: new Date(),
          lastSupplierInvoice: supplierInvoice._id,
          purchasePriceSource: "supplier_invoice",
          isActive: true,
          createdBy: userId || null,
        });
        await pricing.save(session ? { session } : undefined);

        try {
          await DealerPricingHistory.logPriceChange({
            product: productId,
            oldPrice: 0,
            newPrice: sellingPrice,
            changeType: "manual",
            changeMethod: "direct_update",
            reason: `Auto-created from approved Supplier Invoice: ${supplierInvoice.invoiceNumber}`,
            changedBy: userId || null,
          });
        } catch (historyError) {
          console.error(
            "DealerPricingHistory warning (supplier invoice create):",
            historyError.message
          );
        }
      }
    } catch (itemError) {
      console.error(
        `DealerPricing sync error for supplier invoice product ${productId}:`,
        itemError.message
      );
    }
  }
};

const activeRefreshState = new Map();

export const scheduleDealerPricingDiscountRefresh = (dbConnection) => {
  if (!dbConnection) return;
  const dbKey = dbConnection.name || "default";
  const current = activeRefreshState.get(dbKey) || {
    running: false,
    pending: false,
    timer: null,
  };

  if (current.running) {
    current.pending = true;
    activeRefreshState.set(dbKey, current);
    return;
  }

  // Debounce rapid discount edits/approvals by 2 seconds
  if (current.timer) clearTimeout(current.timer);
  current.timer = setTimeout(async () => {
    const state = activeRefreshState.get(dbKey) || {};
    state.running = true;
    state.pending = false;
    state.timer = null;
    activeRefreshState.set(dbKey, state);

    try {
      const { DealerPricing } = ensureSyncModels(dbConnection);
      await DealerPricing.updateAllDiscountInfo(null, { syncInvoices: false });
    } catch (error) {
      console.error(
        `Background DealerPricing discount refresh failed (${dbKey}):`,
        error.message
      );
    } finally {
      const latest = activeRefreshState.get(dbKey);
      const shouldRerun = Boolean(latest?.pending);
      activeRefreshState.set(dbKey, { running: false, pending: false, timer: null });
      if (shouldRerun) {
        scheduleDealerPricingDiscountRefresh(dbConnection);
      }
    }
  }, 2000);
  activeRefreshState.set(dbKey, current);
};
