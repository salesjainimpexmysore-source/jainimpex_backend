import Notification from '../models/Notification.js';

import StockMovementService from '../../services/stockMovementService.js';

const de = (req) => req.deModels;

// Get confirmed orders that are not yet assigned (or all if showAssigned is true)
export const getConfirmedOrders = async (req, res) => {
  try {
    const { SalesOrder, DeliveryAssignment, DealerInvoice } = de(req);
    const { 
      page = 1, 
      limit = 10, 
      showAssigned = false,
      search = '',
      dealer = '',
      startDate = '',
      endDate = '',
      minAmount = '',
      maxAmount = ''
    } = req.query;
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;

    console.log('🔍 Fetching confirmed orders for delivery assignment...', { 
      page: pageNum, 
      limit: limitNum,
      showAssigned: showAssigned === 'true' || showAssigned === true,
      search,
      dealer,
      startDate,
      endDate,
      minAmount,
      maxAmount
    });
    
    // Build query for sales orders
    const orderQuery = { status: 'Confirmed' };
    
    // Date range filter
    if (startDate || endDate) {
      orderQuery.orderDate = {};
      if (startDate) {
        orderQuery.orderDate.$gte = new Date(startDate);
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999); // Include entire end date
        orderQuery.orderDate.$lte = end;
      }
    }
    
    // Amount range filter
    if (minAmount || maxAmount) {
      orderQuery.totalAmount = {};
      if (minAmount) {
        orderQuery.totalAmount.$gte = parseFloat(minAmount);
      }
      if (maxAmount) {
        orderQuery.totalAmount.$lte = parseFloat(maxAmount);
      }
    }
    
    // Get all confirmed sales orders
    // Include delivery address fields (deliveryLatitude, deliveryLongitude, etc.)
    let confirmedOrders = await SalesOrder.find(orderQuery)
      .select('orderNumber dealer dealerName dealerCode pinCode deliveryAddress deliveryCity deliveryArea deliveryPinCode deliveryLatitude deliveryLongitude region products orderDate deliveryDate totalAmount createdAt')
      .populate('dealer', 'name code phone address location')
      .populate('region', 'name')
      .populate('products.product', 'productCode itemName')
      .sort({ deliveryDate: 1, orderDate: 1, createdAt: -1 })
      .lean();

    console.log(`✅ Found ${confirmedOrders.length} confirmed orders`);

    // Search filter
    if (search) {
      const searchLower = search.toLowerCase();
      confirmedOrders = confirmedOrders.filter(order => 
        order.orderNumber?.toLowerCase().includes(searchLower) ||
        order.dealerName?.toLowerCase().includes(searchLower) ||
        order.dealer?.name?.toLowerCase().includes(searchLower) ||
        order.dealerAddress?.toLowerCase().includes(searchLower) ||
        order.dealer?.address?.toLowerCase().includes(searchLower)
      );
    }
    
    // Dealer filter
    if (dealer) {
      confirmedOrders = confirmedOrders.filter(order => 
        order.dealer?._id?.toString() === dealer ||
        order.dealer?.name?.toLowerCase().includes(dealer.toLowerCase())
      );
    }

    // Get all assigned order IDs with assignment details
    const assignments = await DeliveryAssignment.find({
      status: { $in: ['assigned', 'in_transit'] }
    })
      .populate('deliveryExecutive', 'name phone')
      .populate('salesOrder', 'orderNumber')
      .lean();

    const assignedOrderIds = assignments.map(a => a.salesOrder?._id || a.salesOrder);
    const assignmentMap = new Map();
    assignments.forEach(a => {
      if (a.salesOrder) {
        const orderId = a.salesOrder._id?.toString() || a.salesOrder.toString();
        assignmentMap.set(orderId, {
          executive: a.deliveryExecutive,
          status: a.status,
          scheduledDate: a.scheduledDate,
          assignedDate: a.assignedDate
        });
      }
    });

    console.log(`📦 Found ${assignedOrderIds.length} already assigned orders`);

    // Filter out already assigned orders only if showAssigned is false
    let filteredOrders = confirmedOrders;
    if (showAssigned !== 'true' && showAssigned !== true) {
      filteredOrders = confirmedOrders.filter(
        order => !assignedOrderIds.some(
          assignedId => {
            const assignedIdStr = assignedId?.toString();
            const orderIdStr = order._id?.toString();
            return assignedIdStr === orderIdStr;
          }
        )
      );
    }

    console.log(`✨ ${filteredOrders.length} ${showAssigned === 'true' || showAssigned === true ? 'total' : 'unassigned'} confirmed orders available`);

    const totalConfirmedMatching = confirmedOrders.length;
    const assignedMatchingCount = confirmedOrders.filter(o =>
      assignedOrderIds.some(assignedId => assignedId?.toString() === o._id?.toString())
    ).length;
    const unassignedMatchingCount = totalConfirmedMatching - assignedMatchingCount;

    // Lookup linked invoices for these orders
    const filteredIds = filteredOrders.map(o => o._id);
    const invoiceMap = new Map();
    if (DealerInvoice && filteredIds.length > 0) {
      const invoices = await DealerInvoice.find({
        salesOrder: { $in: filteredIds },
        isDeleted: { $ne: true },
      })
        .select('salesOrder invoiceNumber status paymentStatus')
        .lean();
      invoices.forEach(inv => {
        if (inv.salesOrder) {
          invoiceMap.set(inv.salesOrder.toString(), inv);
        }
      });
    }

    // Format orders for frontend
    const formattedOrders = filteredOrders.map(order => {
      const dealer = order.dealer || {};
      // Priority: 1. Corrected delivery address on SalesOrder, 2. Current dealer address (location.formattedAddress), 3. dealer.address
      const hasDeliveryAddress = order.deliveryAddress || order.deliveryCity || order.deliveryPinCode;
      const currentDealerAddress = dealer.location?.formattedAddress || dealer.address || '';
      const currentDealerCity = dealer.location?.addressComponents?.city || '';
      const currentDealerPinCode = dealer.location?.addressComponents?.postalCode || '';
      const orderIdStr = order._id?.toString();
      const assignment = assignmentMap.get(orderIdStr);
      const invoice = invoiceMap.get(orderIdStr);
      
      return {
        _id: order._id,
        orderNumber: order.orderNumber,
        dealerName: order.dealerName || dealer.name || 'Unknown Dealer',
        dealerCode: order.dealerCode || dealer.code || '',
        dealerPhone: dealer.phone || '',
        // Priority: corrected delivery address > current dealer address
        dealerAddress: hasDeliveryAddress 
          ? (order.deliveryAddress || currentDealerAddress)
          : currentDealerAddress,
        dealerCity: hasDeliveryAddress 
          ? (order.deliveryCity || currentDealerCity)
          : currentDealerCity,
        dealerArea: hasDeliveryAddress 
          ? (order.deliveryArea || '')
          : '',
        dealerPinCode: hasDeliveryAddress 
          ? (order.deliveryPinCode || order.pinCode || currentDealerPinCode)
          : (order.pinCode || currentDealerPinCode),
        // Include GPS coordinates - prefer delivery coords, then current dealer coords
        latitude: order.deliveryLatitude || dealer.location?.coordinates?.lat || null,
        longitude: order.deliveryLongitude || dealer.location?.coordinates?.lng || null,
        dealerId: dealer._id || order.dealer,
        region: order.region?.name || '',
        itemCount: order.products?.length || 0,
        totalAmount: order.totalAmount || 0,
        orderDate: order.orderDate || order.createdAt,
        deliveryDate: order.deliveryDate,
        createdAt: order.createdAt,
        // Assignment details if assigned
        isAssigned: !!assignment,
        invoiceNumber: invoice?.invoiceNumber || null,
        invoiceStatus: invoice?.status || null,
        assignedExecutive: assignment?.executive ? {
          name: assignment.executive.name,
          phone: assignment.executive.phone
        } : null,
        assignmentStatus: assignment?.status || null,
        scheduledDate: assignment?.scheduledDate || null,
        assignedDate: assignment?.assignedDate || null,
        products: order.products?.map(p => ({
          productName: p.productName || p.product?.itemName || 'Unknown Product',
          quantity: p.quantity || 0,
          totalPrice: p.totalPrice || 0
        })) || []
      };
    });

    // Apply pagination
    const totalItems = formattedOrders.length;
    const paginatedOrders = formattedOrders.slice(skip, skip + limitNum);
    const totalPages = Math.ceil(totalItems / limitNum);

    console.log(`📋 Returning ${paginatedOrders.length} orders (page ${pageNum} of ${totalPages})`);

    res.json({
      success: true,
      data: paginatedOrders,
      summary: {
        totalConfirmed: totalConfirmedMatching,
        assignedCount: assignedMatchingCount,
        unassignedCount: unassignedMatchingCount,
      },
      pagination: {
        currentPage: pageNum,
        totalPages: totalPages,
        totalItems: totalItems,
        itemsPerPage: limitNum,
        hasNextPage: pageNum < totalPages,
        hasPrevPage: pageNum > 1
      }
    });
  } catch (error) {
    console.error('❌ Get confirmed orders error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch confirmed orders',
      error: error.message,
    });
  }
};

