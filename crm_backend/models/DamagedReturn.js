import mongoose from "mongoose";

const damagedReturnSchema = new mongoose.Schema({
  creditNote: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "CreditNote",
    required: true
  },
  creditNoteNumber: {
    type: String,
    required: true,
    trim: true
  },
  returnMode: {
    type: String,
    enum: ["invoice", "manual"],
    default: "invoice"
  },
  originalInvoiceNumber: {
    type: String,
    default: null
  },
  dealer: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Dealer",
    required: true
  },
  dealerName: String,
  dealerCode: String,
  warehouse: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Warehouse"
  },
  warehouseName: String,
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Product",
    required: true
  },
  productName: String,
  productCode: String,
  quantity: {
    type: Number,
    required: true,
    min: 1
  },
  unitPrice: {
    type: Number,
    default: 0,
    min: 0
  },
  totalValue: {
    type: Number,
    default: 0,
    min: 0
  },
  reason: {
    type: String,
    default: ""
  },
  returnDate: {
    type: Date,
    default: Date.now
  },
  status: {
    type: String,
    enum: ["Pending Action", "Claimed from Supplier", "Scrapped", "Cancelled"],
    default: "Pending Action"
  },
  supplierClaimRef: {
    type: String,
    default: "",
    trim: true
  },
  resolutionNotes: {
    type: String,
    default: "",
    trim: true
  },
  resolvedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null
  },
  resolvedAt: {
    type: Date,
    default: null
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  }
}, {
  timestamps: true
});

damagedReturnSchema.index({ creditNote: 1, product: 1 });
damagedReturnSchema.index({ status: 1, returnDate: -1 });

export { damagedReturnSchema };
export default mongoose.model("DamagedReturn", damagedReturnSchema);
