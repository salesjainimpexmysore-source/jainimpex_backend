import { discountMappingSchema } from '../models/DiscountMapping.js';
import { productSchema } from '../models/Product.js';
import { categorySchema } from '../models/Category.js';
import { subcategorySchema } from '../models/Subcategory.js';
import { brandSchema } from '../models/Brand.js';
import { extendedSubcategorySchema } from '../models/ExtendedSubcategory.js';
import { scheduleDealerPricingDiscountRefresh } from '../utils/dealerPricingSync.js';
import { archiveBeforeDelete } from '../utils/safeDeleteService.js';

// Helper function to get models for the current company database
const getModels = (dbConnection) => {
  return {
    DiscountMapping: dbConnection.models.DiscountMapping || 
                     dbConnection.model('DiscountMapping', discountMappingSchema),
    Product: dbConnection.models.Product || 
             dbConnection.model('Product', productSchema),
    Category: dbConnection.models.Category || 
              dbConnection.model('Category', categorySchema),
    Subcategory: dbConnection.models.Subcategory || 
                 dbConnection.model('Subcategory', subcategorySchema),
    Brand: dbConnection.models.Brand || 
           dbConnection.model('Brand', brandSchema),
    ExtendedSubcategory: dbConnection.models.ExtendedSubcategory || 
                         dbConnection.model('ExtendedSubcategory', extendedSubcategorySchema)
  };
};

// @desc    Get all discount mappings
// @route   GET /api/discount-mappings
// @access  Private
export const getDiscountMappings = async (req, res) => {
  try {
    const { DiscountMapping } = getModels(req.dbConnection);
    const {
      page = 1,
      limit = 10,
      search,
      status,
      mappingType,
      targetType,
      discountType
    } = req.query;

    // Build query object
    const query = {};

    // Search functionality
    if (search) {
      query.$or = [
        { discountName: { $regex: search, $options: 'i' } },
        { remarks: { $regex: search, $options: 'i' } }
      ];
    }

    // Filter by status
    if (status && status !== 'all') {
      query.status = status;
    }

    // Filter by mapping type
    if (mappingType && mappingType !== 'all') {
      query.mappingType = mappingType;
    }

    // Filter by target type
    if (targetType && targetType !== 'all') {
      query.targetType = targetType;
    }

    // Filter by discount type
    if (discountType && discountType !== 'all') {
      query.discountType = discountType;
    }

    // Execute query with pagination
    const discountMappings = await DiscountMapping.find(query)
      .populate('product', 'itemName productCode')
      .populate('brand', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('extendedSubcategory1', 'name')
      .populate('extendedSubcategory2', 'name')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email')
      .sort({ createdAt: -1 })
      .limit(limit * 1)
      .skip((page - 1) * limit)
      .lean();

    // Get total count for pagination
    const total = await DiscountMapping.countDocuments(query);

    res.json({
      success: true,
      discountMappings,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: parseInt(limit)
      }
    });
  } catch (error) {
    console.error('Get discount mappings error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while fetching discount mappings'
    });
  }
};

// @desc    Get single discount mapping
// @route   GET /api/discount-mappings/:id
// @access  Private
export const getDiscountMapping = async (req, res) => {
  try {
    const { DiscountMapping } = getModels(req.dbConnection);
    
    const discountMapping = await DiscountMapping.findById(req.params.id)
      .populate('product', 'itemName productCode HSNCode')
      .populate('brand', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('extendedSubcategory1', 'name')
      .populate('extendedSubcategory2', 'name')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email');

    if (!discountMapping) {
      return res.status(404).json({
        success: false,
        message: 'Discount mapping not found'
      });
    }

    res.json({
      success: true,
      discountMapping
    });
  } catch (error) {
    console.error('Get discount mapping error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while fetching discount mapping'
    });
  }
};