// Get all delivery executives
export const getDeliveryExecutives = async (req, res) => {
  try {
    const { DeliveryAssignment, User } = de(req);
    const executives = await User.find({
      role: 'delivery_executive',
      status: 'Active'
    })
      .select('name phone email status')
      .lean();

    // Get assignment counts for each executive
    const executivesWithStats = await Promise.all(
      executives.map(async (exec) => {
        const assignedOrders = await DeliveryAssignment.countDocuments({
          deliveryExecutive: exec._id,
          status: { $in: ['assigned', 'in_transit'] }
        });

        const completedToday = await DeliveryAssignment.countDocuments({
          deliveryExecutive: exec._id,
          status: 'delivered',
          deliveryTime: {
            $gte: new Date(new Date().setHours(0, 0, 0, 0))
          }
        });

        return {
          ...exec,
          assignedOrders,
          completedToday
        };
      })
    );

    res.json({
      success: true,
      data: executivesWithStats
    });
  } catch (error) {
    console.error('Get delivery executives error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch delivery executives',
      error: error.message,
    });
  }
};

// Assign orders to delivery executive
export const assignOrders = async (req, res) => {
  try {
    const { DeliveryAssignment, SalesOrder, User } = de(req);
    const { executiveId, orderIds, scheduledDate, correctedAddresses, dealerNotes, adminNotes } = req.body;

    if (!executiveId || !orderIds || !Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Executive ID and order IDs are required',
      });
    }

    // Validate executive exists
    const executive = await User.findById(executiveId);
    if (!executive || executive.role !== 'delivery_executive') {
      return res.status(404).json({
        success: false,
        message: 'Delivery executive not found',
      });
    }

    // Validate orders exist and are confirmed
    const orders = await SalesOrder.find({
      _id: { $in: orderIds },
      status: 'Confirmed'
    })
      .populate('dealer', 'name address')
      .lean();

    if (orders.length !== orderIds.length) {
      return res.status(400).json({
        success: false,
        message: 'Some orders are invalid or not confirmed',
      });
    }

    // Check if orders are already assigned
    const existingAssignments = await DeliveryAssignment.find({
      salesOrder: { $in: orderIds },
      status: { $in: ['assigned', 'in_transit'] }
    });

    if (existingAssignments.length > 0) {
      const assignedOrderNumbers = await SalesOrder.find({
        _id: { $in: existingAssignments.map(a => a.salesOrder) }
      }).select('orderNumber').lean();
      
      console.log('⚠️ Some orders are already assigned:', assignedOrderNumbers.map(o => o.orderNumber));
      
      return res.status(400).json({
        success: false,
        message: `Some orders are already assigned: ${assignedOrderNumbers.map(o => o.orderNumber).join(', ')}`,
        assignedOrders: assignedOrderNumbers.map(o => o.orderNumber)
      });
    }

    // Atomically claim all Confirmed orders -> Processing so two concurrent admins cannot assign the same order
    const claimedOrderIds = [];
    for (const order of orders) {
      const claimed = await SalesOrder.findOneAndUpdate(
        { _id: order._id, status: 'Confirmed' },
        { $set: { status: 'Processing' } },
        { new: true }
      );
      if (!claimed) {
        if (claimedOrderIds.length > 0) {
          await SalesOrder.updateMany(
            { _id: { $in: claimedOrderIds } },
            { $set: { status: 'Confirmed' } }
          );
        }
        return res.status(409).json({
          success: false,
          message: `Order ${order.orderNumber} was already assigned or modified by another user.`
        });
      }
      claimedOrderIds.push(order._id);
    }

    // Create assignments with corrected addresses if provided
    let assignments;
    try {
      assignments = await Promise.all(
        orders.map(async (order, index) => {
          // Get corrected address for this order if provided
          const correctedAddress = correctedAddresses?.[order._id.toString()] || {};
          const dealer = order.dealer || {};

          const assignment = new DeliveryAssignment({
            deliveryExecutive: executiveId,
            salesOrder: order._id,
            dealer: order.dealer,
            scheduledDate: scheduledDate ? new Date(scheduledDate) : new Date(),
            deliverySequence: index + 1,
            status: 'assigned',
            assignedBy: req.user.userId || req.user._id,
            notes: correctedAddress.address 
              ? `Corrected address: ${correctedAddress.address}${correctedAddress.city ? ', ' + correctedAddress.city : ''}${correctedAddress.pinCode ? ' - ' + correctedAddress.pinCode : ''}`
              : undefined
          });

          // Store delivery location with coordinates
          // Priority: 1. Corrected address from web form, 2. SalesOrder delivery address
          const hasCorrectAddress = correctedAddress.address || correctedAddress.latitude || correctedAddress.longitude;
          const hasSalesOrderCoords = order.deliveryLatitude || order.deliveryLongitude;
          
          if (hasCorrectAddress || hasSalesOrderCoords || order.deliveryAddress) {
            assignment.deliveryLocation = {
              address: correctedAddress.address || order.deliveryAddress || dealer.address || '',
              latitude: correctedAddress.latitude 
                ? parseFloat(correctedAddress.latitude) 
                : (order.deliveryLatitude ? parseFloat(order.deliveryLatitude) : null),
              longitude: correctedAddress.longitude 
                ? parseFloat(correctedAddress.longitude) 
                : (order.deliveryLongitude ? parseFloat(order.deliveryLongitude) : null)
            };
          }

          // Generate OTP for delivery verification
          assignment.generateDeliveryOTP();

          // Attach per-dealer or general assignment note from office/admin
          const dealerKeyId = order.dealer?._id?.toString() || order.dealer?.toString();
          const dealerKeyName = order.dealerName || order.dealer?.name;
          const noteForDealer =
            (dealerNotes && dealerKeyId && dealerNotes[dealerKeyId]) ||
            (dealerNotes && dealerKeyName && dealerNotes[dealerKeyName]) ||
            (dealerNotes && dealerNotes[order._id.toString()]) ||
            adminNotes ||
            '';
          if (String(noteForDealer).trim()) {
            assignment.adminNotes = String(noteForDealer).trim();
          }

          await assignment.save();
          return assignment;
        })
      );
    } catch (assignErr) {
      if (claimedOrderIds.length > 0) {
        await SalesOrder.updateMany(
          { _id: { $in: claimedOrderIds } },
          { $set: { status: 'Confirmed' } }
        );
      }
      throw assignErr;
    }

    // Create notification for delivery executive
    try {
      console.log(`📢 Creating notification for executive ${executiveId}...`);
      const notification = await Notification.create({
        user: executiveId,
        type: 'new_assignment',
        title: `${assignments.length} New ${assignments.length === 1 ? 'Delivery' : 'Deliveries'} Assigned`,
        message: `You have been assigned ${assignments.length} new ${assignments.length === 1 ? 'delivery' : 'deliveries'} for ${scheduledDate ? new Date(scheduledDate).toLocaleDateString() : 'today'}.`,
        data: {
          assignmentIds: assignments.map(a => a._id),
          count: assignments.length,
          scheduledDate: scheduledDate
        }
      });
      console.log(`✅ Notification created successfully:`, {
        id: notification._id,
        user: notification.user,
        title: notification.title,
        message: notification.message
      });
    } catch (notifError) {
      console.error('⚠️ Failed to create notification:', notifError);
      console.error('⚠️ Notification error details:', {
        name: notifError.name,
        message: notifError.message,
        stack: notifError.stack
      });
      // Don't fail the assignment if notification fails
    }

    // ─── Auto-create Route Plan for this executive + date ───────
    try {
      const { DeliveryRoute } = de(req);
      const routeDate = new Date(scheduledDate);
      routeDate.setHours(0, 0, 0, 0);

      // Check if a route plan already exists for this executive + date
      let existingRoute = await DeliveryRoute.findOne({
        deliveryExecutive: executiveId,
        date: routeDate,
      });

      if (existingRoute) {
        // Add new assignments to existing route plan
        const newAssignmentIds = assignments.map(a => a._id);
        const existingIds = existingRoute.deliveries.map(id => id.toString());
        const mergedIds = [...new Set([...existingIds, ...newAssignmentIds.map(id => id.toString())])];
        existingRoute.deliveries = mergedIds;
        await existingRoute.save();
        console.log(`📍 Updated existing route plan with ${newAssignmentIds.length} new stops`);
      } else {
        // Create new route plan
        await DeliveryRoute.create({
          deliveryExecutive: executiveId,
          date: routeDate,
          deliveries: assignments.map(a => a._id),
          status: 'draft',
        });
        console.log(`📍 Auto-created route plan for ${executiveId} on ${routeDate.toDateString()}`);
      }
    } catch (routeError) {
      console.error('⚠️ Auto route plan creation failed (non-blocking):', routeError.message);
    }

    res.status(201).json({
      success: true,
      message: `Successfully assigned ${assignments.length} orders`,
      data: assignments,
    });
  } catch (error) {
    console.error('Assign orders error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to assign orders',
      error: error.message,
    });
  }
};

