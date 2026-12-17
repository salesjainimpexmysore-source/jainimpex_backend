import { productSchema } from '../../models/Product.js';
import { dealerSchema } from '../../models/Dealer.js';
import { discountMappingSchema } from '../../models/DiscountMapping.js';
import { dealerPricingSchema } from '../../models/DealerPricing.js';
import { stockMovementSchema } from '../../models/Stock.js';
import { grnSchema } from '../../models/GRN.js';
import { categorySchema } from '../../models/Category.js';
import { subcategorySchema } from '../../models/Subcategory.js';
import { extendedSubcategorySchema } from '../../models/ExtendedSubcategory.js';
import { brandSchema } from '../../models/Brand.js';
import { buildProductSearchConditions, buildSeparatorInsensitivePattern } from '../../utils/productSearch.js';

// ── Model helper (company-specific connection) ────────────────────────────────
const getModels = (db) => ({
  Product:        db.models.Product        || db.model('Product',        productSchema),
  Dealer:         db.models.Dealer         || db.model('Dealer',         dealerSchema),
  DiscountMapping:db.models.DiscountMapping|| db.model('DiscountMapping',discountMappingSchema),
  DealerPricing:  db.models.DealerPricing  || db.model('DealerPricing',  dealerPricingSchema),
  StockMovement:  db.models.StockMovement  || db.model('StockMovement',  stockMovementSchema),
  GRN:            db.models.GRN            || db.model('GRN',            grnSchema),
  Category:       db.models.Category       || db.model('Category',       categorySchema),
  Subcategory:    db.models.Subcategory    || db.model('Subcategory',    subcategorySchema),
  ExtendedSubcategory: db.models.ExtendedSubcategory || db.model('ExtendedSubcategory', extendedSubcategorySchema),
  Brand:          db.models.Brand          || db.model('Brand',          brandSchema),
});

// ── Permission filter builder ─────────────────────────────────────────────────
/**
 * Build a MongoDB filter that respects the dealer's allowed brands/categories/subcategories.
 * Logic:
 *   - No allowedBrands → all active products
 *   - allowedBrands only → all active products from those brands
 *   - allowedBrands + allowedCategories/Subcategories → hierarchical filter per brand
 */
async function buildPermissionFilter(dealer, models) {
  const { Category, Subcategory } = models;

  const brandIds = (dealer.allowedBrands || []).map(b =>
    typeof b === 'object' ? b._id : b
  );

  // No restrictions → all active products
  if (brandIds.length === 0) {
    return { status: 'active' };
  }

  const categoryIds = (dealer.allowedCategories || []).map(c =>
    typeof c === 'object' ? c._id : c
  );
  const subcategoryIds = (dealer.allowedSubcategories || []).map(s =>
    typeof s === 'object' ? s._id : s
  );

  // Brand-only restriction
  if (categoryIds.length === 0 && subcategoryIds.length === 0) {
    return { status: 'active', brand: { $in: brandIds } };
  }

  // Hierarchical: build per-brand OR conditions
  const orConditions = [];

  for (const brandId of brandIds) {
    const brandIdStr = brandId.toString();

    // Categories belonging to this brand
    const brandCats = categoryIds.length > 0
      ? (await Category.find({ _id: { $in: categoryIds }, brand: brandId }).select('_id')).map(c => c._id)
      : [];

    // Subcategories belonging to this brand's categories
    let brandSubs = [];
    if (subcategoryIds.length > 0) {
      const allBrandCats = await Category.find({ brand: brandId }).select('_id');
      brandSubs = (await Subcategory.find({
        _id: { $in: subcategoryIds },
        category: { $in: allBrandCats.map(c => c._id) }
      }).select('_id')).map(s => s._id);
    }

    if (brandSubs.length > 0) {
      orConditions.push({ status: 'active', brand: brandId, subcategory: { $in: brandSubs } });
    } else if (brandCats.length > 0) {
      orConditions.push({ status: 'active', brand: brandId, category: { $in: brandCats } });
    } else {
      // Brand selected but no matching categories/subcategories → all products from brand
      orConditions.push({ status: 'active', brand: brandId });
    }
  }

  if (orConditions.length === 0) return { _id: null }; // no access
  if (orConditions.length === 1) return orConditions[0];
  return { $or: orConditions };
}