// @desc    Create new discount mapping
// @route   POST /api/discount-mappings
// @access  Private
export const createDiscountMapping = async (req, res) => {
  try {
    const { DiscountMapping, Product, Brand, Category, Subcategory, ExtendedSubcategory } = getModels(req.dbConnection);
    
    const {
      discountName,
      discountType,
      mappingType,
      targetType,
      product,
      brand,
      category,
      subcategory,
      extendedSubcategory1,
      extendedSubcategory2,
      directDiscountPercentage,
      masterDiscountCap,
      combinedLevelDiscountCap,
      levels,
      validFrom,
      validTo,
      includeExtendedSubcategories,
      applicableDealerTypes,
      minOrderAmount,
      minOrderQuantity,
      maxUsageCount,
      priority,
      remarks,
      internalNotes
    } = req.body;

    // Validate required fields
    if (!discountName || !discountType || !mappingType || !targetType) {
      return res.status(400).json({
        success: false,
        message: 'Discount name, type, mapping type, and target type are required'
      });
    }

    const hasMasterDiscountCap = masterDiscountCap !== null
      && masterDiscountCap !== undefined
      && masterDiscountCap !== '';
    if (mappingType === 'sales' && !hasMasterDiscountCap) {
      return res.status(400).json({
        success: false,
        message: 'Master discount cap is required for sales discount mappings'
      });
    }

    const hasLevelDiscounts = discountType === 'level_based' || discountType === 'both';
    const hasCombinedLevelDiscountCap = combinedLevelDiscountCap !== null
      && combinedLevelDiscountCap !== undefined
      && combinedLevelDiscountCap !== '';
    if (mappingType === 'sales' && hasLevelDiscounts && !hasCombinedLevelDiscountCap) {
      return res.status(400).json({
        success: false,
        message: 'Combined selected-level discount cap is required for level-based sales mappings'
      });
    }

    let parsedMasterCap = null;
    if (hasMasterDiscountCap) {
      parsedMasterCap = Number(masterDiscountCap);
      if (!Number.isFinite(parsedMasterCap) || parsedMasterCap < 0 || parsedMasterCap > 100) {
        return res.status(400).json({
          success: false,
          message: 'Master discount cap must be a finite number between 0 and 100'
        });
      }
      const directRate = discountType === 'direct' || discountType === 'both'
        ? Number(directDiscountPercentage || 0)
        : 0;
      if (directRate > parsedMasterCap) {
        return res.status(400).json({
          success: false,
          message: `Master discount cap (${parsedMasterCap}%) cannot be lower than the direct discount (${directRate}%)`
        });
      }
    }

    let parsedCombinedLevelCap = null;
    if (hasCombinedLevelDiscountCap) {
      parsedCombinedLevelCap = Number(combinedLevelDiscountCap);
      if (!Number.isFinite(parsedCombinedLevelCap)
          || parsedCombinedLevelCap < 0
          || parsedCombinedLevelCap > 100) {
        return res.status(400).json({
          success: false,
          message: 'Combined selected-level discount cap must be a finite number between 0 and 100'
        });
      }
    }

    // Validate target reference based on target type
    const targetValidation = {
      product: product,
      brand: brand,
      category: category,
      subcategory: subcategory,
      extendedSubcategory1: extendedSubcategory1,
      extendedSubcategory2: extendedSubcategory2
    };

    if (!targetValidation[targetType]) {
      return res.status(400).json({
        success: false,
        message: `${targetType} ID is required for ${targetType}-based discount`
      });
    }

    // Validate discount configuration
    if (discountType === 'direct' && (directDiscountPercentage === undefined || directDiscountPercentage === null || directDiscountPercentage < 0)) {
      return res.status(400).json({
        success: false,
        message: 'Direct discount percentage is required and must be 0 or greater'
      });
    }

    if (discountType === 'level_based' && (!levels || !Array.isArray(levels) || levels.length === 0)) {
      return res.status(400).json({
        success: false,
        message: 'At least one level is required for level-based discounts'
      });
    }

    if (discountType === 'both') {
      if (directDiscountPercentage === undefined || directDiscountPercentage === null || directDiscountPercentage < 0) {
        return res.status(400).json({
          success: false,
          message: 'Direct discount percentage is required for "both" type and must be 0 or greater'
        });
      }
      if (!levels || !Array.isArray(levels) || levels.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'At least one level is required for "both" type discounts'
        });
      }
    }

    // Validate target exists and auto-populate hierarchy
    let targetDoc;
    let hierarchyData = {}; // Will store complete hierarchy for auto-population
    
    switch (targetType) {
      case 'product':
        targetDoc = await Product.findById(product)
          .populate('brand category subcategory');
        if (targetDoc) {
          // Auto-populate hierarchy from product
          hierarchyData.brand = targetDoc.brand?._id;
          hierarchyData.category = targetDoc.category?._id;
          hierarchyData.subcategory = targetDoc.subcategory?._id;
        }
        break;
      case 'brand':
        targetDoc = await Brand.findById(brand);
        if (targetDoc) {
          hierarchyData.brand = targetDoc._id;
        }
        break;
      case 'category':
        targetDoc = await Category.findById(category)
          .populate('brand');
        if (targetDoc) {
          // Auto-populate hierarchy from category
          hierarchyData.brand = targetDoc.brand?._id;
          hierarchyData.category = targetDoc._id;
        }
        break;
      case 'subcategory':
        targetDoc = await Subcategory.findById(subcategory)
          .populate('brand category');
        if (targetDoc) {
          // Auto-populate hierarchy from subcategory
          hierarchyData.brand = targetDoc.brand?._id;
          hierarchyData.category = targetDoc.category?._id;
          hierarchyData.subcategory = targetDoc._id;
        }
        break;
      case 'extendedSubcategory1':
        targetDoc = await ExtendedSubcategory.findById(extendedSubcategory1)
          .populate('brand category subcategory');
        if (targetDoc) {
          // Auto-populate hierarchy from extended subcategory 1
          hierarchyData.brand = targetDoc.brand?._id;
          hierarchyData.category = targetDoc.category?._id;
          hierarchyData.subcategory = targetDoc.subcategory?._id;
          hierarchyData.extendedSubcategory1 = targetDoc._id;
        }
        break;
      case 'extendedSubcategory2':
        targetDoc = await ExtendedSubcategory.findById(extendedSubcategory2)
          .populate('brand category subcategory parentExtendedSubcategory');
        if (targetDoc) {
          // Auto-populate hierarchy from extended subcategory 2
          hierarchyData.brand = targetDoc.brand?._id;
          hierarchyData.category = targetDoc.category?._id;
          hierarchyData.subcategory = targetDoc.subcategory?._id;
          hierarchyData.extendedSubcategory1 = targetDoc.parentExtendedSubcategory?._id;
          hierarchyData.extendedSubcategory2 = targetDoc._id;
        }
        break;
    }

    if (!targetDoc) {
      return res.status(404).json({
        success: false,
        message: `${targetType} not found`
      });
    }

    // Check for duplicate active discounts on same target
    const existingDiscount = await DiscountMapping.findOne({
      targetType,
      [targetType]: targetValidation[targetType],
      mappingType,
      status: { $in: ['Approved', 'Pending Approval'] },
      isActive: true,
      validFrom: { $lte: new Date(validTo) },
      validTo: { $gte: new Date(validFrom) }
    });

    if (existingDiscount) {
      return res.status(400).json({
        success: false,
        message: `An active discount mapping already exists for this ${targetType} in the specified date range`
      });
    }

    // Create discount mapping with auto-populated hierarchy
    const discountMappingData = {
      discountName,
      discountType,
      mappingType,
      targetType,
      masterDiscountCap: parsedMasterCap,
      combinedLevelDiscountCap: parsedCombinedLevelCap,
      validFrom: new Date(validFrom),
      validTo: new Date(validTo),
      includeExtendedSubcategories: includeExtendedSubcategories !== false,
      applicableDealerTypes: applicableDealerTypes || [],
      minOrderAmount: minOrderAmount || 0,
      minOrderQuantity: minOrderQuantity || 0,
      maxUsageCount,
      priority: priority || 0,
      remarks,
      internalNotes,
      createdBy: req.user._id,
      // Auto-populate complete hierarchy
      ...hierarchyData
    };

    // Set target reference (this will override the auto-populated value for the target field)
    discountMappingData[targetType] = targetValidation[targetType];

    // Set discount values based on type
    if (discountType === 'direct') {
      discountMappingData.directDiscountPercentage = directDiscountPercentage;
    } else if (discountType === 'level_based') {
      discountMappingData.levels = levels;
    } else if (discountType === 'both') {
      discountMappingData.directDiscountPercentage = directDiscountPercentage;
      discountMappingData.levels = levels;
    }

    console.log('Creating discount mapping with data:', {
      discountType,
      directDiscountPercentage: discountMappingData.directDiscountPercentage,
      levelsCount: discountMappingData.levels?.length,
      targetType,
      targetId: discountMappingData[targetType]
    });

    const discountMapping = new DiscountMapping(discountMappingData);
    await discountMapping.save();

    // Populate the created discount mapping
    const populatedDiscountMapping = await DiscountMapping.findById(discountMapping._id)
      .populate('product', 'itemName productCode')
      .populate('brand', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('extendedSubcategory1', 'name')
      .populate('extendedSubcategory2', 'name')
      .populate('createdBy', 'name email');

    scheduleDealerPricingDiscountRefresh(req.dbConnection);

    if (discountMapping.status === 'Pending Approval') {
      try {
        const { notifyDiscountPendingApproval } = await import('../services/adminNotificationService.js');
        const company = req.company || req.headers['x-company'];
        notifyDiscountPendingApproval(discountMapping.discountName, discountMapping.targetType, company);
      } catch { /* non-blocking */ }
    }

    res.status(201).json({
      success: true,
      message: 'Discount mapping created successfully',
      discountMapping: populatedDiscountMapping
    });
  } catch (error) {
    console.error('Create discount mapping error:', error);
    
    // Handle validation errors
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({
        success: false,
        message: 'Validation error',
        errors: messages
      });
    }

    res.status(500).json({
      success: false,
      message: 'Server error while creating discount mapping'
    });
  }
};

