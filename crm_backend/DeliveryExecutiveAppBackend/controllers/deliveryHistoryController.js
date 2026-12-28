const de = (req) => req.deModels;

// Get delivery history (Mobile App & Web)
export const getDeliveryHistory = async (req, res) => {
  try {
    const { DeliveryAssignment } = de(req);
    const executiveId = req.user?.userId || req.user?._id;
    const isDeUser = req.user?.role === 'delivery_executive';
    const { 
      page = 1, 
      limit = 50, 
      startDate, 
      endDate,
      status,
      search,
      dealer
    } = req.query;

    const query = {};

    // Filter by executive only for mobile delivery executive role
    if (isDeUser && executiveId) {
      query.deliveryExecutive = executiveId;
    }

    // Status filter
    if (status) {
      query.status = status;
    } else {
      // Default: show completed, delivered, failed, and rescheduled deliveries
      query.status = { $in: ['delivered', 'failed', 'rescheduled'] };
    }

    // Date range filter (covers deliveryTime, failedAt, or scheduledDate)
    if (startDate || endDate) {
      const dateRange = {};
      if (startDate) {
        const start = new Date(startDate);
        start.setHours(0, 0, 0, 0);
        dateRange.$gte = start;
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        dateRange.$lte = end;
      }
      query.$or = [
        { deliveryTime: dateRange },
        { 'failureDetails.failedAt': dateRange },
        { scheduledDate: dateRange },
      ];
    }

    // Dealer filter
    if (dealer) {
      query.dealer = dealer;
    }

    const pageNum = parseInt(page) || 1;
    const limitNum = parseInt(limit) || 50;
    const skip = (pageNum - 1) * limitNum;

    let assignments;
    let total;

    if (search) {
      const allMatches = await DeliveryAssignment.find(query)
        .populate('deliveryExecutive', 'name empId phone')
        .populate('dealer', 'name code phone address')
        .populate({
          path: 'salesOrder',
          select: 'orderNumber totalAmount orderDate products dealerName',
          populate: {
            path: 'products.product',
            select: 'productCode itemName'
          }
        })
        .populate('assignedBy', 'name')
        .sort({ deliveryTime: -1, 'failureDetails.failedAt': -1, createdAt: -1 })
        .lean();

      const searchLower = search.toLowerCase();
      const filtered = allMatches.filter(assignment =>
        assignment.salesOrder?.orderNumber?.toLowerCase().includes(searchLower) ||
        assignment.dealer?.name?.toLowerCase().includes(searchLower) ||
        assignment.salesOrder?.dealerName?.toLowerCase().includes(searchLower) ||
        assignment.dealer?.code?.toLowerCase().includes(searchLower)
      );
      total = filtered.length;
      assignments = filtered.slice(skip, skip + limitNum);
    } else {
      [assignments, total] = await Promise.all([
        DeliveryAssignment.find(query)
          .populate('deliveryExecutive', 'name empId phone')
          .populate('dealer', 'name code phone address')
          .populate({
            path: 'salesOrder',
            select: 'orderNumber totalAmount orderDate products dealerName',
            populate: {
              path: 'products.product',
              select: 'productCode itemName'
            }
          })
          .populate('assignedBy', 'name')
          .sort({ deliveryTime: -1, 'failureDetails.failedAt': -1, createdAt: -1 })
          .skip(skip)
          .limit(limitNum)
          .lean(),
        DeliveryAssignment.countDocuments(query),
      ]);
    }
    const totalPages = Math.ceil(total / parseInt(limit));

    res.json({
      success: true,
      data: assignments,
      pagination: {
        total,
        page: parseInt(page),
        pages: totalPages,
        hasNextPage: parseInt(page) < totalPages,
        pages: Math.ceil(total / parseInt(limit)),
        itemsPerPage: parseInt(limit)
      }
    });
  } catch (error) {
    console.error('Get delivery history error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch delivery history',
      error: error.message
    });
  }
};

// Get delivery history statistics
export const getDeliveryHistoryStats = async (req, res) => {
  try {
    const { DeliveryAssignment } = de(req);
    const executiveId = req.user?.userId || req.user?._id;
    const isDeUser = req.user?.role === 'delivery_executive';
    const { startDate, endDate } = req.query;

    const query = {};

    if (isDeUser && executiveId) {
      query.deliveryExecutive = executiveId;
    }

    if (startDate || endDate) {
      const dateRange = {};
      if (startDate) {
        const start = new Date(startDate);
        start.setHours(0, 0, 0, 0);
        dateRange.$gte = start;
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        dateRange.$lte = end;
      }
      query.$or = [
        { deliveryTime: dateRange },
        { 'failureDetails.failedAt': dateRange },
        { scheduledDate: dateRange },
      ];
    }

    const [totalDeliveries, delivered, failed, inTransit] = await Promise.all([
      DeliveryAssignment.countDocuments({ ...query, status: { $in: ['delivered', 'failed', 'in_transit'] } }),
      DeliveryAssignment.countDocuments({ ...query, status: 'delivered' }),
      DeliveryAssignment.countDocuments({ ...query, status: 'failed' }),
      DeliveryAssignment.countDocuments({ ...query, status: 'in_transit' })
    ]);

    // Calculate success rate
    const successRate = totalDeliveries > 0 
      ? ((delivered / totalDeliveries) * 100).toFixed(2)
      : 0;

    res.json({
      success: true,
      data: {
        totalDeliveries,
        delivered,
        failed,
        inTransit,
        successRate: parseFloat(successRate)
      }
    });
  } catch (error) {
    console.error('Get delivery history stats error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch delivery statistics',
      error: error.message
    });
  }
};

// Get delivery by ID
export const getDeliveryById = async (req, res) => {
  try {
    const { DeliveryAssignment } = de(req);
    const { deliveryId } = req.params;
    const executiveId = req.user?.userId || req.user?._id;

    const query = { _id: deliveryId };
    if (executiveId) {
      query.deliveryExecutive = executiveId;
    }

    const assignment = await DeliveryAssignment.findOne(query)
      .populate('deliveryExecutive', 'name empId phone')
      .populate('dealer', 'name code phone address location')
      .populate({
        path: 'salesOrder',
        populate: {
          path: 'products.product',
          select: 'productCode itemName'
        }
      })
      .populate('assignedBy', 'name')
      .lean();

    if (!assignment) {
      return res.status(404).json({
        success: false,
        message: 'Delivery not found'
      });
    }

    res.json({
      success: true,
      data: assignment
    });
  } catch (error) {
    console.error('Get delivery by ID error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch delivery',
      error: error.message
    });
  }
};