// ── Stock calculator (reused for list + detail) ───────────────────────────────
async function calcAvailableStock(productId, models) {
  const { StockMovement } = models;
  try {
    // StockMovement already reflects GRN accepted quantities (excluding damage),
    // adjustments, transfers, and confirmed Sales Order reservations (OUT).
    // Summing IN minus OUT avoids stale balance snapshots and avoids double-deducting
    // damaged or blocked stock.
    const rows = await StockMovement.aggregate([
      { $match: { productId } },
      {
        $group: {
          _id: '$warehouseId',
          netStock: {
            $sum: {
              $cond: [
                { $eq: ['$type', 'IN'] },
                '$quantity',
                { $multiply: ['$quantity', -1] }
              ]
            }
          }
        }
      }
    ]);

    const total = rows.reduce((sum, row) => sum + Math.max(0, Number(row.netStock || 0)), 0);
    return Math.max(0, Math.round(total));
  } catch {
    return 0;
  }
}

// ── Pricing helper ────────────────────────────────────────────────────────────
export async function getPricingForProduct(product, models, dealerType = null) {
  const { DealerPricing, DiscountMapping } = models;

  const dealerPricing = await DealerPricing.findOne({ product: product._id, isActive: true });

  let mrp = 0;
  let dealerPrice = 0;

  if (dealerPricing) {
    // Use product.mrp (set in Product Master) as the authoritative MRP
    // Fall back to dealerPricing.mrp, then product.totalAmount
    mrp         = product.mrp || dealerPricing.mrp || product.totalAmount || (dealerPricing.sellingPrice * (1 + (product.gst || 0) / 100));
    dealerPrice = mrp; // Start with MRP (GST inclusive) — discount will be applied on MRP
    console.log(`📊 MRP for ${product.itemName}: product.mrp=${product.mrp}, dealerPricing.mrp=${dealerPricing.mrp}, totalAmount=${product.totalAmount}, sellingPrice=${dealerPricing.sellingPrice}, FINAL mrp=${mrp}`);
  } else {
    // No DealerPricing record — use product.mrp or product.totalAmount
    mrp         = product.mrp || product.totalAmount || (product.rateSlabs?.length > 0 ? product.rateSlabs[0].rate * (1 + (product.gst || 0) / 100) : 0);
    dealerPrice = mrp;
    console.log(`📊 MRP for ${product.itemName} (no pricing): product.mrp=${product.mrp}, totalAmount=${product.totalAmount}, FINAL mrp=${mrp}`);
  }

  // Build discount query — match by product hierarchy (only include non-null refs)
  const orConditions = [];
  if (product.brand?._id || product.brand)
    orConditions.push({ targetType: 'brand',                brand:                product.brand?._id       || product.brand       });
  if (product.category?._id || product.category)
    orConditions.push({ targetType: 'category',             category:             product.category?._id    || product.category    });
  if (product.subcategory?._id || product.subcategory)
    orConditions.push({ targetType: 'subcategory',          subcategory:          product.subcategory?._id || product.subcategory });
  if (product.subcategory1?._id || product.subcategory1)
    orConditions.push({ targetType: 'extendedSubcategory1', extendedSubcategory1: product.subcategory1?._id || product.subcategory1 });
  if (product.subcategory2?._id || product.subcategory2)
    orConditions.push({ targetType: 'extendedSubcategory2', extendedSubcategory2: product.subcategory2?._id || product.subcategory2 });
  orConditions.push({ targetType: 'product', product: product._id });

  const discountQuery = {
    mappingType: 'sales',
    status: 'Approved',
    isActive: true,
    validFrom: { $lte: new Date() },
    validTo:   { $gte: new Date() },
    $or: orConditions,
  };

  // Filter by dealer type — empty array means applies to all
  if (dealerType) {
    discountQuery.$and = [{
      $or: [
        { applicableDealerTypes: { $size: 0 } },
        { applicableDealerTypes: { $exists: false } },
        { applicableDealerTypes: dealerType },
      ]
    }];
  }

  const discountMappings = await DiscountMapping.find(discountQuery).sort({ priority: -1, createdAt: -1 }).lean();
  console.log(`🏷️ Discounts for ${product.itemName}: found ${discountMappings.length}, dealerType: ${dealerType}`);

  // Nearest-parent resolution: product > extendedSubcategory2 > extendedSubcategory1 > subcategory > category > brand
  const pid = String(product._id || '');
  const pExt2 = String(product.subcategory2?._id || product.subcategory2 || '');
  const pExt1 = String(product.subcategory1?._id || product.subcategory1 || '');
  const pSub = String(product.subcategory?._id || product.subcategory || '');
  const pCat = String(product.category?._id || product.category || '');
  const pBrand = String(product.brand?._id || product.brand || '');

  const hierarchyChecks = [
    (d) => d.targetType === 'product' && String(d.product) === pid,
    (d) => pExt2 && d.targetType === 'extendedSubcategory2' && String(d.extendedSubcategory2) === pExt2,
    (d) => pExt1 && d.targetType === 'extendedSubcategory1' && String(d.extendedSubcategory1) === pExt1,
    (d) => pSub && d.targetType === 'subcategory' && String(d.subcategory) === pSub,
    (d) => pCat && d.targetType === 'category' && String(d.category) === pCat,
    (d) => pBrand && d.targetType === 'brand' && String(d.brand) === pBrand,
  ];

  let nearestMapping = null;
  for (const check of hierarchyChecks) {
    const found = discountMappings.find((d) => check(d) && (
      d.discountType === 'direct' ||
      ((d.discountType === 'level_based' || d.discountType === 'both') && Array.isArray(d.levels) && d.levels.length > 0)
    ));
    if (found) {
      nearestMapping = found;
      break;
    }
  }

  let directDiscountPct = 0;
  let appliedDiscount = null;
  if (nearestMapping && (nearestMapping.discountType === 'direct' || nearestMapping.discountType === 'both') && nearestMapping.directDiscountPercentage > 0) {
    directDiscountPct = Number(nearestMapping.directDiscountPercentage);
    appliedDiscount = {
      discountId:         nearestMapping._id,
      discountPercentage: directDiscountPct,
      level:              'Direct',
      validFrom:          nearestMapping.validFrom,
      validTo:            nearestMapping.validTo,
    };
  }

  // For dealer app: only apply DIRECT discount automatically
  // Level-based discounts are selected manually during invoice/order creation
  if (directDiscountPct > 0) {
    console.log(`💰 Applying ${directDiscountPct}% direct discount to ${product.itemName}: ${dealerPrice} → ${dealerPrice * (1 - directDiscountPct / 100)}`);
    dealerPrice = dealerPrice * (1 - directDiscountPct / 100);
  }

  return {
    mrp:                  Math.round(mrp * 100) / 100,
    dealerPrice:          Math.round(dealerPrice * 100) / 100,
    originalDealerPrice:  Math.round(mrp * 100) / 100, // MRP before discount (GST inclusive)
    hasOffer:             directDiscountPct > 0,
    discountPercentage:   directDiscountPct,
    directDiscountPercentage: directDiscountPct,
    discount:             appliedDiscount,
  };
}