// @desc    Update discount mapping
// @route   PUT /api/discount-mappings/:id
// @access  Private
export const updateDiscountMapping = async (req, res) => {
  try {
    const { DiscountMapping, Product, Brand, Category, Subcategory, ExtendedSubcategory } = getModels(req.dbConnection);
    const { id } = req.params;
    const updateData = { ...req.body };

    // Parse a submitted master cap. Final sales-mapping requirements are checked
    // after merging the update with the persisted mapping.
    if (Object.prototype.hasOwnProperty.call(updateData, 'masterDiscountCap')) {
      if (updateData.masterDiscountCap === '' || updateData.masterDiscountCap === undefined) {
        updateData.masterDiscountCap = null;
      } else if (updateData.masterDiscountCap !== null) {
        const parsedMasterCap = Number(updateData.masterDiscountCap);
        if (!Number.isFinite(parsedMasterCap) || parsedMasterCap < 0 || parsedMasterCap > 100) {
          return res.status(400).json({
            success: false,
            message: 'Master discount cap must be a finite number between 0 and 100'
          });
        }
        updateData.masterDiscountCap = parsedMasterCap;
      }
    }

    if (Object.prototype.hasOwnProperty.call(updateData, 'combinedLevelDiscountCap')) {
      if (updateData.combinedLevelDiscountCap === ''
          || updateData.combinedLevelDiscountCap === undefined) {
        updateData.combinedLevelDiscountCap = null;
      } else if (updateData.combinedLevelDiscountCap !== null) {
        const parsedCombinedLevelCap = Number(updateData.combinedLevelDiscountCap);
        if (!Number.isFinite(parsedCombinedLevelCap)
            || parsedCombinedLevelCap < 0
            || parsedCombinedLevelCap > 100) {
          return res.status(400).json({
            success: false,
            message: 'Combined selected-level discount cap must be a finite number between 0 and 100'
          });
        }
        updateData.combinedLevelDiscountCap = parsedCombinedLevelCap;
      }
    }

    // Remove fields that shouldn't be updated directly
    delete updateData.createdBy;
    delete updateData.createdAt;
    delete updateData.currentUsageCount;
    delete updateData.approvedBy;
    delete updateData.approvedAt;
    // Historical compatibility only; active mapping updates no longer write this field.
    delete updateData.maxDiscountPercentage;

    // Find existing discount mapping
    const existingMapping = await DiscountMapping.findById(id);
    if (!existingMapping) {
      return res.status(404).json({
        success: false,
        message: 'Discount mapping not found'
      });
    }

    // Check if user is super admin (handle both formats: 'super_admin' and 'Super Admin')
    const userRole = req.user?.role?.toLowerCase().replace(/\s+/g, '_');
    const isSuperAdmin = userRole === 'super_admin';

    console.log('Update discount - User role:', req.user?.role, 'Normalized:', userRole, 'Is Super Admin:', isSuperAdmin);
    console.log('Existing discount status:', existingMapping.status);

    // Super Admin Permission Logic
    if (existingMapping.status === 'Approved' && !isSuperAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Only Super Admin can edit approved discount mappings. Regular users can only edit draft or pending approval discounts.'
      });
    }

    // If editing an Approved discount and user is NOT super admin, reset to Pending Approval
    if (existingMapping.status === 'Approved' && !isSuperAdmin) {
      updateData.status = 'Pending Approval';
      updateData.approvedBy = null;
      updateData.approvedAt = null;
      console.log(`Discount ${id} was Approved, resetting to Pending Approval due to edit by non-super-admin`);
    }

    // If Super Admin is editing an approved discount, keep it approved unless they explicitly change status
    if (existingMapping.status === 'Approved' && isSuperAdmin && !updateData.status) {
      console.log(`Super Admin editing approved discount ${id} - keeping approved status`);
      // Don't change status, keep existing approval info
    }

    // Validate dates if provided
    if (updateData.validFrom && updateData.validTo) {
      if (new Date(updateData.validTo) <= new Date(updateData.validFrom)) {
        return res.status(400).json({
          success: false,
          message: 'Valid To date must be after Valid From date'
        });
      }
    }

    existingMapping.set(updateData);
    if (existingMapping.mappingType === 'sales') {
      const finalMasterCap = Number(existingMapping.masterDiscountCap);
      if (existingMapping.masterDiscountCap === null
          || existingMapping.masterDiscountCap === undefined
          || !Number.isFinite(finalMasterCap)
          || finalMasterCap < 0
          || finalMasterCap > 100) {
        return res.status(400).json({
          success: false,
          message: 'Master discount cap is required for sales discount mappings and must be a finite number between 0 and 100'
        });
      }
      const directRate = existingMapping.discountType === 'direct' || existingMapping.discountType === 'both'
        ? Number(existingMapping.directDiscountPercentage || 0)
        : 0;
      if (directRate > finalMasterCap) {
        return res.status(400).json({
          success: false,
          message: `Master discount cap (${finalMasterCap}%) cannot be lower than the direct discount (${directRate}%)`
        });
      }

      const hasLevelDiscounts = existingMapping.discountType === 'level_based'
        || existingMapping.discountType === 'both';
      if (hasLevelDiscounts) {
        const resolvedCombinedLevelCap = existingMapping.combinedLevelDiscountCap
          ?? existingMapping.maxDiscountPercentage;
        const finalCombinedLevelCap = Number(resolvedCombinedLevelCap);
        if (resolvedCombinedLevelCap === null
            || resolvedCombinedLevelCap === undefined
            || !Number.isFinite(finalCombinedLevelCap)
            || finalCombinedLevelCap < 0
            || finalCombinedLevelCap > 100) {
          return res.status(400).json({
            success: false,
            message: 'Combined selected-level discount cap is required for level-based sales mappings and must be a finite number between 0 and 100'
          });
        }
        // Persist the canonical field when an old mapping is edited.
        existingMapping.combinedLevelDiscountCap = finalCombinedLevelCap;
      }
    }
    await existingMapping.save();
    await existingMapping.populate([
      { path: 'product', select: 'itemName productCode' },
      { path: 'brand', select: 'name' },
      { path: 'category', select: 'name' },
      { path: 'subcategory', select: 'name' },
      { path: 'extendedSubcategory1', select: 'name' },
      { path: 'extendedSubcategory2', select: 'name' },
      { path: 'createdBy', select: 'name email' },
      { path: 'approvedBy', select: 'name email' }
    ]);
    const discountMapping = existingMapping;

    let message = 'Discount mapping updated successfully';
    let requiresReapproval = false;

    if (existingMapping.status === 'Approved' && !isSuperAdmin) {
      message = 'Discount mapping updated successfully. Status reset to Pending Approval - requires Super Admin approval.';
      requiresReapproval = true;
    } else if (existingMapping.status === 'Approved' && isSuperAdmin) {
      message = 'Discount mapping updated successfully by Super Admin. Approval status maintained.';
    }

    scheduleDealerPricingDiscountRefresh(req.dbConnection);

    res.json({
      success: true,
      message,
      discountMapping,
      requiresReapproval,
      editedBy: isSuperAdmin ? 'Super Admin' : 'Regular User'
    });
  } catch (error) {
    console.error('Update discount mapping error:', error);
    
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({
        success: false,
        message: 'Validation error',
        errors: messages
      });
    }

    res.status(500).json({
      success: false,
      message: 'Server error while updating discount mapping'
    });
  }
};

