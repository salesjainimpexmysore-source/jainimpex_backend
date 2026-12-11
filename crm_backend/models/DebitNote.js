import mongoose from "mongoose";

const debitNoteItemSchema = new mongoose.Schema({
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Product",
    required: true
  },
  productCode: String,
  productName: String,
  HSNCode: String,
  quantity: {
    type: Number,
    required: true,
    min: 1
  },
  unitPrice: {
    type: Number,
    required: true,
    min: 0
  },
  gst: {
    type: Number,
    default: 0
  },
  gstAmount: {
    type: Number,
    default: 0
  },
  totalPrice: {
    type: Number,
    required: true
  },
  reason: {
    type: String,
    required: true
  }
});

const debitNoteSchema = new mongoose.Schema({
  debitNoteNumber: {
    type: String,
    required: true,
    unique: true
  },
  supplier: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Supplier",
    required: true
  },
  supplierName: String,
  supplierCode: String,
  supplierGSTIN: String,
  supplierAddress: String,
  supplierPhone: String,
  supplierEmail: String,

  // Reference to original supplier invoice
  supplierInvoice: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "SupplierInvoice",
    required: true
  },
  supplierInvoiceNumber: String,

  // Reference to GRN
  grn: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "GRN"
  },
  grnNumber: String,

  // Warehouse from which returned goods are deducted
  warehouse: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Warehouse"
  },
  warehouseName: String,

  debitNoteDate: {
    type: Date,
    required: true,
    default: Date.now
  },

  items: [debitNoteItemSchema],

  subtotal: {
    type: Number,
    required: true,
    default: 0
  },
  totalGst: {
    type: Number,
    default: 0
  },
  totalAmount: {
    type: Number,
    required: true
  },

  reason: {
    type: String,
    required: true
  },
  description: String,

  status: {
    type: String,
    enum: ["Draft", "Pending", "Approved", "Rejected", "Cancelled"],
    default: "Draft"
  },

  approvedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  },
  approvedAt: Date,

  rejectedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  },
  rejectedAt: Date,
  rejectionReason: String,

  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true
  },
  remarks: String,
  internalNotes: String
}, {
  timestamps: true
});

const computeDebitNoteAmounts = (doc) => {
  (doc.items || []).forEach(item => {
    const baseAmount = Number(item.quantity || 0) * Number(item.unitPrice || 0);
    const gstPct = Number(item.gst || 0);
    // unitPrice is MRP (GST-inclusive): extract embedded GST rather than adding on top
    item.gstAmount = gstPct > 0 ? baseAmount - baseAmount / (1 + gstPct / 100) : 0;
    item.totalPrice = baseAmount;
  });

  doc.subtotal = (doc.items || []).reduce((sum, item) => sum + (Number(item.quantity || 0) * Number(item.unitPrice || 0)), 0);
  doc.totalGst = (doc.items || []).reduce((sum, item) => sum + (item.gstAmount || 0), 0);
  doc.totalAmount = doc.subtotal;
};

// Pre-save middleware for calculations
debitNoteSchema.pre("save", function(next) {
  computeDebitNoteAmounts(this);
  next();
});

// Pre-validate middleware to ensure calculations are done
debitNoteSchema.pre("validate", function(next) {
  computeDebitNoteAmounts(this);
  next();
});

// Generate debit note number
debitNoteSchema.pre("save", async function(next) {
  if (!this.debitNoteNumber) {
    try {
      const year = new Date().getFullYear();
      const count = await this.constructor.countDocuments();
      this.debitNoteNumber = `DN-${year}-${String(count + 1).padStart(4, "0")}`;
    } catch (error) {
      console.error("Error generating debit note number:", error);
      // Fallback: generate based on timestamp
      this.debitNoteNumber = `DN-${Date.now()}`;
    }
  }
  next();
});

// Index for better query performance
debitNoteSchema.index({ supplier: 1 });
debitNoteSchema.index({ supplierInvoice: 1 });
debitNoteSchema.index({ debitNoteDate: -1 });
debitNoteSchema.index({ status: 1 });

// Export schema for multi-database support
export { debitNoteSchema };

export default mongoose.model("DebitNote", debitNoteSchema);