// ── GET /api/app/products ─────────────────────────────────────────────────────
export const getProductsForDealer = async (req, res) => {
  try {
    const models = getModels(req.dbConnection);
    const { Product, Dealer } = models;

    console.log(`🏢 getProductsForDealer - company: ${req.company}, db: ${req.dbConnection.name}`);

    const {
      page = 1,
      limit = 20,
      search,
      category,
      subcategory,
      brand,
    } = req.query;

    // Identify dealer by username (dealer code)
    const dealer = await Dealer.findOne({ code: req.user.username })
      .populate('allowedBrands',       '_id name')
      .populate('allowedCategories',    '_id name')
      .populate('allowedSubcategories', '_id name');

    if (!dealer) {
      console.log(`❌ Dealer not found - username: ${req.user.username}, company: ${req.company}`);
      return res.status(404).json({ success: false, message: 'Dealer not found' });
    }

    console.log(`✅ Dealer found: ${dealer.name} (${dealer.code}) in ${req.company}`);

    // Build permission-aware base filter
    const permFilter = await buildPermissionFilter(dealer, models);

    // Merge with user-supplied filters
    const filter = { ...permFilter };

    const searchPattern = buildSeparatorInsensitivePattern(search);
    const searchOr = buildProductSearchConditions(search, [
      'productCode',
      'itemName',
      'aliasName',
      'HSNCode',
      'description',
    ]);
    if (searchPattern) {
      const { Category, Subcategory, Brand } = models;
      const [matchingBrands, matchingCategories, matchingSubcategories] = await Promise.all([
        Brand.find({ name: { $regex: searchPattern, $options: 'i' } }).select('_id').lean(),
        Category.find({ name: { $regex: searchPattern, $options: 'i' } }).select('_id').lean(),
        Subcategory.find({ name: { $regex: searchPattern, $options: 'i' } }).select('_id').lean(),
      ]);
      if (matchingBrands.length) searchOr.push({ brand: { $in: matchingBrands.map(b => b._id) } });
      if (matchingCategories.length) searchOr.push({ category: { $in: matchingCategories.map(c => c._id) } });
      if (matchingSubcategories.length) searchOr.push({ subcategory: { $in: matchingSubcategories.map(s => s._id) } });
    }
    if (searchOr.length > 0) {
      // Merge with existing permission $or via $and so search cannot broaden access.
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
        delete filter.$or;
      } else {
        filter.$or = searchOr;
      }
    }

    // Additional user-supplied filters combined via $and so they cannot override permFilter
    const extraFilters = [];
    if (category)    extraFilters.push({ category });
    if (subcategory) extraFilters.push({ subcategory });
    if (brand)       extraFilters.push({ brand });
    if (extraFilters.length > 0) {
      filter.$and = [...(filter.$and || []), ...extraFilters];
    }

    const pageNum  = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
    const skip     = (pageNum - 1) * limitNum;

    const [products, total] = await Promise.all([
      Product.find(filter)
        .populate('category',    'name')
        .populate('subcategory', 'name')
        .populate('brand',       'name')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Product.countDocuments(filter),
    ]);

    console.log(`📦 Products query - company: ${req.company}, found: ${products.length}, total: ${total}, db: ${req.dbConnection.name}`);

    // Batch-enrich pricing + stock in 3 queries instead of 3*N queries
    const { DealerPricing, DiscountMapping, StockMovement } = models;
    const productIds = products.map((p) => p._id);
    const brandIds = [...new Set(products.map((p) => String(p.brand?._id || p.brand || '')).filter(Boolean))];
    const categoryIds = [...new Set(products.map((p) => String(p.category?._id || p.category || '')).filter(Boolean))];
    const subcategoryIds = [...new Set(products.map((p) => String(p.subcategory?._id || p.subcategory || '')).filter(Boolean))];
    const ext1Ids = [...new Set(products.map((p) => String(p.subcategory1?._id || p.subcategory1 || '')).filter(Boolean))];
    const ext2Ids = [...new Set(products.map((p) => String(p.subcategory2?._id || p.subcategory2 || '')).filter(Boolean))];

    const now = new Date();
    const orDiscountConds = [{ targetType: 'product', product: { $in: productIds } }];
    if (brandIds.length) orDiscountConds.push({ targetType: 'brand', brand: { $in: brandIds } });
    if (categoryIds.length) orDiscountConds.push({ targetType: 'category', category: { $in: categoryIds } });
    if (subcategoryIds.length) orDiscountConds.push({ targetType: 'subcategory', subcategory: { $in: subcategoryIds } });
    if (ext1Ids.length) orDiscountConds.push({ targetType: 'extendedSubcategory1', extendedSubcategory1: { $in: ext1Ids } });
    if (ext2Ids.length) orDiscountConds.push({ targetType: 'extendedSubcategory2', extendedSubcategory2: { $in: ext2Ids } });

    const batchDiscountQuery = {
      mappingType: 'sales',
      status: 'Approved',
      isActive: true,
      validFrom: { $lte: now },
      validTo: { $gte: now },
      $or: orDiscountConds,
    };
    if (dealer.dealerType) {
      batchDiscountQuery.$and = [{
        $or: [
          { applicableDealerTypes: { $size: 0 } },
          { applicableDealerTypes: { $exists: false } },
          { applicableDealerTypes: dealer.dealerType },
        ],
      }];
    }

    const [pricingDocs, discountDocs, stockAggRows] = productIds.length
      ? await Promise.all([
          DealerPricing.find({ product: { $in: productIds }, isActive: true }).lean(),
          DiscountMapping.find(batchDiscountQuery).sort({ priority: -1, createdAt: -1 }).lean(),
          StockMovement.aggregate([
            { $match: { productId: { $in: productIds } } },
            {
              $group: {
                _id: { productId: '$productId', warehouseId: '$warehouseId' },
                netStock: {
                  $sum: {
                    $cond: [{ $eq: ['$type', 'IN'] }, '$quantity', { $multiply: ['$quantity', -1] }],
                  },
                },
              },
            },
          ]),
        ])
      : [[], [], []];

    const pricingMap = new Map(pricingDocs.map((dp) => [String(dp.product), dp]));
    const stockByProduct = new Map();
    for (const row of stockAggRows) {
      const pid = String(row._id.productId);
      stockByProduct.set(pid, (stockByProduct.get(pid) || 0) + Math.max(0, Number(row.netStock || 0)));
    }

    const enriched = products.map((product) => {
      const pid = String(product._id);
      const dp = pricingMap.get(pid);
      const mrp = dp
        ? (product.mrp || dp.mrp || product.totalAmount || (dp.sellingPrice * (1 + (product.gst || 0) / 100)))
        : (product.mrp || product.totalAmount || (product.rateSlabs?.length > 0 ? product.rateSlabs[0].rate * (1 + (product.gst || 0) / 100) : 0));

      const pBrand = String(product.brand?._id || product.brand || '');
      const pCat = String(product.category?._id || product.category || '');
      const pSub = String(product.subcategory?._id || product.subcategory || '');
      const pExt1 = String(product.subcategory1?._id || product.subcategory1 || '');
      const pExt2 = String(product.subcategory2?._id || product.subcategory2 || '');

      const hierarchyChecks = [
        (d) => d.targetType === 'product' && String(d.product) === pid,
        (d) => pExt2 && d.targetType === 'extendedSubcategory2' && String(d.extendedSubcategory2) === pExt2,
        (d) => pExt1 && d.targetType === 'extendedSubcategory1' && String(d.extendedSubcategory1) === pExt1,
        (d) => pSub && d.targetType === 'subcategory' && String(d.subcategory) === pSub,
        (d) => pCat && d.targetType === 'category' && String(d.category) === pCat,
        (d) => pBrand && d.targetType === 'brand' && String(d.brand) === pBrand,
      ];

      let nearestMapping = null;
      for (const check of hierarchyChecks) {
        const found = discountDocs.find((d) => check(d) && (
          d.discountType === 'direct' ||
          ((d.discountType === 'level_based' || d.discountType === 'both') && Array.isArray(d.levels) && d.levels.length > 0)
        ));
        if (found) {
          nearestMapping = found;
          break;
        }
      }

      let directDiscountPct = 0;
      let appliedDiscount = null;
      if (nearestMapping && (nearestMapping.discountType === 'direct' || nearestMapping.discountType === 'both') && nearestMapping.directDiscountPercentage > 0) {
        directDiscountPct = Number(nearestMapping.directDiscountPercentage);
        appliedDiscount = {
          discountId: nearestMapping._id,
          discountPercentage: directDiscountPct,
          level: 'Direct',
          validFrom: nearestMapping.validFrom,
          validTo: nearestMapping.validTo,
        };
      }

      const dealerPrice = directDiscountPct > 0 ? mrp * (1 - directDiscountPct / 100) : mrp;
      const availableStock = Math.max(0, Math.round(stockByProduct.get(pid) || 0));

      return {
        ...product,
        mrp: Math.round(mrp * 100) / 100,
        dealerPrice: Math.round(dealerPrice * 100) / 100,
        originalDealerPrice: Math.round(mrp * 100) / 100,
        hasOffer: directDiscountPct > 0,
        discountPercentage: directDiscountPct,
        directDiscountPercentage: directDiscountPct,
        discount: appliedDiscount,
        availableStock,
        isOutOfStock: availableStock <= 0,
      };
    });

    res.json({
      success: true,
      products: enriched,
      pagination: {
        currentPage:  pageNum,
        totalPages:   Math.ceil(total / limitNum),
        totalProducts: total,
        hasNext:      skip + products.length < total,
        hasPrev:      pageNum > 1,
      },
    });
  } catch (error) {
    console.error('Error getting products for dealer:', error);
    res.status(500).json({ success: false, message: 'Error fetching products', error: error.message });
  }
};