// @desc    Update discount mapping status (approve/reject)
// @route   PATCH /api/discount-mappings/:id/status
// @access  Private
export const updateDiscountMappingStatus = async (req, res) => {
  try {
    const { DiscountMapping } = getModels(req.dbConnection);
    const { id } = req.params;
    const { status, rejectionReason } = req.body;

    if (!status) {
      return res.status(400).json({
        success: false,
        message: 'Status is required'
      });
    }

    const validStatuses = ['Approved', 'Rejected', 'Inactive'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status. Must be Approved, Rejected, or Inactive'
      });
    }

    // Check if user is super admin for approval/rejection
    if ((status === 'Approved' || status === 'Rejected') && req.user.role !== 'super_admin') {
      return res.status(403).json({
        success: false,
        message: 'Only Super Admin can approve or reject discount mappings'
      });
    }

    // Every sales-mapping update, including status changes, must result in an
    // explicitly configured valid master cap.
    const existingMapping = await DiscountMapping.findById(id).lean();
    if (!existingMapping) {
      return res.status(404).json({
        success: false,
        message: 'Discount mapping not found'
      });
    }
    if (existingMapping.mappingType === 'sales') {
      const masterCap = Number(existingMapping.masterDiscountCap);
      const directRate = existingMapping.discountType === 'direct' || existingMapping.discountType === 'both'
        ? Number(existingMapping.directDiscountPercentage || 0)
        : 0;
      if (existingMapping.masterDiscountCap === null
          || existingMapping.masterDiscountCap === undefined
          || !Number.isFinite(masterCap)
          || masterCap < 0
          || masterCap > 100) {
        return res.status(400).json({
          success: false,
          message: 'Master discount cap must be configured before updating a sales discount mapping'
        });
      }
      if (directRate > masterCap) {
        return res.status(400).json({
          success: false,
          message: `Master discount cap (${masterCap}%) cannot be lower than the direct discount (${directRate}%)`
        });
      }

      const hasLevelDiscounts = existingMapping.discountType === 'level_based'
        || existingMapping.discountType === 'both';
      if (hasLevelDiscounts) {
        const resolvedCombinedLevelCap = existingMapping.combinedLevelDiscountCap
          ?? existingMapping.maxDiscountPercentage;
        const combinedLevelCap = Number(resolvedCombinedLevelCap);
        if (resolvedCombinedLevelCap === null
            || resolvedCombinedLevelCap === undefined
            || !Number.isFinite(combinedLevelCap)
            || combinedLevelCap < 0
            || combinedLevelCap > 100) {
          return res.status(400).json({
            success: false,
            message: 'Combined selected-level discount cap must be configured before approving a level-based sales discount mapping'
          });
        }
      }
    }

    const updateData = { status };

    if (status === 'Approved') {
      updateData.approvedBy = req.user._id;
      updateData.approvedAt = new Date();
    } else if (status === 'Rejected') {
      if (!rejectionReason) {
        return res.status(400).json({
          success: false,
          message: 'Rejection reason is required when rejecting a discount mapping'
        });
      }
      updateData.rejectionReason = rejectionReason;
    }

    const discountMapping = await DiscountMapping.findByIdAndUpdate(
      id,
      updateData,
      { new: true, runValidators: true }
    )
      .populate('product', 'itemName productCode')
      .populate('brand', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('extendedSubcategory1', 'name')
      .populate('extendedSubcategory2', 'name')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email');

    if (!discountMapping) {
      return res.status(404).json({
        success: false,
        message: 'Discount mapping not found'
      });
    }

    scheduleDealerPricingDiscountRefresh(req.dbConnection);

    res.json({
      success: true,
      message: `Discount mapping ${status.toLowerCase()} successfully`,
      discountMapping
    });
  } catch (error) {
    console.error('Update discount mapping status error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while updating discount mapping status'
    });
  }
};

