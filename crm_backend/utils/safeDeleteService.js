import { deletedRecordSchema } from "../models/DeletedRecord.js";

export const getDeletedRecordModel = (dbConnection) => {
  return (
    dbConnection.models.DeletedRecord ||
    dbConnection.model("DeletedRecord", deletedRecordSchema)
  );
};

const toPlain = (doc) => {
  if (!doc) return null;
  return typeof doc.toObject === "function" ? doc.toObject({ depopulate: true }) : { ...doc };
};

/**
 * Snapshot a document (and optional cascade children) into DeletedRecord BEFORE removing it.
 * Preserves original _id so 1-click restore reconnects all historical references.
 */
export const archiveBeforeDelete = async ({
  dbConnection,
  entityType,
  collectionName,
  doc,
  label = "",
  code = "",
  relatedDocuments = [],
  user = null,
  reason = "",
}) => {
  if (!dbConnection || !doc) return null;
  const DeletedRecord = getDeletedRecordModel(dbConnection);
  const plainDoc = toPlain(doc);

  const normalizedRelated = (relatedDocuments || [])
    .filter((r) => r && r.doc)
    .map((r) => {
      const plainRel = toPlain(r.doc);
      return {
        entityType: r.entityType,
        collectionName: r.collectionName,
        entityId: plainRel._id,
        document: plainRel,
      };
    });

  return DeletedRecord.create({
    entityType,
    collectionName,
    entityId: plainDoc._id,
    label: label || plainDoc.itemName || plainDoc.name || plainDoc.discountName || String(plainDoc._id),
    code: code || plainDoc.productCode || plainDoc.code || "",
    document: plainDoc,
    relatedDocuments: normalizedRelated,
    deletedBy: user?._id || null,
    deletedByName: user?.name || user?.username || "Unknown",
    deleteReason: reason || "",
    deletedAt: new Date(),
    status: "deleted",
  });
};

/**
 * Restore an archived DeletedRecord back into its original MongoDB collection(s).
 */
export const restoreArchivedRecord = async ({ dbConnection, recordId, user = null }) => {
  const DeletedRecord = getDeletedRecordModel(dbConnection);
  const record = await DeletedRecord.findById(recordId);
  if (!record) {
    const err = new Error("Deleted record not found");
    err.statusCode = 404;
    throw err;
  }
  if (record.status === "restored") {
    const err = new Error("This record has already been restored");
    err.statusCode = 400;
    throw err;
  }

  const db = dbConnection.db;
  const mainCol = db.collection(record.collectionName);
  const existing = await mainCol.findOne({ _id: record.document._id });
  if (!existing) {
    await mainCol.insertOne(record.document);
  }

  // Restore any cascade-deleted children too
  let restoredRelatedCount = 0;
  for (const rel of record.relatedDocuments || []) {
    const relCol = db.collection(rel.collectionName);
    const relExists = await relCol.findOne({ _id: rel.document._id });
    if (!relExists) {
      await relCol.insertOne(rel.document);
      restoredRelatedCount += 1;
    }
  }

  record.status = "restored";
  record.restoredAt = new Date();
  record.restoredBy = user?._id || null;
  record.restoredByName = user?.name || user?.username || "Super Admin";
  await record.save();

  return { record, restoredRelatedCount };
};