// ── GET /api/app/products/:id ─────────────────────────────────────────────────
export const getProductDetailsForDealer = async (req, res) => {
  try {
    const models = getModels(req.dbConnection);
    const { Product, Dealer } = models;

    const product = await Product.findById(req.params.id)
      .populate('category',    'name')
      .populate('subcategory', 'name')
      .populate('brand',       'name')
      .lean();

    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const dealer = await Dealer.findOne({ code: req.user.username })
      .populate('allowedBrands',       '_id')
      .populate('allowedCategories',    '_id')
      .populate('allowedSubcategories', '_id');

    if (!dealer) {
      return res.status(404).json({ success: false, message: 'Dealer not found' });
    }

    // Verify dealer has access to this product
    const permFilter = await buildPermissionFilter(dealer, models);
    const hasAccess = await Product.countDocuments({ _id: product._id, ...permFilter });
    if (!hasAccess) {
      return res.status(403).json({ success: false, message: 'Access denied to this product' });
    }

    const [pricing, availableStock] = await Promise.all([
      getPricingForProduct(product, models, dealer.dealerType),
      calcAvailableStock(product._id, models),
    ]);

    res.json({
      success: true,
      product: {
        ...product,
        ...pricing,
        availableStock,
        isOutOfStock: availableStock <= 0,
      },
    });
  } catch (error) {
    console.error('Error getting product details:', error);
    res.status(500).json({ success: false, message: 'Error fetching product details', error: error.message });
  }
};