// @desc    Delete discount mapping
// @route   DELETE /api/discount-mappings/:id
// @access  Private
export const deleteDiscountMapping = async (req, res) => {
  try {
    const { DiscountMapping } = getModels(req.dbConnection);
    
    const discountMapping = await DiscountMapping.findById(req.params.id);

    if (!discountMapping) {
      return res.status(404).json({
        success: false,
        message: 'Discount mapping not found'
      });
    }

    // Check if user is super admin (handle both formats: 'super_admin' and 'Super Admin')
    const userRole = req.user?.role?.toLowerCase().replace(/\s+/g, '_');
    const isSuperAdmin = userRole === 'super_admin';

    console.log('Delete discount - User role:', req.user?.role, 'Normalized:', userRole, 'Is Super Admin:', isSuperAdmin);
    console.log('Discount status:', discountMapping.status);

    // Only allow deletion of Draft mappings (unless user is Super Admin)
    if (discountMapping.status !== 'Draft' && !isSuperAdmin) {
      return res.status(400).json({
        success: false,
        message: 'Only draft discount mappings can be deleted. Super Admin can delete any discount.'
      });
    }

    await archiveBeforeDelete({
      dbConnection: req.dbConnection,
      entityType: 'DiscountMapping',
      collectionName: DiscountMapping.collection.name,
      doc: discountMapping,
      label: discountMapping.discountName,
      code: discountMapping.targetType,
      user: req.user,
      reason: req.body?.reason || '',
    });

    await DiscountMapping.findByIdAndDelete(req.params.id);

    scheduleDealerPricingDiscountRefresh(req.dbConnection);

    res.json({
      success: true,
      message: 'Discount mapping deleted successfully'
    });
  } catch (error) {
    console.error('Delete discount mapping error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while deleting discount mapping'
    });
  }
};