// Get all assignments (Admin - Web CRM)
export const getAllAssignments = async (req, res) => {
  try {
    const { DeliveryAssignment, SalesOrder, Dealer } = de(req);
    const { 
      deliveryExecutive,
      status, 
      adminPending,
      date, 
      startDate, 
      endDate,
      search,
      page = 1,
      limit = 50
    } = req.query;
    const query = {};

    // Delivery executive filter
    if (deliveryExecutive) {
      query.deliveryExecutive = deliveryExecutive;
    }

    if (adminPending === 'true' || adminPending === true) {
      query.adminConfirmed = { $ne: true };
    }

    // Status filter - include rescheduled items when filtering by 'assigned' or 'all'
    // Rescheduled items are now treated as 'assigned' for the new date
    if (status && status !== 'all') {
      if (status === 'assigned') {
        // Include both 'assigned' and 'rescheduled' statuses when filtering by assigned
        // (rescheduled items are now assigned to the new date)
        query.status = { $in: ['assigned', 'rescheduled'] };
      } else {
        query.status = status;
      }
    }

    // Date filter - support multiple formats
    // When no date filter is provided, show all assignments (including rescheduled ones)
    if (date) {
      // Single date filter
      const startDateFilter = new Date(date);
      startDateFilter.setHours(0, 0, 0, 0);
      const endDateFilter = new Date(date);
      endDateFilter.setHours(23, 59, 59, 999);
      query.scheduledDate = { $gte: startDateFilter, $lte: endDateFilter };
      console.log('📅 Date filter applied (getAllAssignments):', { date, startDateFilter, endDateFilter });
    } else if (startDate || endDate) {
      // Date range filter
      query.scheduledDate = {};
      if (startDate) {
        const start = new Date(startDate);
        start.setHours(0, 0, 0, 0);
        query.scheduledDate.$gte = start;
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query.scheduledDate.$lte = end;
      }
      console.log('📅 Date range filter applied (getAllAssignments):', { startDate, endDate, query: query.scheduledDate });
    }

    // Search filter (order number or dealer name via matching ObjectIds)
    if (search && String(search).trim()) {
      const rx = new RegExp(String(search).trim(), 'i');
      const [matchingOrders, matchingDealers] = await Promise.all([
        SalesOrder.find({ $or: [{ orderNumber: rx }, { dealerName: rx }] }).select('_id').lean(),
        Dealer.find({ $or: [{ name: rx }, { code: rx }] }).select('_id').lean(),
      ]);
      query.$or = [
        { salesOrder: { $in: matchingOrders.map(o => o._id) } },
        { dealer: { $in: matchingDealers.map(d => d._id) } },
      ];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const assignments = await DeliveryAssignment.find(query)
      .populate({
        path: 'salesOrder',
        select: 'orderNumber totalAmount products dealerName orderDate deliveryDate',
        populate: {
          path: 'products.product',
          select: 'productCode itemName'
        }
      })
      .populate('dealer', 'name phone address city area pinCode location')
      .populate('deliveryExecutive', 'name phone empId')
      .populate('assignedBy', 'name')
      .populate('rescheduleHistory.rescheduledBy', 'name')
      .sort({ scheduledDate: -1, deliverySequence: 1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    const total = await DeliveryAssignment.countDocuments(query);

    res.json({
      success: true,
      data: assignments,
      pagination: {
        total,
        page: parseInt(page),
        pages: Math.ceil(total / parseInt(limit)),
        itemsPerPage: parseInt(limit)
      }
    });
  } catch (error) {
    console.error('Get all assignments error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch assignments',
      error: error.message,
    });
  }
};

// Get assignments for delivery executive
export const getMyAssignments = async (req, res) => {
  try {
    const { DeliveryAssignment } = de(req);
    const { 
      status, 
      date, 
      startDate, 
      endDate,
      page = 1,
      limit = 50
    } = req.query;
    const query = { deliveryExecutive: req.user.userId || req.user._id };

    // Status filter - include rescheduled items when filtering by 'assigned' or 'all'
    // Rescheduled items are now treated as 'assigned' for the new date
    if (status && status !== 'all') {
      if (status === 'assigned') {
        // Include both 'assigned' and 'rescheduled' statuses when filtering by assigned
        // (rescheduled items are now assigned to the new date)
        query.status = { $in: ['assigned', 'rescheduled'] };
      } else {
        query.status = status;
      }
    }

    // Date filter - support multiple formats
    // When no date filter is provided, show all assignments (including rescheduled ones)
    if (date) {
      // Single date filter
      const startDateFilter = new Date(date);
      startDateFilter.setHours(0, 0, 0, 0);
      const endDateFilter = new Date(date);
      endDateFilter.setHours(23, 59, 59, 999);
      query.scheduledDate = { $gte: startDateFilter, $lte: endDateFilter };
      console.log('📅 Date filter applied (getMyAssignments):', { date, startDateFilter, endDateFilter, executiveId: req.user.userId || req.user._id });
    } else if (startDate || endDate) {
      // Date range filter
      query.scheduledDate = {};
      if (startDate) {
        const start = new Date(startDate);
        start.setHours(0, 0, 0, 0);
        query.scheduledDate.$gte = start;
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query.scheduledDate.$lte = end;
      }
      console.log('📅 Date range filter applied (getMyAssignments):', { startDate, endDate, query: query.scheduledDate });
    }

    console.log('🔍 Final query for getMyAssignments:', JSON.stringify(query, null, 2));

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const assignments = await DeliveryAssignment.find(query)
      .populate({
        path: 'salesOrder',
        select: 'orderNumber totalAmount products dealerName orderDate deliveryDate',
        populate: {
          path: 'products.product',
          select: 'productCode itemName'
        }
      })
      .populate('dealer', 'name phone address city area pinCode location')
      .populate('deliveryExecutive', 'name phone empId')
      .populate('assignedBy', 'name')
      .populate('rescheduleHistory.rescheduledBy', 'name')
      .sort({ scheduledDate: -1, deliverySequence: 1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    const total = await DeliveryAssignment.countDocuments(query);

    res.json({
      success: true,
      data: assignments,
      pagination: {
        total,
        page: parseInt(page),
        pages: Math.ceil(total / parseInt(limit)),
        itemsPerPage: parseInt(limit)
      }
    });
  } catch (error) {
    console.error('Get assignments error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch assignments',
      error: error.message,
    });
  }
};

// Update assignment status
export const updateAssignmentStatus = async (req, res) => {
  let orderLease = null;
  try {
    const { DeliveryAssignment, SalesOrder } = de(req);
    const { assignmentId } = req.params;
    const { status, notes, location } = req.body;

    const assignment = await DeliveryAssignment.findById(assignmentId);

    if (!assignment) {
      return res.status(404).json({
        success: false,
        message: 'Assignment not found',
      });
    }

    // Verify executive owns this assignment
    const executiveId = req.user.userId || req.user._id;
    if (assignment.deliveryExecutive.toString() !== executiveId.toString()) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized to update this assignment',
      });
    }

    if ((status === 'in_transit' || status === 'failed') && assignment.salesOrder && req.dbConnection) {
      orderLease = await StockMovementService.acquireStockLeases(
        req.dbConnection,
        [`SALES_ORDER:${assignment.salesOrder}`]
      );
    }

    assignment.status = status;
    if (notes) assignment.notes = notes;
    if (location) {
      assignment.deliveryLocation = {
        latitude: location.latitude,
        longitude: location.longitude,
        address: location.address || '',
      };
    }

    if (status === 'in_transit') {
      assignment.deliveryTime = new Date();
      await SalesOrder.findByIdAndUpdate(assignment.salesOrder, {
        status: 'In Transit'
      });
    } else if (status === 'delivered') {
      assignment.deliveryTime = new Date();
    } else if (status === 'failed') {
      await SalesOrder.findByIdAndUpdate(assignment.salesOrder, {
        status: 'Missing'
      });
    }

    await assignment.save();

    res.json({
      success: true,
      message: 'Assignment updated successfully',
      data: assignment,
    });
  } catch (error) {
    console.error('Update assignment error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update assignment',
      error: error.message,
    });
  } finally {
    if (orderLease && req.dbConnection) {
      try {
        await StockMovementService.releaseStockLeases(req.dbConnection, orderLease);
      } catch (e) { console.error('Failed to release SO lease:', e.message); }
    }
  }
};

