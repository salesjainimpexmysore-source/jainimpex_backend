/**
 * Dealer Order Request Controller — App (Dealer-facing)
 * Dealers submit cart as a request; admin approves/rejects from web.
 */

import mongoose from 'mongoose';
import { dealerOrderRequestSchema } from '../../models/DealerOrderRequest.js';
import { dealerSchema }             from '../../models/Dealer.js';
import { productSchema }            from '../../models/Product.js';
import { dealerPricingSchema }      from '../../models/DealerPricing.js';
import { discountMappingSchema }    from '../../models/DiscountMapping.js';
import { salesOrderSchema }         from '../../models/SalesOrder.js';
import { getPricingForProduct }     from './productController.js';

const getModels = (db) => ({
  DealerOrderRequest: db.models.DealerOrderRequest || db.model('DealerOrderRequest', dealerOrderRequestSchema),
  Dealer:             db.models.Dealer             || db.model('Dealer',             dealerSchema),
  Product:            db.models.Product            || db.model('Product',            productSchema),
  DealerPricing:      db.models.DealerPricing      || db.model('DealerPricing',      dealerPricingSchema),
  DiscountMapping:    db.models.DiscountMapping    || db.model('DiscountMapping',    discountMappingSchema),
  SalesOrder:         db.models.SalesOrder         || db.model('SalesOrder',         salesOrderSchema),
});