// ── GET /api/app/products/category/:categoryId ────────────────────────────────
export const getProductsByCategoryForDealer = async (req, res) => {
  try {
    const models = getModels(req.dbConnection);
    const { Product, Dealer } = models;
    const { categoryId } = req.params;
    const { page = 1, limit = 20 } = req.query;

    const dealer = await Dealer.findOne({ code: req.user.username })
      .populate('allowedBrands', '_id')
      .populate('allowedCategories', '_id')
      .populate('allowedSubcategories', '_id');

    if (!dealer) return res.status(404).json({ success: false, message: 'Dealer not found' });

    const permFilter = await buildPermissionFilter(dealer, models);
    const filter = { $and: [permFilter, { category: categoryId }] };

    const pageNum  = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
    const skip     = (pageNum - 1) * limitNum;

    const [products, total] = await Promise.all([
      Product.find(filter).populate('category', 'name').populate('brand', 'name')
        .sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
      Product.countDocuments(filter),
    ]);

    res.json({
      success: true,
      products,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(total / limitNum),
        totalProducts: total,
        hasNext: skip + products.length < total,
        hasPrev: pageNum > 1,
      },
    });
  } catch (error) {
    console.error('Error getting products by category:', error);
    res.status(500).json({ success: false, message: 'Error fetching products', error: error.message });
  }
};