// Get all active executives (for admin)
export const getActiveExecutives = async (req, res) => {
  try {
    const { DeliveryAssignment, User } = de(req);
    console.log('📡 Fetching active delivery executives...');
    const executives = await User.find({
      role: 'delivery_executive',
      status: 'Active'
    })
      .select('name phone email currentLocation')
      .lean();

    console.log(`✅ Found ${executives.length} active delivery executives`);

    // Get assignment counts for each executive
    const executivesWithStats = await Promise.all(
      executives.map(async (exec) => {
        const assignedOrders = await DeliveryAssignment.countDocuments({
          deliveryExecutive: exec._id,
          status: { $in: ['assigned', 'in_transit'] }
        });

        const completedToday = await DeliveryAssignment.countDocuments({
          deliveryExecutive: exec._id,
          status: 'delivered',
          deliveryTime: {
            $gte: new Date(new Date().setHours(0, 0, 0, 0))
          }
        });

        // Get current delivery assignment
        const currentDelivery = await DeliveryAssignment.findOne({
          deliveryExecutive: exec._id,
          status: { $in: ['assigned', 'in_transit'] }
        })
          .populate('salesOrder', 'orderNumber')
          .populate('dealer', 'name')
          .sort({ scheduledDate: 1 })
          .lean();

        // Check if location is recent (within 5 minutes)
        const hasRecentLocation = exec.currentLocation?.lastUpdated &&
          new Date() - new Date(exec.currentLocation.lastUpdated) < 300000;

        const executiveData = {
          _id: exec._id,
          name: exec.name,
          phone: exec.phone,
          email: exec.email,
          assignedOrders,
          completedToday,
          status: hasRecentLocation
            ? 'active'
            : (exec.currentLocation?.lastUpdated ? 'idle' : 'offline'),
          latitude: exec.currentLocation?.latitude || null,
          longitude: exec.currentLocation?.longitude || null,
          lastLocationUpdate: exec.currentLocation?.lastUpdated || null,
          currentDelivery: currentDelivery ? {
            orderNumber: currentDelivery.salesOrder?.orderNumber,
            dealerName: currentDelivery.dealer?.name
          } : null
        };

        console.log(`📍 Executive ${exec.name}:`, {
          hasLocation: !!(exec.currentLocation?.latitude && exec.currentLocation?.longitude),
          latitude: exec.currentLocation?.latitude,
          longitude: exec.currentLocation?.longitude,
          lastUpdate: exec.currentLocation?.lastUpdated,
          status: executiveData.status
        });

        return executiveData;
      })
    );

    console.log(`✅ Returning ${executivesWithStats.length} executives with stats`);

    res.json({
      success: true,
      data: executivesWithStats,
    });
  } catch (error) {
    console.error('❌ Get active executives error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch executives',
      error: error.message,
    });
  }
};