// @desc    Get applicable discounts for a product
// @route   GET /api/discount-mappings/product/:productId/applicable
// @access  Private
export const getApplicableDiscounts = async (req, res) => {
  try {
    const { DiscountMapping, Product } = getModels(req.dbConnection);
    const { productId } = req.params;
    const { mappingType = 'sales', dealerType } = req.query;

    // Validate product exists
    const product = await Product.findById(productId);
    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    // Get applicable discounts using the model's static method with dbConnection
    const applicableDiscounts = await DiscountMapping.findApplicableDiscounts(
      productId,
      mappingType,
      dealerType,
      req.dbConnection // Pass the company-specific connection
    );

    res.json({
      success: true,
      product: {
        id: product._id,
        name: product.itemName,
        code: product.productCode
      },
      applicableDiscounts,
      discountCount: applicableDiscounts.length
    });
  } catch (error) {
    console.error('Get applicable discounts error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while fetching applicable discounts'
    });
  }
};

// @desc    Calculate discount for specific product and level
// @route   POST /api/discount-mappings/calculate
// @access  Private
export const calculateDiscount = async (req, res) => {
  try {
    const { DiscountMapping, Product } = getModels(req.dbConnection);
    
    const {
      productId,
      quantity,
      unitPrice,
      mappingType = 'sales',
      dealerType,
      selectedLevel // For level-based discounts
    } = req.body;

    if (!productId || !quantity || !unitPrice) {
      return res.status(400).json({
        success: false,
        message: 'Product ID, quantity, and unit price are required'
      });
    }

    // Get applicable discounts with dbConnection
    const applicableDiscounts = await DiscountMapping.findApplicableDiscounts(
      productId,
      mappingType,
      dealerType,
      req.dbConnection // Pass the company-specific connection
    );

    if (applicableDiscounts.length === 0) {
      return res.json({
        success: true,
        discountApplied: false,
        originalAmount: quantity * unitPrice,
        discountAmount: 0,
        discountPercentage: 0,
        finalAmount: quantity * unitPrice,
        message: 'No applicable discounts found'
      });
    }

    // Use the first (highest priority) discount
    const discount = applicableDiscounts[0];
    let discountPercentage = 0;

    if (discount.discountType === 'direct') {
      discountPercentage = discount.directDiscountPercentage || 0;
    } else if (discount.discountType === 'level_based') {
      if (!selectedLevel) {
        return res.json({
          success: true,
          discountApplied: false,
          availableLevels: discount.levels,
          requiresLevelSelection: true,
          message: 'Please select a discount level'
        });
      }
      
      const level = discount.levels.find(l => l.levelName === selectedLevel);
      if (!level) {
        return res.status(400).json({
          success: false,
          message: 'Invalid discount level selected'
        });
      }
      
      discountPercentage = level.discountPercentage;
    } else if (discount.discountType === 'both') {
      const directPct = Number(discount.directDiscountPercentage || 0);
      let levelPct = 0;
      if (selectedLevel) {
        const level = discount.levels.find(l => l.levelName === selectedLevel);
        if (!level) {
          return res.status(400).json({
            success: false,
            message: 'Invalid discount level selected'
          });
        }
        levelPct = Number(level.discountPercentage || 0);
      }
      // Sequential compounding: direct first, then selected level
      discountPercentage = parseFloat((100 - (100 - directPct) * (100 - levelPct) / 100).toFixed(4));
    }

    // Calculate amounts
    const originalAmount = quantity * unitPrice;
    const discountAmount = (originalAmount * discountPercentage) / 100;
    const finalAmount = originalAmount - discountAmount;

    res.json({
      success: true,
      discountApplied: true,
      discount: {
        id: discount._id,
        name: discount.discountName,
        type: discount.discountType,
        targetType: discount.targetType,
        selectedLevel: selectedLevel || null
      },
      originalAmount,
      discountPercentage,
      discountAmount,
      finalAmount,
      savings: discountAmount
    });
  } catch (error) {
    console.error('Calculate discount error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while calculating discount'
    });
  }
};