// ── GET /api/app/products/brand/:brandId ──────────────────────────────────────
export const getProductsByBrandForDealer = async (req, res) => {
  try {
    const models = getModels(req.dbConnection);
    const { Product, Dealer } = models;
    const { brandId } = req.params;
    const { page = 1, limit = 20 } = req.query;

    const dealer = await Dealer.findOne({ code: req.user.username })
      .populate('allowedBrands', '_id')
      .populate('allowedCategories', '_id')
      .populate('allowedSubcategories', '_id');

    if (!dealer) return res.status(404).json({ success: false, message: 'Dealer not found' });

    const permFilter = await buildPermissionFilter(dealer, models);
    const filter = { $and: [permFilter, { brand: brandId }] };

    const pageNum  = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
    const skip     = (pageNum - 1) * limitNum;

    const [products, total] = await Promise.all([
      Product.find(filter).populate('category', 'name').populate('brand', 'name')
        .sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
      Product.countDocuments(filter),
    ]);

    res.json({
      success: true,
      products,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(total / limitNum),
        totalProducts: total,
        hasNext: skip + products.length < total,
        hasPrev: pageNum > 1,
      },
    });
  } catch (error) {
    console.error('Error getting products by brand:', error);
    res.status(500).json({ success: false, message: 'Error fetching products', error: error.message });
  }
};