// Update location
export const updateLocation = async (req, res) => {
  try {
    const { User } = de(req);
    const { latitude, longitude, accuracy, speed } = req.body;

    if (!latitude || !longitude) {
      return res.status(400).json({
        success: false,
        message: 'Latitude and longitude are required',
      });
    }

    const userId = req.user.userId || req.user._id;

    console.log(`📍 Updating location for user ${userId}:`, {
      latitude,
      longitude,
      accuracy,
      speed
    });

    const updateData = {
      currentLocation: {
        latitude: parseFloat(latitude),
        longitude: parseFloat(longitude),
        accuracy: accuracy ? parseFloat(accuracy) : null,
        speed: speed ? parseFloat(speed) : null,
        lastUpdated: new Date()
      }
    };

    const updatedUser = await User.findByIdAndUpdate(
      userId,
      updateData,
      { new: true, select: 'name currentLocation' }
    );

    if (!updatedUser) {
      console.error('❌ User not found:', userId);
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    console.log(`✅ Location updated successfully for ${updatedUser.name}`);

    res.json({
      success: true,
      message: 'Location updated successfully',
      data: {
        latitude: updatedUser.currentLocation.latitude,
        longitude: updatedUser.currentLocation.longitude,
        lastUpdated: updatedUser.currentLocation.lastUpdated
      }
    });
  } catch (error) {
    console.error('❌ Update location error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update location',
      error: error.message,
    });
  }
};

