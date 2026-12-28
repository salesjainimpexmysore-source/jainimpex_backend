import { getModels } from '../utils/getModels.js';
import { uploadToCloudinary } from '../../utils/mediaStorage.js';

// Create claim (Sales Executive)
export const createExpense = async (req, res) => {
  try {
    const { type, amount, person, description } = req.body;
    const { Claim, ClaimType } = getModels(req);

    console.log('💰 Creating claim:', { type, amount, person });

    const claimType = await ClaimType.findById(type);
    if (!claimType) {
      return res.status(404).json({
        success: false,
        message: 'Claim type not found'
      });
    }

    let document = null;
    if (req.file) {
      const uploaded = await uploadToCloudinary(req.file, {
        folder: 'se_expenses',
        localDir: 'expenses',
        maxWidth: 1080,
        maxHeight: 1080,
        quality: 78,
      });
      document = {
        filename: req.file.filename,
        originalName: req.file.originalname,
        path: uploaded.url,
        mimetype: req.file.mimetype,
        size: req.file.size
      };
    }

    const claim = new Claim({
      type,
      amount: Number(amount),
      person,
      description,
      document,
      status: 'pending',
      paymentStatus: 'unpaid',
      createdBy: req.user._id
    });

    await claim.save();

    await claim.populate('type', 'name description maxAmount');

    console.log(`✅ Claim created: ${claim._id}`);

    res.status(201).json({
      success: true,
      message: 'Claim submitted successfully',
      claim
    });
  } catch (error) {
    console.error('Create claim error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to create claim',
      error: error.message
    });
  }
};

// Get my claims (Sales Executive)
export const getMyExpenses = async (req, res) => {
  try {
    const { status, paymentStatus, startDate, endDate } = req.query;
    const createdBy = req.user._id;
    const { Claim } = getModels(req);

    console.log('💰 Fetching my claims:', req.user.name);

    let query = { createdBy };
    
    if (status) query.status = status;
    if (paymentStatus) query.paymentStatus = paymentStatus;
    
    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) query.createdAt.$gte = new Date(startDate);
      if (endDate) query.createdAt.$lte = new Date(endDate);
    }

    const claims = await Claim.find(query)
      .populate('type', 'name description maxAmount')
      .sort({ createdAt: -1 })
      .lean();

    console.log(`✅ Found ${claims.length} claims for ${req.user.name}`);

    res.json({
      success: true,
      claims
    });
  } catch (error) {
    console.error('Get my claims error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch claims',
      error: error.message
    });
  }
};

// Get claim details (Sales Executive)
export const getExpenseDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const createdBy = req.user._id;
    const { Claim } = getModels(req);

    const claim = await Claim.findOne({ _id: id, createdBy })
      .populate('type', 'name description maxAmount')
      .populate('approvedBy', 'name')
      .lean();

    if (!claim) {
      return res.status(404).json({
        success: false,
        message: 'Claim not found'
      });
    }

    res.json({
      success: true,
      claim
    });
  } catch (error) {
    console.error('Get claim details error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch claim details',
      error: error.message
    });
  }
};

// Get claim types (Sales Executive)
export const getExpenseTypes = async (req, res) => {
  try {
    const { ClaimType } = getModels(req);

    const claimTypes = await ClaimType.find({ isActive: true })
      .select('name description maxAmount')
      .sort({ name: 1 })
      .lean();

    console.log(`✅ Found ${claimTypes.length} active claim types`);

    res.json({
      success: true,
      claimTypes
    });
  } catch (error) {
    console.error('Get claim types error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch claim types',
      error: error.message
    });
  }
};

// Get claim statistics (Sales Executive)
export const getMyExpenseStats = async (req, res) => {
  try {
    const createdBy = req.user._id;
    const { Claim } = getModels(req);

    const stats = await Claim.aggregate([
      { $match: { createdBy } },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          totalAmount: { $sum: '$amount' },
          approvedAmount: { $sum: '$approvedAmount' }
        }
      }
    ]);

    const paymentStats = await Claim.aggregate([
      { $match: { createdBy, status: 'approved' } },
      {
        $group: {
          _id: '$paymentStatus',
          count: { $sum: 1 },
          totalAmount: { $sum: '$approvedAmount' }
        }
      }
    ]);

    const monthlyStats = await Claim.aggregate([
      {
        $match: {
          createdBy,
          createdAt: {
            $gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1)
          }
        }
      },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          totalAmount: { $sum: '$amount' },
          approvedAmount: { $sum: '$approvedAmount' }
        }
      }
    ]);

    res.json({
      success: true,
      stats: {
        byStatus: stats,
        byPaymentStatus: paymentStats,
        thisMonth: monthlyStats[0] || { count: 0, totalAmount: 0, approvedAmount: 0 }
      }
    });
  } catch (error) {
    console.error('Get claim stats error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch statistics',
      error: error.message
    });
  }
};