// ── GET /api/app/products/filters ─────────────────────────────────────────────
export const getProductFiltersForDealer = async (req, res) => {
  try {
    const models = getModels(req.dbConnection);
    const { Product, Dealer } = models;
    const { brandId, categoryId } = req.query;

    const dealer = await Dealer.findOne({ code: req.user.username })
      .populate('allowedBrands', '_id')
      .populate('allowedCategories', '_id')
      .populate('allowedSubcategories', '_id');

    if (!dealer) return res.status(404).json({ success: false, message: 'Dealer not found' });

    const permFilter = await buildPermissionFilter(dealer, models);
    const extra = [];
    if (brandId) extra.push({ brand: brandId });
    if (categoryId) extra.push({ category: categoryId });
    const filter = extra.length > 0 ? { $and: [permFilter, ...extra] } : permFilter;

    const rows = await Product.find(filter)
      .select('brand category subcategory')
      .populate('brand', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .lean();

    const brandsMap = new Map();
    const catsMap = new Map();
    const subsMap = new Map();

    for (const r of rows) {
      if (r.brand?._id) brandsMap.set(String(r.brand._id), { _id: r.brand._id, name: r.brand.name });
      if (r.category?._id) catsMap.set(String(r.category._id), { _id: r.category._id, name: r.category.name });
      if (r.subcategory?._id) subsMap.set(String(r.subcategory._id), { _id: r.subcategory._id, name: r.subcategory.name });
    }

    const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''));
    return res.json({
      success: true,
      brands: [...brandsMap.values()].sort(byName),
      categories: [...catsMap.values()].sort(byName),
      subcategories: [...subsMap.values()].sort(byName),
    });
  } catch (error) {
    console.error('Error getting product filters:', error);
    return res.status(500).json({ success: false, message: 'Server error while fetching filters' });
  }
};