// Helper function: Get coordinates for an order (priority: delivery > dealer)
function getOrderCoordinates(order) {
  // Priority: deliveryLatitude/Longitude (corrected address) > dealer.location.coordinates
  if (order.deliveryLatitude && order.deliveryLongitude) {
    return {
      latitude: order.deliveryLatitude,
      longitude: order.deliveryLongitude
    };
  }
  // Dealer coordinates stored at location.coordinates.lat / .lng
  const dealerLat = order.dealer?.location?.coordinates?.lat || order.dealer?.latitude;
  const dealerLng = order.dealer?.location?.coordinates?.lng || order.dealer?.longitude;
  if (dealerLat && dealerLng) {
    return {
      latitude: dealerLat,
      longitude: dealerLng
    };
  }
  return { latitude: null, longitude: null };
}

// Helper function: Get address for an order (priority: delivery > dealer)
function getOrderAddress(order) {
  const dealer = order.dealer || {};
  // Priority: deliveryAddress (corrected) > dealer.address
  return order.deliveryAddress || dealer.address || '';
}

// Optimize route for selected orders
export const optimizeRoute = async (req, res) => {
  try {
    const { SalesOrder } = de(req);
    const { orderIds, executiveLocation } = req.body;

    if (!orderIds || !Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Order IDs are required',
      });
    }

    // Get orders with dealer location information
    const orders = await SalesOrder.find({ _id: { $in: orderIds } })
      .select('_id orderNumber dealer dealerName dealerCode deliveryAddress deliveryCity deliveryArea deliveryPinCode deliveryLatitude deliveryLongitude pinCode products')
      .populate('dealer', 'name address pinCode location')
      .lean();

    if (orders.length === 0) {
      return res.status(400).json({ success: false, message: 'No orders found' });
    }

    // Build waypoints with coordinates
    // Dealer coordinates are at dealer.location.coordinates.lat / .lng
    const waypoints = orders
      .map((order) => {
        const lat = order.deliveryLatitude || order.dealer?.location?.coordinates?.lat;
        const lng = order.deliveryLongitude || order.dealer?.location?.coordinates?.lng;
        return {
          orderId: order._id,
          orderNumber: order.orderNumber,
          dealerName: order.dealerName || order.dealer?.name || 'Unknown',
          dealerAddress: order.deliveryAddress || order.dealer?.location?.formattedAddress || order.dealer?.address || '',
          latitude: lat || null,
          longitude: lng || null,
        };
      })
      .filter((wp) => wp.latitude && wp.longitude);

    // If no coordinates available, fall back to alphabetical
    if (waypoints.length === 0) {
      const fallbackRoute = orders
        .sort((a, b) => (a.dealerName || '').localeCompare(b.dealerName || ''))
        .map((order, i) => ({
          orderId: order._id,
          orderNumber: order.orderNumber,
          dealerName: order.dealerName || order.dealer?.name || 'Unknown',
          dealerAddress: order.deliveryAddress || order.dealer?.address || '',
          latitude: null,
          longitude: null,
          sequence: i + 1,
        }));

      return res.json({
        success: true,
        data: {
          route: fallbackRoute,
          totalOrders: fallbackRoute.length,
          estimatedDistance: '0',
          estimatedDuration: '0',
          hasCoordinates: false,
          polyline: null,
          message: 'Route ordered alphabetically (no GPS coordinates available)',
        },
      });
    }

    // Use executive's current location as origin, or first waypoint
    const origin = executiveLocation && executiveLocation.latitude
      ? { latitude: executiveLocation.latitude, longitude: executiveLocation.longitude }
      : { latitude: waypoints[0].latitude, longitude: waypoints[0].longitude };

    // Call Google Routes API v2 with optimizeWaypointOrder
    const googleApiKey = process.env.GOOGLE_MAPS_API_KEY;
    
    // Build the request body for Routes API v2
    const routesRequestBody = {
      origin: {
        location: { latLng: { latitude: origin.latitude, longitude: origin.longitude } },
      },
      destination: {
        // Last waypoint as destination (or back to origin for round trip)
        location: { latLng: { latitude: waypoints[waypoints.length - 1].latitude, longitude: waypoints[waypoints.length - 1].longitude } },
      },
      intermediates: waypoints.slice(0, -1).map((wp) => ({
        location: { latLng: { latitude: wp.latitude, longitude: wp.longitude } },
      })),
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_AWARE',
      optimizeWaypointOrder: true,
      languageCode: 'en-IN',
      units: 'METRIC',
    };

    console.log('🗺️ Calling Google Routes API v2 with', waypoints.length, 'waypoints');

    let optimizedOrder = null;
    let totalDistanceMeters = 0;
    let totalDurationSeconds = 0;
    let encodedPolyline = null;

    try {
      const response = await fetch(
        'https://routes.googleapis.com/directions/v2:computeRoutes',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': googleApiKey,
            'X-Goog-FieldMask': 'routes.optimizedIntermediateWaypointIndex,routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline,routes.legs.distanceMeters,routes.legs.duration,routes.legs.startLocation,routes.legs.endLocation',
          },
          body: JSON.stringify(routesRequestBody),
        },
      );

      const data = await response.json();

      if (data.routes && data.routes.length > 0) {
        const route = data.routes[0];
        optimizedOrder = route.optimizedIntermediateWaypointIndex || null;
        totalDistanceMeters = route.distanceMeters || 0;
        totalDurationSeconds = parseInt(route.duration?.replace('s', '') || '0');
        encodedPolyline = route.polyline?.encodedPolyline || null;

        console.log('✅ Google Routes API response:', {
          optimizedOrder,
          distance: `${(totalDistanceMeters / 1000).toFixed(1)} km`,
          duration: `${Math.round(totalDurationSeconds / 60)} min`,
        });
      } else {
        console.warn('⚠️ Google Routes API returned no routes:', data);
        // Fall back to nearest neighbor if Google API fails
        optimizedOrder = null;
      }
    } catch (apiError) {
      console.error('❌ Google Routes API error:', apiError.message);
      // Fall back to nearest neighbor
      optimizedOrder = null;
    }

    // Build the final optimized route
    let optimizedRoute;

    if (optimizedOrder && optimizedOrder.length > 0) {
      // Google gave us the optimal order
      // optimizedOrder contains indices of intermediates in optimal order
      const intermediateWaypoints = waypoints.slice(0, -1);
      const lastWaypoint = waypoints[waypoints.length - 1];

      optimizedRoute = optimizedOrder.map((originalIndex, newIndex) => ({
        ...intermediateWaypoints[originalIndex],
        sequence: newIndex + 1,
      }));
      // Add the destination (last waypoint)
      optimizedRoute.push({ ...lastWaypoint, sequence: optimizedRoute.length + 1 });
    } else {
      // Fallback: nearest neighbor
      optimizedRoute = optimizeRouteNearestNeighbor(
        orders.filter((o) => (o.deliveryLatitude || o.dealer?.location?.coordinates?.lat)),
      );
      totalDistanceMeters = calculateTotalDistance(optimizedRoute) * 1000;
      totalDurationSeconds = Math.round(totalDistanceMeters / 500); // ~30 km/h avg
    }

    // Add orders without coordinates at the end
    const routeOrderIds = new Set(optimizedRoute.map((r) => r.orderId?.toString()));
    orders.forEach((order) => {
      if (!routeOrderIds.has(order._id.toString())) {
        optimizedRoute.push({
          orderId: order._id,
          orderNumber: order.orderNumber,
          dealerName: order.dealerName || order.dealer?.name || 'Unknown',
          dealerAddress: order.deliveryAddress || order.dealer?.address || '',
          latitude: null,
          longitude: null,
          sequence: optimizedRoute.length + 1,
        });
      }
    });

    res.json({
      success: true,
      data: {
        route: optimizedRoute,
        totalOrders: optimizedRoute.length,
        estimatedDistance: (totalDistanceMeters / 1000).toFixed(2),
        estimatedDuration: Math.round(totalDurationSeconds / 60),
        hasCoordinates: true,
        polyline: encodedPolyline,
        message: optimizedOrder
          ? `Route optimized by Google Routes API (${(totalDistanceMeters / 1000).toFixed(1)} km, ~${Math.round(totalDurationSeconds / 60)} min)`
          : 'Route optimized using nearest-neighbor algorithm (Google API unavailable)',
      },
    });
  } catch (error) {
    console.error('❌ Optimize route error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to optimize route',
      error: error.message,
    });
  }
};