// @desc    Get discount statistics
// @route   GET /api/discount-mappings/stats
// @access  Private
export const getDiscountStats = async (req, res) => {
  try {
    const { DiscountMapping } = getModels(req.dbConnection);
    const { startDate, endDate } = req.query;

    // Build filter for date range
    const dateFilter = {};
    if (startDate || endDate) {
      dateFilter.createdAt = {};
      if (startDate) dateFilter.createdAt.$gte = new Date(startDate);
      if (endDate) dateFilter.createdAt.$lte = new Date(endDate);
    }

    const [
      totalMappings,
      activeMappings,
      pendingApproval,
      approvedMappings,
      rejectedMappings,
      expiredMappings,
      byTargetType,
      byDiscountType,
      byMappingType
    ] = await Promise.all([
      DiscountMapping.countDocuments(dateFilter),
      DiscountMapping.countDocuments({ ...dateFilter, status: 'Approved', isActive: true }),
      DiscountMapping.countDocuments({ ...dateFilter, status: 'Pending Approval' }),
      DiscountMapping.countDocuments({ ...dateFilter, status: 'Approved' }),
      DiscountMapping.countDocuments({ ...dateFilter, status: 'Rejected' }),
      DiscountMapping.countDocuments({ ...dateFilter, status: 'Expired' }),
      
      // Group by target type
      DiscountMapping.aggregate([
        { $match: dateFilter },
        { $group: { _id: '$targetType', count: { $sum: 1 } } }
      ]),
      
      // Group by discount type
      DiscountMapping.aggregate([
        { $match: dateFilter },
        { $group: { _id: '$discountType', count: { $sum: 1 } } }
      ]),
      
      // Group by mapping type
      DiscountMapping.aggregate([
        { $match: dateFilter },
        { $group: { _id: '$mappingType', count: { $sum: 1 } } }
      ])
    ]);

    res.json({
      success: true,
      stats: {
        totalMappings,
        activeMappings,
        pendingApproval,
        approvedMappings,
        rejectedMappings,
        expiredMappings,
        byTargetType: byTargetType.reduce((acc, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {}),
        byDiscountType: byDiscountType.reduce((acc, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {}),
        byMappingType: byMappingType.reduce((acc, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {})
      }
    });
  } catch (error) {
    console.error('Get discount stats error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while fetching discount statistics'
    });
  }
};

// @desc    Fix discounts with missing levels
// @route   POST /api/discount-mappings/fix-missing-levels
// @access  Private
export const fixMissingLevels = async (req, res) => {
  try {
    const { DiscountMapping } = getModels(req.dbConnection);
    
    console.log('🔧 Starting fix for discounts with missing levels...');
    
    const fixedCount = await DiscountMapping.fixDiscountsWithMissingLevels();
    
    res.json({
      success: true,
      message: `Successfully fixed ${fixedCount} discounts with missing levels`,
      fixedCount
    });
  } catch (error) {
    console.error('Fix missing levels error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while fixing discounts with missing levels'
    });
  }
};

// @desc    Expire discounts past their validTo date
// @route   POST /api/discount-mappings/expire-discounts
// @access  Private
export const expireDiscounts = async (req, res) => {
  try {
    const { DiscountMapping } = getModels(req.dbConnection);
    
    console.log('🕒 Starting automatic discount expiration...');
    
    const expiredCount = await DiscountMapping.expireDiscounts();
    
    res.json({
      success: true,
      message: `Successfully expired ${expiredCount} discounts`,
      expiredCount
    });
  } catch (error) {
    console.error('Expire discounts error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while expiring discounts'
    });
  }
};