// ── POST /api/app/order-requests ─────────────────────────────────────────────
// Dealer submits cart as a new order request
export const createOrderRequest = async (req, res) => {
  try {
    const models = getModels(req.dbConnection);
    const { DealerOrderRequest, Dealer, Product } = models;

    const dealer = await Dealer.findOne({ code: req.user.username });
    if (!dealer) return res.status(404).json({ success: false, message: 'Dealer not found' });

    const { products: cartItems = [], notes = '' } = req.body;

    if (!cartItems.length) {
      return res.status(400).json({ success: false, message: 'Cart is empty' });
    }

    // Build product lines with pricing snapshot
    const productLines = [];
    let grossAmount = 0;
    let totalGst    = 0;

    for (const item of cartItems) {
      if (!item?.productId || !mongoose.isValidObjectId(item.productId)) {
        return res.status(400).json({ success: false, message: 'Invalid product ID in cart' });
      }
      const qty = Number(item.quantity);
      if (!Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json({ success: false, message: 'Product quantity must be greater than zero' });
      }

      const product = await Product.findById(item.productId)
        .populate('brand', 'name')
        .populate('category', 'name')
        .populate('subcategory', 'name')
        .lean();

      if (!product) continue;

      // Get dealer price with direct discount (matches product catalog & details)
      const pricingInfo = await getPricingForProduct(product, models, dealer.dealerType || dealer.type || null);
      const dealerPrice = pricingInfo.dealerPrice;
      const gstRate     = product.gst || 0;
      const lineTotal   = Math.round(dealerPrice * qty * 100) / 100;
      // GST is reverse-calculated (MRP/dealerPrice already includes GST)
      const lineGst     = gstRate > 0 ? Math.round((lineTotal - lineTotal / (1 + gstRate / 100)) * 100) / 100 : 0;

      grossAmount += lineTotal;
      totalGst    += lineGst;

      productLines.push({
        product:     product._id,
        productCode: product.productCode || '',
        productName: product.itemName    || '',
        HSNCode:     product.HSNCode     || '',
        quantity:    qty,
        unit:        product.unit        || '',
        dealerPrice,
        gst:         gstRate,
        totalPrice:  lineTotal,
        brand:       product.brand?.name       || '',
        category:    product.category?.name    || '',
        subcategory: product.subcategory?.name || '',
      });
    }

    if (!productLines.length) {
      return res.status(400).json({ success: false, message: 'No valid products in cart' });
    }

    const requestNumber = await DealerOrderRequest.generateRequestNumber();

    const request = await DealerOrderRequest.create({
      requestNumber,
      dealer:      dealer._id,
      dealerName:  dealer.name,
      dealerCode:  dealer.code,
      dealerPhone: dealer.phone,
      products:    productLines,
      grossAmount,
      totalGst,
      totalAmount: grossAmount, // MRP already includes GST, no need to add
      notes,
      status:      'Pending',
      requestDate: new Date(),
    });

    // Notify admin about new dealer order
    try {
      const { notifyNewDealerOrder } = await import('../../services/adminNotificationService.js');
      notifyNewDealerOrder(dealer.name, request.requestNumber, req.company || 'jain-impex');
    } catch (e) { /* non-blocking */ }

    return res.status(201).json({
      success: true,
      message: 'Order request submitted successfully',
      request: {
        _id:           request._id,
        requestNumber: request.requestNumber,
        status:        request.status,
        totalAmount:   request.totalAmount,
        requestDate:   request.requestDate,
      },
    });
  } catch (error) {
    console.error('createOrderRequest error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── GET /api/app/order-requests ──────────────────────────────────────────────
// Dealer views their own requests + linked SOs
export const getMyOrderRequests = async (req, res) => {
  try {
    const { DealerOrderRequest, Dealer, SalesOrder } = getModels(req.dbConnection);

    const dealer = await Dealer.findOne({ code: req.user.username });
    if (!dealer) return res.status(404).json({ success: false, message: 'Dealer not found' });

    const { page = 1, limit = 20, status } = req.query;
    const query = { dealer: dealer._id };
    if (status && status !== 'All') query.status = status;

    const skip    = (parseInt(page) - 1) * parseInt(limit);
    const [requests, total] = await Promise.all([
      DealerOrderRequest.find(query)
        .sort({ requestDate: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      DealerOrderRequest.countDocuments(query),
    ]);

    // Batch-fetch linked SalesOrder summaries in 1 query instead of N queries
    const allSoIds = [...new Set(
      requests.flatMap((r) => (r.salesOrders || []).map((id) => String(id)))
    )];
    const soDocs = allSoIds.length > 0
      ? await SalesOrder.find({ _id: { $in: allSoIds } })
          .select('orderNumber status totalAmount orderDate products')
          .lean()
      : [];
    const soMap = new Map(soDocs.map((so) => [String(so._id), so]));

    const enriched = requests.map((reqDoc) => ({
      ...reqDoc,
      linkedSalesOrders: (reqDoc.salesOrders || [])
        .map((id) => soMap.get(String(id)))
        .filter(Boolean),
    }));

    return res.json({
      success: true,
      requests: enriched,
      pagination: {
        currentPage:  parseInt(page),
        totalPages:   Math.ceil(total / parseInt(limit)),
        totalRequests: total,
        hasNext: skip + requests.length < total,
        hasPrev: parseInt(page) > 1,
      },
    });
  } catch (error) {
    console.error('getMyOrderRequests error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── GET /api/app/order-requests/:id ─────────────────────────────────────────
export const getOrderRequestDetail = async (req, res) => {
  try {
    const { DealerOrderRequest, Dealer, SalesOrder } = getModels(req.dbConnection);

    const dealer = await Dealer.findOne({ code: req.user.username });
    if (!dealer) return res.status(404).json({ success: false, message: 'Dealer not found' });

    const request = await DealerOrderRequest.findOne({
      _id: req.params.id,
      dealer: dealer._id,
    }).lean();

    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });

    let linkedSalesOrders = [];
    if (request.salesOrders?.length) {
      linkedSalesOrders = await SalesOrder.find({ _id: { $in: request.salesOrders } })
        .select('orderNumber status totalAmount orderDate products')
        .lean();
    }

    return res.json({ success: true, request: { ...request, linkedSalesOrders } });
  } catch (error) {
    console.error('getOrderRequestDetail error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};