// Helper function: Nearest Neighbor algorithm for route optimization
function optimizeRouteNearestNeighbor(orders) {
  if (orders.length <= 1) {
    // Return single order with proper coordinates
    const order = orders[0];
    const coords = getOrderCoordinates(order);
    return [{
      orderId: order._id,
      orderNumber: order.orderNumber,
      dealerName: order.dealer?.name || order.dealerName,
      dealerAddress: getOrderAddress(order),
      latitude: coords.latitude,
      longitude: coords.longitude,
      sequence: 1
    }];
  }

  const route = [];
  const remaining = [...orders];
  let current = remaining.shift();
  const currentCoords = getOrderCoordinates(current);

  route.push({
    orderId: current._id,
    orderNumber: current.orderNumber,
    dealerName: current.dealer?.name || current.dealerName,
    dealerAddress: getOrderAddress(current),
    latitude: currentCoords.latitude,
    longitude: currentCoords.longitude,
    sequence: 1
  });

  while (remaining.length > 0) {
    let nearestIndex = 0;
    let nearestDistance = Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const nextCoords = getOrderCoordinates(remaining[i]);
      const distance = calculateDistance(
        currentCoords.latitude,
        currentCoords.longitude,
        nextCoords.latitude,
        nextCoords.longitude
      );

      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestIndex = i;
      }
    }

    current = remaining.splice(nearestIndex, 1)[0];
    const newCurrentCoords = getOrderCoordinates(current);
    route.push({
      orderId: current._id,
      orderNumber: current.orderNumber,
      dealerName: current.dealer?.name || current.dealerName,
      dealerAddress: getOrderAddress(current),
      latitude: newCurrentCoords.latitude,
      longitude: newCurrentCoords.longitude,
      sequence: route.length + 1
    });
    
    // Update current coordinates for next iteration
    Object.assign(currentCoords, newCurrentCoords);
  }

  return route;
}