// @desc    Expire a specific discount
// @route   POST /api/discount-mappings/:id/expire
// @access  Private
export const expireIndividualDiscount = async (req, res) => {
  try {
    const { DiscountMapping } = getModels(req.dbConnection);
    const { id } = req.params;
    
    const discount = await DiscountMapping.findById(id);
    if (!discount) {
      return res.status(404).json({
        success: false,
        message: 'Discount mapping not found'
      });
    }
    
    // Check if user is super admin
    const userRole = req.user?.role?.toLowerCase().replace(/\s+/g, '_');
    const isSuperAdmin = userRole === 'super_admin';
    
    if (!isSuperAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Only Super Admin can manually expire individual discounts'
      });
    }
    
    // Update the discount to expired status
    await DiscountMapping.findByIdAndUpdate(id, {
      status: 'Expired',
      isActive: false
    });
    
    console.log(`✅ Manually expired discount: "${discount.discountName}" by ${req.user.name}`);

    scheduleDealerPricingDiscountRefresh(req.dbConnection);

    res.json({
      success: true,
      message: `Successfully expired discount "${discount.discountName}"`
    });
  } catch (error) {
    console.error('Expire individual discount error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while expiring discount'
    });
  }
};

// @desc    Expire all approved discounts immediately
// @route   POST /api/discount-mappings/expire-all-approved
// @access  Private
export const expireAllApprovedDiscounts = async (req, res) => {
  try {
    const { DiscountMapping } = getModels(req.dbConnection);
    
    // Check if user is super admin
    const userRole = req.user?.role?.toLowerCase().replace(/\s+/g, '_');
    const isSuperAdmin = userRole === 'super_admin';
    
    if (!isSuperAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Only Super Admin can expire all approved discounts'
      });
    }
    
    console.log('🚨 Starting bulk expiration of ALL approved discounts...');
    
    // Find all approved discounts
    const approvedDiscounts = await DiscountMapping.find({
      status: 'Approved',
      isActive: true
    });
    
    console.log(`Found ${approvedDiscounts.length} approved discounts to expire`);
    
    if (approvedDiscounts.length > 0) {
      // Update all approved discounts to expired
      const result = await DiscountMapping.updateMany(
        {
          status: 'Approved',
          isActive: true
        },
        {
          $set: {
            status: 'Expired',
            isActive: false
          }
        }
      );
      
      console.log(`✅ Bulk expired ${result.modifiedCount} approved discounts by ${req.user.name}`);
      
      // Log each expired discount for audit trail
      for (const discount of approvedDiscounts) {
        console.log(`   - Expired: "${discount.discountName}"`);
      }
      
      scheduleDealerPricingDiscountRefresh(req.dbConnection);

      res.json({
        success: true,
        message: `Successfully expired ${result.modifiedCount} approved discounts`,
        expiredCount: result.modifiedCount
      });
    } else {
      res.json({
        success: true,
        message: 'No approved discounts found to expire',
        expiredCount: 0
      });
    }
  } catch (error) {
    console.error('Expire all approved discounts error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while expiring all approved discounts'
    });
  }
};