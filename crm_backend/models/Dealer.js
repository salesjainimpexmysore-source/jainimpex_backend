import mongoose from "mongoose";
import { generatePrefixedDocumentNumber } from "../utils/documentNumberService.js";

const dealerSchema = new mongoose.Schema(
  {
    // Basic Information
    code: {
      type: String,
      required: [true, "Dealer code is required"],
      unique: true,
      trim: true,
    },
    name: {
      type: String,
      required: [true, "Dealer name is required"],
      trim: true,
    },
    contactPerson: {
      type: String,
      required: [true, "Contact person is required"],
      trim: true,
    },

    // Contact Information
    phone: {
      type: String,
      required: [true, "Phone number is required"],
      trim: true,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      match: [
        /^\w+([.-]?\w+)*@\w+([.-]?\w+)*(\.\w{2,3})+$/,
        "Please enter a valid email",
      ],
    },
    // FCM token for push notifications
    fcmToken: {
      type: String,
      default: null,
    },
    address: {
      type: String,
      trim: true,
    },
    // Google Places location data
    location: {
      formattedAddress: {
        type: String,
        trim: true,
      },
      coordinates: {
        lat: {
          type: Number,
        },
        lng: {
          type: Number,
        },
      },
      placeId: {
        type: String,
        trim: true,
      },
      addressComponents: {
        street: String,
        city: String,
        state: String,
        country: String,
        postalCode: String,
      },
    },
    altAddress: {
      type: String,
      trim: true,
    },

    // Business Information
    dealerType: {
      type: String,
      required: [true, "Dealer type is required"],
      trim: true,
    },
    dealerCategory: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "DealerCategory",
        required: true,
      },
    ],
    
    // Product Hierarchy Permissions - Brand-first approach
    allowedBrands: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: "Brand",
    }],
    allowedCategories: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
    }],
    allowedSubcategories: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: "Subcategory",
    }],
    allowedExtendedSubcategories: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: "ExtendedSubcategory",
    }],

    // Dealer-Specific Extra Discounts (on top of global discounts)
    extraDiscounts: [{
      targetType: {
        type: String,
        enum: ['brand', 'category', 'subcategory', 'extendedSubcategory', 'product'],
        required: true
      },
      targetId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
      },
      targetName: {
        type: String,
        required: true // Store name for easy display
      },
      discountPercentage: {
        type: Number,
        required: true,
        min: 0,
        max: 100
      },
      description: {
        type: String,
        trim: true
      },
      isActive: {
        type: Boolean,
        default: true
      },
      createdAt: {
        type: Date,
        default: Date.now
      }
    }],
    
    // Legacy field - kept for backward compatibility
    categoryIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Category",
      },
    ],

    // Regional Information
    regionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Region",
      required: [true, "Region is required"],
    },
    routeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Route",
    },
    salesExecutiveId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "Sales executive is required"],
    },

    // Financial Information
    creditLimit: {
      type: Number,
      required: [true, "Credit limit is required"],
      min: [0.01, "Credit limit must be greater than zero"],
      validate: {
        validator: Number.isFinite,
        message: "Credit limit must be a finite number",
      },
    },
    creditDays: {
      type: Number,
      default: 0,
      min: [0, "Credit days cannot be negative"],
    },
    // Dual Credit Days System
    creditDaysRegular: {
      type: Number,
      default: 0,
      min: [0, "Credit days for Regular Sales cannot be negative"],
    },
    creditDaysCD: {
      type: Number,
      default: 0,
      min: [0, "Credit days for CD Sales cannot be negative"],
    },
    salesTarget: {
      type: Number,
      default: 0,
      min: [0, "Sales target cannot be negative"],
    },

    // Advance Payment Tracking
    advanceBalance: {
      type: Number,
      default: 0,
      min: [0, "Advance balance cannot be negative"],
    },
    // Incremented inside payment transactions to serialize ledger postings per dealer.
    ledgerPostingVersion: {
      type: Number,
      default: 0,
      min: 0,
    },
    creditLockToken: {
      type: String,
      default: null,
      select: false,
    },
    creditLockExpiresAt: {
      type: Date,
      default: null,
      select: false,
    },

    // Opening balance at go-live (migration from previous books).
    // Dr = dealer owes us (receivable); Cr = we owe the dealer (advance).
    openingBalance: {
      type: Number,
      default: 0,
      min: [0, "Opening balance cannot be negative"],
      immutable: true,
    },
    openingBalanceType: {
      type: String,
      enum: ["Dr", "Cr"],
      default: "Dr",
      immutable: true,
    },
    openingBalanceDate: {
      type: Date,
      default: null,
      immutable: true,
    },
    // Settlement tracker only. The historical opening balance fields above remain unchanged.
    openingBalanceAllocated: {
      type: Number,
      default: 0,
      min: [0, "Allocated opening balance cannot be negative"],
    },
    advancePayments: [{
      payment: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "DealerPayment"
      },
      amount: {
        type: Number,
        required: true
      },
      date: {
        type: Date,
        required: true
      },
      adjustedAmount: {
        type: Number,
        default: 0
      },
      remainingAmount: {
        type: Number,
        required: true
      }
    }],

    // Legal Information
    gst: {
      type: String,
      trim: true,
      validate: {
        validator: function (v) {
          // Only validate if GST is provided (not empty)
          return (
            !v ||
            /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(v)
          );
        },
        message: "Invalid GST number format. Format should be 22AAAAA0000A1Z5",
      },
    },
    pan: {
      type: String,
      trim: true,
      uppercase: true,
      validate: {
        validator: function (v) {
          // Only validate if PAN is provided (not empty)
          return !v || /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(v);
        },
        message: "Invalid PAN number format. Format should be ABCDE1234F",
      },
    },
    aadhar: {
      type: String,
      trim: true,
      validate: {
        validator: function (v) {
          // Only validate if Aadhar is provided (not empty)
          return !v || /^[0-9]{12}$/.test(v);
        },
        message: "Invalid Aadhar number format. Must be 12 digits",
      },
    },

    // Profile Image
    image: {
      type: String,
      trim: true,
    },

    // Documents - using Mixed type to avoid casting issues
    panDocument: [mongoose.Schema.Types.Mixed],
    aadharDocument: [mongoose.Schema.Types.Mixed],
    gstDocument: [mongoose.Schema.Types.Mixed],
    documents: [mongoose.Schema.Types.Mixed],

    // Status and Statistics
    isActive: {
      type: Boolean,
      default: true,
    },
    appAccess: {
      type: Boolean,
      default: false,
    },
    totalOrders: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalValue: {
      type: Number,
      default: 0,
      min: 0,
    },

    // System Fields
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
  },
  {
    timestamps: true,
  }
);

// Generate dealer code atomically via Counter
dealerSchema.statics.generateDealerCode = async function () {
  try {
    return await generatePrefixedDocumentNumber(this.db, {
      counterId: "dealer-code",
      Model: this,
      field: "code",
      prefix: "DLR",
      padLength: 4,
    });
  } catch (error) {
    console.error("Error generating dealer code:", error);
    return `DLR${Date.now().toString().slice(-4)}`;
  }
};

// Index for better search performance
dealerSchema.index({ name: "text", contactPerson: "text", phone: "text" });
dealerSchema.index({ dealerType: 1 });
dealerSchema.index({ regionId: 1 });
dealerSchema.index({ isActive: 1 });
dealerSchema.index({ createdAt: -1 });

// Export schema for multi-database support
export { dealerSchema };

export default mongoose.model("Dealer", dealerSchema);