// Helper function: Calculate distance between two coordinates (Haversine formula)
function calculateDistance(lat1, lon1, lat2, lon2) {
  if (!lat1 || !lon1 || !lat2 || !lon2) return Infinity;

  const R = 6371; // Earth's radius in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Helper function: Calculate total distance of route
function calculateTotalDistance(route) {
  if (!route || route.length < 2) return 0;
  
  let total = 0;
  for (let i = 0; i < route.length - 1; i++) {
    const distance = calculateDistance(
      route[i].latitude,
      route[i].longitude,
      route[i + 1].latitude,
      route[i + 1].longitude
    );
    // Only add valid distances (not Infinity)
    if (distance !== Infinity && !isNaN(distance)) {
      total += distance;
    }
  }
  return total; // Return number, not string
}


// Reassign delivery to different executive or date
export const reassignDelivery = async (req, res) => {
  try {
    const { DeliveryAssignment, User } = de(req);
    const { assignmentId } = req.params;
    const executiveId = req.body.executiveId || req.body.newExecutiveId;
    const scheduledDate = req.body.scheduledDate;
    const reason = req.body.reason || 'Reassigned by admin';

    console.log(`🔄 Reassigning delivery ${assignmentId}...`, { executiveId, scheduledDate });

    // Find the assignment
    const assignment = await DeliveryAssignment.findById(assignmentId)
      .populate('deliveryExecutive', 'name')
      .populate('salesOrder', 'orderNumber');

    if (!assignment) {
      return res.status(404).json({
        success: false,
        message: 'Assignment not found',
      });
    }

    if (['in_transit', 'delivered', 'failed'].includes(assignment.status)) {
      return res.status(400).json({
        success: false,
        message: 'Cannot reassign delivery that is in transit or completed',
      });
    }

    // Validate new executive if provided
    if (executiveId) {
      const executive = await User.findById(executiveId);
      if (!executive || executive.role !== 'delivery_executive') {
        return res.status(404).json({
          success: false,
          message: 'Delivery executive not found',
        });
      }
    }

    // Validate new date if provided (allow today or future)
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (scheduledDate) {
      const newDate = new Date(scheduledDate);
      newDate.setHours(0, 0, 0, 0);
      if (newDate < today) {
        return res.status(400).json({
          success: false,
          message: 'Scheduled date cannot be in the past',
        });
      }
    }

    const oldExecutiveId = assignment.deliveryExecutive;
    const oldExecutiveName = assignment.deliveryExecutive?.name || 'Unknown';
    const oldDate = assignment.scheduledDate;

    // Update assignment
    if (executiveId) {
      assignment.deliveryExecutive = executiveId;
    }
    if (scheduledDate) {
      assignment.scheduledDate = new Date(scheduledDate);
    }
    assignment.status = 'rescheduled';

    // Add to reschedule history
    assignment.rescheduleHistory = assignment.rescheduleHistory || [];
    assignment.rescheduleHistory.push({
      previousDate: oldDate,
      rescheduledTo: scheduledDate ? new Date(scheduledDate) : assignment.scheduledDate,
      previousExecutive: oldExecutiveId,
      newExecutive: executiveId || assignment.deliveryExecutive,
      reason,
      rescheduledBy: req.user.userId || req.user._id,
      rescheduledAt: new Date()
    });

    await assignment.save();

    // Get new executive details
    const newExecutive = await User.findById(assignment.deliveryExecutive).select('name');

    // Create notification for new executive
    try {
      const dateStr = new Date(assignment.scheduledDate).toLocaleDateString('en-IN', {
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      });

      await Notification.create({
        user: assignment.deliveryExecutive,
        type: 'assignment_updated',
        title: 'Delivery Assignment Updated',
        message: `Delivery for order #${assignment.salesOrder?.orderNumber || 'N/A'} has been reassigned to you for ${dateStr}.`,
        data: {
          assignmentId: assignment._id,
          orderNumber: assignment.salesOrder?.orderNumber,
          scheduledDate: assignment.scheduledDate
        }
      });
      console.log(`✅ Notification sent to new executive ${assignment.deliveryExecutive}`);
    } catch (notifError) {
      console.error('⚠️ Failed to create notification:', notifError);
    }

    // If executive changed, notify old executive
    if (executiveId && oldExecutiveId.toString() !== executiveId.toString()) {
      try {
        await Notification.create({
          user: oldExecutiveId,
          type: 'assignment_updated',
          title: 'Delivery Assignment Removed',
          message: `Delivery for order #${assignment.salesOrder?.orderNumber || 'N/A'} has been reassigned to another executive.`,
          data: {
            assignmentId: assignment._id,
            orderNumber: assignment.salesOrder?.orderNumber
          }
        });
        console.log(`✅ Notification sent to old executive ${oldExecutiveId}`);
      } catch (notifError) {
        console.error('⚠️ Failed to create notification for old executive:', notifError);
      }
    }

    console.log(`✅ Delivery reassigned successfully from ${oldExecutiveName} to ${newExecutive?.name}`);

    res.json({
      success: true,
      message: `Delivery reassigned successfully to ${newExecutive?.name || 'executive'}`,
      data: assignment,
    });
  } catch (error) {
    console.error('❌ Reassign delivery error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to reassign delivery',
      error: error.message,
    });
  }
};
