import mongoose from "mongoose";

const deletedRecordSchema = new mongoose.Schema(
  {
    entityType: {
      type: String,
      required: true,
      index: true,
      // e.g. 'Product', 'Brand', 'Category', 'Subcategory', 'ExtendedSubcategory',
      // 'DiscountMapping', 'PurchaseDiscountMapping', 'Dealer', 'Supplier', 'Warehouse', 'AccountMaster'
    },
    collectionName: {
      type: String,
      required: true,
    },
    entityId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      index: true,
    },
    label: {
      type: String,
      default: "",
    },
    code: {
      type: String,
      default: "",
    },
    document: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    // For cascade deletes (e.g. Brand -> Categories -> Subcategories -> ExtendedSubcategories)
    relatedDocuments: [
      {
        entityType: { type: String, required: true },
        collectionName: { type: String, required: true },
        entityId: { type: mongoose.Schema.Types.ObjectId, required: true },
        document: { type: mongoose.Schema.Types.Mixed, required: true },
      },
    ],
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    deletedByName: {
      type: String,
      default: "System",
    },
    deleteReason: {
      type: String,
      default: "",
    },
    deletedAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    status: {
      type: String,
      enum: ["deleted", "restored"],
      default: "deleted",
      index: true,
    },
    restoredAt: {
      type: Date,
      default: null,
    },
    restoredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    restoredByName: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

deletedRecordSchema.index({ status: 1, deletedAt: -1 });
deletedRecordSchema.index({ entityType: 1, status: 1, deletedAt: -1 });

const DeletedRecord = mongoose.model("DeletedRecord", deletedRecordSchema);

export { deletedRecordSchema };
export default DeletedRecord;
