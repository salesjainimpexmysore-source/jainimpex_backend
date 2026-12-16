import { debitNoteSchema } from "../models/DebitNote.js";
import { supplierInvoiceSchema } from "../models/SupplierInvoice.js";
import { supplierSchema } from "../models/Supplier.js";
import { productSchema } from "../models/Product.js";
import { grnSchema } from "../models/GRN.js";
import { warehouseSchema } from "../models/Warehouse.js";
import { supplierLedgerSchema } from "../models/SupplierLedger.js";
import StockMovementService from "../services/stockMovementService.js";
import { createDebitNoteEntry, reverseDebitNoteEntry } from "../services/accountingService.js";
import { assertPeriodOpen, handlePeriodLockError } from "../services/periodLockService.js";
import { generatePrefixedDocumentNumber } from "../utils/documentNumberService.js";
import { withPartyLedgerLock } from "../utils/ledgerLockService.js";
import mongoose from "mongoose";

const getModels = (dbConnection) => {
  return {
    DebitNote: dbConnection.models.DebitNote || dbConnection.model('DebitNote', debitNoteSchema),
    SupplierInvoice: dbConnection.models.SupplierInvoice || dbConnection.model('SupplierInvoice', supplierInvoiceSchema),
    Supplier: dbConnection.models.Supplier || dbConnection.model('Supplier', supplierSchema),
    Product: dbConnection.models.Product || dbConnection.model('Product', productSchema),
    GRN: dbConnection.models.GRN || dbConnection.model('GRN', grnSchema),
    Warehouse: dbConnection.models.Warehouse || dbConnection.model('Warehouse', warehouseSchema),
    SupplierLedger: dbConnection.models.SupplierLedger || dbConnection.model('SupplierLedger', supplierLedgerSchema)
  };
};

const normalizeDebitNoteItems = async ({
  dbConnection,
  supplierInvoice,
  items,
  excludeDebitNoteId = null,
  session = null
}) => {
  const { DebitNote } = getModels(dbConnection);
  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error("At least one debit note item is required");
    err.statusCode = 400;
    throw err;
  }

  const invoicedByProduct = new Map();
  for (const invItem of supplierInvoice.items || []) {
    const pid = String(invItem.product?._id || invItem.product || '');
    if (!pid) continue;
    const current = invoicedByProduct.get(pid) || {
      qty: 0,
      unitPrice: Number(invItem.unitPrice || 0),
      gst: Number(invItem.gst || 0),
      productCode: invItem.productCode || invItem.product?.productCode || '',
      productName: invItem.productName || invItem.product?.itemName || '',
      HSNCode: invItem.HSNCode || invItem.product?.HSNCode || '',
      warehouse: invItem.warehouse?._id || invItem.warehouse || null
    };
    current.qty += Number(invItem.quantity || 0);
    invoicedByProduct.set(pid, current);
  }

  const priorQuery = {
    supplierInvoice: supplierInvoice._id,
    status: { $nin: ["Cancelled", "Rejected"] }
  };
  if (excludeDebitNoteId) {
    priorQuery._id = { $ne: excludeDebitNoteId };
  }
  const priorNotesQuery = DebitNote.find(priorQuery).select("items").lean();
  if (session) priorNotesQuery.session(session);
  const priorNotes = await priorNotesQuery;

  const returnedByProduct = new Map();
  for (const dn of priorNotes) {
    for (const dnItem of dn.items || []) {
      const pid = String(dnItem.product?._id || dnItem.product || '');
      if (!pid) continue;
      returnedByProduct.set(pid, (returnedByProduct.get(pid) || 0) + Number(dnItem.quantity || 0));
    }
  }

  const requestedByProduct = new Map();
  const normalized = items.map((item) => {
    const pid = String(item.product?._id || item.product || item.productId || '');
    const invMeta = invoicedByProduct.get(pid);
    if (!pid || !invMeta) {
      const err = new Error(`Product ${item.productName || pid} is not part of Supplier Invoice ${supplierInvoice.invoiceNumber}`);
      err.statusCode = 400;
      throw err;
    }

    const qty = Number(item.quantity || 0);
    if (!Number.isFinite(qty) || qty <= 0) {
      const err = new Error(`Quantity must be greater than 0 for ${invMeta.productName || pid}`);
      err.statusCode = 400;
      throw err;
    }
    requestedByProduct.set(pid, (requestedByProduct.get(pid) || 0) + qty);

    const price = item.unitPrice != null && item.unitPrice !== ''
      ? Number(item.unitPrice)
      : invMeta.unitPrice;
    if (!Number.isFinite(price) || price < 0 || price > invMeta.unitPrice + 0.01) {
      const err = new Error(`Unit price for ${invMeta.productName || pid} cannot be negative or exceed invoiced price (${invMeta.unitPrice})`);
      err.statusCode = 400;
      throw err;
    }

    return {
      product: pid,
      productCode: item.productCode || invMeta.productCode,
      productName: item.productName || invMeta.productName,
      HSNCode: item.HSNCode || invMeta.HSNCode,
      quantity: qty,
      unitPrice: price,
      gst: invMeta.gst,
      reason: String(item.reason || '').trim() || 'Returned'
    };
  });

  for (const [pid, reqQty] of requestedByProduct.entries()) {
    const maxQty = invoicedByProduct.get(pid).qty;
    const alreadyReturned = returnedByProduct.get(pid) || 0;
    const remaining = Math.max(0, maxQty - alreadyReturned);
    if (reqQty > remaining) {
      const name = invoicedByProduct.get(pid).productName || pid;
      const err = new Error(
        `Return quantity (${reqQty}) exceeds remaining returnable quantity (${remaining}) for ${name}`
      );
      err.statusCode = 400;
      throw err;
    }
  }

  return normalized;
};

const resolveDebitNoteWarehouse = async (dbConnection, supplierInvoice, requestedWarehouseId, session = null) => {
  const { Warehouse } = getModels(dbConnection);
  const candidateId =
    requestedWarehouseId ||
    supplierInvoice.grn?.warehouseId?._id ||
    supplierInvoice.grn?.warehouseId ||
    supplierInvoice.items?.find((i) => i.warehouse)?.warehouse?._id ||
    supplierInvoice.items?.find((i) => i.warehouse)?.warehouse;

  if (!candidateId || !mongoose.Types.ObjectId.isValid(candidateId)) {
    const err = new Error("Warehouse is required for Debit Note stock deduction");
    err.statusCode = 400;
    throw err;
  }
  const whQuery = Warehouse.findById(candidateId).lean();
  if (session) whQuery.session(session);
  const wh = await whQuery;
  if (!wh) {
    const err = new Error("Selected warehouse not found");
    err.statusCode = 404;
    throw err;
  }
  return wh;
};

const applyDebitNoteApprovalEffects = async (debitNote, dbConnection, userId, { session }) => {
  const { SupplierLedger, Supplier } = getModels(dbConnection);
  const warehouseId = debitNote.warehouse?._id || debitNote.warehouse;
  if (!warehouseId) {
    const err = new Error("Debit note has no warehouse; cannot deduct returned stock");
    err.statusCode = 400;
    throw err;
  }

  const movements = (debitNote.items || []).map((item, index) => ({
    productId: item.product?._id || item.product,
    warehouseId,
    type: 'OUT',
    quantity: Number(item.quantity),
    referenceNo: debitNote.debitNoteNumber,
    referenceType: 'DEBIT_NOTE',
    operationKey: `DEBIT_NOTE:${debitNote._id}:RETURN:${index}`,
    movementRole: 'RETURN',
    date: debitNote.debitNoteDate || new Date(),
    remarks: `Debit Note ${debitNote.debitNoteNumber} - Purchase Return (${debitNote.reason})`,
    createdBy: userId
  }));

  if (movements.length > 0) {
    await StockMovementService.appendMovements(movements, {
      dbConnection,
      session,
      locksAcquired: true
    });
  }

  // Ledger: Credit supplier payable (reduces what we owe)
  const existingLedger = await SupplierLedger.findOne({
    debitNote: debitNote._id,
    transactionType: "Debit Note"
  }).session(session);

  if (!existingLedger) {
    const supplierId = debitNote.supplier?._id || debitNote.supplier;
    await withPartyLedgerLock(dbConnection, 'SUPPLIER', supplierId, async () => {
      const supplier = await Supplier.findById(supplierId).session(session).lean();
      const lastEntry = await SupplierLedger.findOne(
        { supplier: supplierId },
        {},
        { sort: { createdAt: -1 } }
      ).session(session);
      const prevBal = lastEntry ? lastEntry.runningBalance : 0;
      const amt = Number(debitNote.totalAmount || 0);

      const ledgerEntry = new SupplierLedger({
        supplier: supplierId,
        supplierName: supplier?.name || debitNote.supplierName,
        supplierCode: supplier?.code || debitNote.supplierCode,
        entryDate: debitNote.debitNoteDate || new Date(),
        transactionType: "Debit Note",
        invoice: debitNote.supplierInvoice,
        invoiceNumber: debitNote.supplierInvoiceNumber,
        debitNote: debitNote._id,
        debitNoteNumber: debitNote.debitNoteNumber,
        debitAmount: 0,
        creditAmount: amt,
        runningBalance: prevBal - amt,
        description: `Debit Note ${debitNote.debitNoteNumber} approved (${debitNote.reason})`,
        createdBy: userId
      });
      await ledgerEntry.save({ session });
    });
  }

  await createDebitNoteEntry(debitNote, dbConnection, userId, { session, throwOnError: true });
};

const reverseDebitNoteApprovalEffects = async (debitNote, dbConnection, userId, reason, { session }) => {
  const { SupplierLedger, Supplier } = getModels(dbConnection);
  const warehouseId = debitNote.warehouse?._id || debitNote.warehouse;

  if (warehouseId) {
    const reversals = (debitNote.items || []).map((item, index) => ({
      productId: item.product?._id || item.product,
      warehouseId,
      type: 'IN',
      quantity: Number(item.quantity),
      referenceNo: debitNote.debitNoteNumber,
      referenceType: 'DEBIT_NOTE',
      operationKey: `DEBIT_NOTE:${debitNote._id}:REVERSAL:${index}`,
      movementRole: 'REVERSAL',
      date: new Date(),
      remarks: `Debit Note ${debitNote.debitNoteNumber} Cancelled - Stock Restored`,
      createdBy: userId
    }));
    if (reversals.length > 0) {
      await StockMovementService.appendMovements(reversals, {
        dbConnection,
        session,
        locksAcquired: true
      });
    }
  }

  const origLedger = await SupplierLedger.findOne({
    debitNote: debitNote._id,
    transactionType: "Debit Note"
  }).session(session).lean();
  const revLedgerExists = await SupplierLedger.findOne({
    debitNote: debitNote._id,
    transactionType: "Adjustment",
    description: { $regex: /Cancelled/i }
  }).session(session).lean();

  if (origLedger && !revLedgerExists) {
    const amt = Number(origLedger.creditAmount || debitNote.totalAmount || 0);
    if (amt > 0) {
      const supplierId = debitNote.supplier?._id || debitNote.supplier;
      await withPartyLedgerLock(dbConnection, 'SUPPLIER', supplierId, async () => {
        const supplier = await Supplier.findById(supplierId).session(session).lean();
        const lastEntry = await SupplierLedger.findOne(
          { supplier: supplierId },
          {},
          { sort: { createdAt: -1 } }
        ).session(session);
        const prevBal = lastEntry ? lastEntry.runningBalance : 0;

        const reversalEntry = new SupplierLedger({
          supplier: supplierId,
          supplierName: supplier?.name || debitNote.supplierName,
          supplierCode: supplier?.code || debitNote.supplierCode,
          entryDate: new Date(),
          transactionType: "Adjustment",
          invoice: debitNote.supplierInvoice,
          invoiceNumber: debitNote.supplierInvoiceNumber,
          debitNote: debitNote._id,
          debitNoteNumber: debitNote.debitNoteNumber,
          debitAmount: amt,
          creditAmount: 0,
          runningBalance: prevBal + amt,
          description: `Debit Note ${debitNote.debitNoteNumber} Cancelled`,
          createdBy: userId
        });
        await reversalEntry.save({ session });
      });
    }
  }

  await reverseDebitNoteEntry(debitNote, dbConnection, userId, reason, { session, throwOnError: true });
};

// @desc    Get all debit notes
// @route   GET /api/debit-notes
// @access  Private
export const getDebitNotes = async (req, res) => {
  try {
    const { DebitNote } = getModels(req.dbConnection);
    const {
      page = 1,
      limit = 10,
      status,
      supplier,
      fromDate,
      toDate,
      search
    } = req.query;

    const query = {};

    if (status) {
      query.status = status;
    }

    if (supplier) {
      query.supplier = supplier;
    }

    if (fromDate || toDate) {
      query.debitNoteDate = {};
      if (fromDate) {
        query.debitNoteDate.$gte = new Date(fromDate);
      }
      if (toDate) {
        query.debitNoteDate.$lte = new Date(toDate);
      }
    }

    if (search) {
      query.$or = [
        { debitNoteNumber: { $regex: search, $options: "i" } },
        { supplierName: { $regex: search, $options: "i" } },
        { supplierInvoiceNumber: { $regex: search, $options: "i" } },
        { reason: { $regex: search, $options: "i" } }
      ];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    const [debitNotes, totalCount] = await Promise.all([
      DebitNote.find(query)
        .populate("supplier", "name code")
        .populate("supplierInvoice", "invoiceNumber")
        .populate("grn", "grnNo")
        .populate("items.product", "productCode itemName")
        .populate("createdBy", "name email")
        .sort({ debitNoteDate: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      DebitNote.countDocuments(query)
    ]);

    const totalPages = Math.ceil(totalCount / parseInt(limit));

    res.json({
      success: true,
      data: debitNotes,
      pagination: {
        currentPage: parseInt(page),
        totalPages: totalPages,
        totalRecords: totalCount,
        hasNextPage: parseInt(page) < totalPages,
        hasPrevPage: parseInt(page) > 1,
        limit: parseInt(limit)
      }
    });
  } catch (error) {
    console.error("Get Debit Notes Error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching debit notes",
      error: error.message
    });
  }
};

// @desc    Get single debit note
// @route   GET /api/debit-notes/:id
// @access  Private
export const getDebitNote = async (req, res) => {
  try {
    const { DebitNote } = getModels(req.dbConnection);
    const debitNote = await DebitNote.findById(req.params.id)
      .populate("supplier")
      .populate("supplierInvoice")
      .populate("grn")
      .populate("items.product")
      .populate("createdBy", "name email")
      .populate("approvedBy", "name email")
      .populate("rejectedBy", "name email");

    if (!debitNote) {
      return res.status(404).json({
        success: false,
        message: "Debit note not found"
      });
    }

    res.json({
      success: true,
      debitNote
    });
  } catch (error) {
    console.error("Get Debit Note Error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching debit note",
      error: error.message
    });
  }
};

// @desc    Create debit note
// @route   POST /api/debit-notes
// @access  Private
export const createDebitNote = async (req, res) => {
  const session = await req.dbConnection.startSession();
  let stockLease = null;
  try {
    const { DebitNote, Supplier, SupplierInvoice } = getModels(req.dbConnection);
    const {
      supplierId,
      supplierInvoiceId,
      warehouseId,
      items,
      reason,
      description,
      remarks,
      status = "Draft"
    } = req.body;

    if (!supplierId || !supplierInvoiceId || !items || !reason) {
      return res.status(400).json({
        success: false,
        message: "Missing required fields"
      });
    }

    if (!["Draft", "Pending", "Approved"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Initial status must be Draft, Pending, or Approved"
      });
    }

    await assertPeriodOpen(req.dbConnection, req.body.debitNoteDate || Date.now(), 'debit note');

    const supplier = await Supplier.findById(supplierId);
    if (!supplier) {
      return res.status(404).json({ success: false, message: "Supplier not found" });
    }

    const supplierInvoice = await SupplierInvoice.findById(supplierInvoiceId)
      .populate("grn")
      .populate("items.product");

    if (!supplierInvoice) {
      return res.status(404).json({ success: false, message: "Supplier invoice not found" });
    }
    if (!["Approved", "Paid"].includes(supplierInvoice.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot create Debit Note against a ${supplierInvoice.status} Supplier Invoice`
      });
    }

    const warehouse = await resolveDebitNoteWarehouse(req.dbConnection, supplierInvoice, warehouseId);
    const normalizedItems = await normalizeDebitNoteItems({
      dbConnection: req.dbConnection,
      supplierInvoice,
      items
    });

    if (status === "Approved") {
      stockLease = await StockMovementService.acquireStockLeases(
        req.dbConnection,
        normalizedItems.map((i) => StockMovementService.stockKey(i.product, warehouse._id))
      );
    }

    const currentYear = new Date().getFullYear();
    const debitNoteNumber = await generatePrefixedDocumentNumber(req.dbConnection, {
      counterId: `debit-note-${currentYear}`,
      Model: DebitNote,
      field: 'debitNoteNumber',
      prefix: `DN-${currentYear}-`,
      padLength: 4,
    });

    await session.startTransaction();

    const debitNote = new DebitNote({
      debitNoteNumber,
      supplier: supplierId,
      supplierName: supplier.name,
      supplierCode: supplier.code,
      supplierGSTIN: supplier.gstin || "",
      supplierAddress: supplier.address,
      supplierPhone: supplier.phone,
      supplierEmail: supplier.email,
      supplierInvoice: supplierInvoiceId,
      supplierInvoiceNumber: supplierInvoice.invoiceNumber,
      grn: supplierInvoice.grn?._id,
      grnNumber: supplierInvoice.grn?.grnNo,
      warehouse: warehouse._id,
      warehouseName: warehouse.name,
      debitNoteDate: req.body.debitNoteDate || Date.now(),
      items: normalizedItems,
      reason,
      description,
      remarks,
      status,
      approvedBy: status === "Approved" ? req.user._id : undefined,
      approvedAt: status === "Approved" ? new Date() : undefined,
      createdBy: req.user._id
    });

    await debitNote.save({ session });

    if (status === "Approved") {
      await StockMovementService.acquireStockLocks(
        req.dbConnection,
        normalizedItems.map((i) => StockMovementService.stockKey(i.product, warehouse._id)),
        session
      );
      await applyDebitNoteApprovalEffects(debitNote, req.dbConnection, req.user._id, { session });
    }

    await session.commitTransaction();

    if (status === "Approved") {
      try {
        const StockArrivalService = (await import("../services/stockArrivalService.js")).default;
        await StockArrivalService.refreshStockKeys(
          normalizedItems.map((i) => ({ productId: i.product, warehouseId: warehouse._id })),
          req.dbConnection
        );
      } catch (refreshError) {
        console.error("DebitNote stock queue refresh failed:", refreshError.message);
      }
    }

    const populatedDebitNote = await DebitNote.findById(debitNote._id)
      .populate("supplier")
      .populate("supplierInvoice")
      .populate("grn")
      .populate("warehouse", "name")
      .populate("items.product")
      .populate("createdBy", "name email");

    res.status(201).json({
      success: true,
      message: "Debit note created successfully",
      debitNote: populatedDebitNote
    });
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    if (handlePeriodLockError(error, res)) return;
    console.error("Create Debit Note Error:", error);
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    }
    if (error.code === 11000) {
      return res.status(400).json({ success: false, message: "Debit note number already exists" });
    }
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({ success: false, message: "Validation error", errors: messages });
    }
    res.status(500).json({ success: false, message: "Error creating debit note", error: error.message });
  } finally {
    if (stockLease) {
      try {
        await StockMovementService.releaseStockLeases(req.dbConnection, stockLease);
      } catch (e) { console.error("Failed to release DebitNote lease:", e.message); }
    }
    session.endSession();
  }
};

// @desc    Update debit note
// @route   PUT /api/debit-notes/:id
// @access  Private
export const updateDebitNote = async (req, res) => {
  try {
    const { DebitNote, SupplierInvoice } = getModels(req.dbConnection);
    const { id } = req.params;

    const debitNote = await DebitNote.findById(id);
    if (!debitNote) {
      return res.status(404).json({ success: false, message: "Debit note not found" });
    }

    if (!["Draft", "Pending"].includes(debitNote.status)) {
      return res.status(400).json({ success: false, message: "Can only edit draft or pending debit notes" });
    }

    await assertPeriodOpen(req.dbConnection, req.body.debitNoteDate || debitNote.debitNoteDate || Date.now(), 'debit note edit');

    const supplierInvoice = await SupplierInvoice.findById(debitNote.supplierInvoice)
      .populate("grn")
      .populate("items.product");
    if (!supplierInvoice) {
      return res.status(404).json({ success: false, message: "Linked supplier invoice not found" });
    }

    if (req.body.warehouseId || !debitNote.warehouse) {
      const warehouse = await resolveDebitNoteWarehouse(req.dbConnection, supplierInvoice, req.body.warehouseId);
      debitNote.warehouse = warehouse._id;
      debitNote.warehouseName = warehouse.name;
    }

    if (Array.isArray(req.body.items)) {
      debitNote.items = await normalizeDebitNoteItems({
        dbConnection: req.dbConnection,
        supplierInvoice,
        items: req.body.items,
        excludeDebitNoteId: debitNote._id
      });
    }

    if (req.body.reason !== undefined) debitNote.reason = req.body.reason;
    if (req.body.description !== undefined) debitNote.description = req.body.description;
    if (req.body.remarks !== undefined) debitNote.remarks = req.body.remarks;
    if (req.body.debitNoteDate) debitNote.debitNoteDate = req.body.debitNoteDate;
    if (req.body.status && ["Draft", "Pending"].includes(req.body.status)) {
      debitNote.status = req.body.status;
    }

    await debitNote.save();

    const updatedDebitNote = await DebitNote.findById(id)
      .populate("supplier")
      .populate("supplierInvoice")
      .populate("grn")
      .populate("warehouse", "name")
      .populate("items.product")
      .populate("createdBy", "name email");

    res.json({
      success: true,
      message: "Debit note updated successfully",
      debitNote: updatedDebitNote
    });
  } catch (error) {
    if (handlePeriodLockError(error, res)) return;
    console.error("Update Debit Note Error:", error);
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({ success: false, message: "Validation error", errors: messages });
    }
    res.status(500).json({ success: false, message: "Error updating debit note", error: error.message });
  }
};

// @desc    Update debit note status
// @route   PATCH /api/debit-notes/:id/status
// @access  Private
export const updateDebitNoteStatus = async (req, res) => {
  const session = await req.dbConnection.startSession();
  let stockLease = null;
  try {
    const { DebitNote, SupplierInvoice } = getModels(req.dbConnection);
    const { id } = req.params;
    const { status, rejectionReason } = req.body;

    const preview = await DebitNote.findById(id).lean();
    if (!preview) {
      return res.status(404).json({ success: false, message: "Debit note not found" });
    }

    const validTransitions = {
      Draft: ["Pending", "Approved", "Rejected", "Cancelled"],
      Pending: ["Approved", "Rejected", "Cancelled"],
      Approved: ["Cancelled"],
      Rejected: [],
      Cancelled: []
    };
    if (!validTransitions[preview.status]?.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change debit note status from ${preview.status} to ${status}`
      });
    }

    await assertPeriodOpen(req.dbConnection, preview.debitNoteDate || Date.now(), 'debit note status update');

    const touchesStock = status === "Approved" || (preview.status === "Approved" && status === "Cancelled");
    if (touchesStock && preview.warehouse) {
      stockLease = await StockMovementService.acquireStockLeases(
        req.dbConnection,
        (preview.items || []).map((i) => StockMovementService.stockKey(i.product, preview.warehouse))
      );
    }

    await session.startTransaction();

    const debitNote = await DebitNote.findById(id).session(session);
    if (!debitNote || !validTransitions[debitNote.status]?.includes(status)) {
      await session.abortTransaction();
      return res.status(409).json({ success: false, message: "Debit note status changed concurrently" });
    }

    const previousStatus = debitNote.status;
    debitNote.status = status;

    if (status === "Approved") {
      const supplierInvoice = await SupplierInvoice.findById(debitNote.supplierInvoice)
        .populate("grn")
        .populate("items.product")
        .session(session);
      if (!supplierInvoice) {
        await session.abortTransaction();
        return res.status(404).json({ success: false, message: "Linked supplier invoice not found" });
      }
      if (!debitNote.warehouse) {
        const warehouse = await resolveDebitNoteWarehouse(req.dbConnection, supplierInvoice, null, session);
        debitNote.warehouse = warehouse._id;
        debitNote.warehouseName = warehouse.name;
      }
      // Re-validate item caps against current concurrent debit notes
      await normalizeDebitNoteItems({
        dbConnection: req.dbConnection,
        supplierInvoice,
        items: debitNote.items,
        excludeDebitNoteId: debitNote._id,
        session
      });
      debitNote.approvedBy = req.user._id;
      debitNote.approvedAt = new Date();
      await debitNote.save({ session });

      await StockMovementService.acquireStockLocks(
        req.dbConnection,
        (debitNote.items || []).map((i) => StockMovementService.stockKey(i.product, debitNote.warehouse)),
        session
      );
      await applyDebitNoteApprovalEffects(debitNote, req.dbConnection, req.user._id, { session });
    } else if (status === "Rejected") {
      debitNote.rejectedBy = req.user._id;
      debitNote.rejectedAt = new Date();
      debitNote.rejectionReason = rejectionReason;
      await debitNote.save({ session });
    } else if (status === "Cancelled" && previousStatus === "Approved") {
      await debitNote.save({ session });
      if (debitNote.warehouse) {
        await StockMovementService.acquireStockLocks(
          req.dbConnection,
          (debitNote.items || []).map((i) => StockMovementService.stockKey(i.product, debitNote.warehouse)),
          session
        );
      }
      await reverseDebitNoteApprovalEffects(
        debitNote,
        req.dbConnection,
        req.user._id,
        rejectionReason || "Debit note cancelled",
        { session }
      );
    } else {
      await debitNote.save({ session });
    }

    await session.commitTransaction();

    if (touchesStock && debitNote.warehouse) {
      try {
        const StockArrivalService = (await import("../services/stockArrivalService.js")).default;
        await StockArrivalService.refreshStockKeys(
          (debitNote.items || []).map((i) => ({ productId: i.product, warehouseId: debitNote.warehouse })),
          req.dbConnection
        );
      } catch (refreshError) {
        console.error("DebitNote queue refresh failed:", refreshError.message);
      }
    }

    const updatedDebitNote = await DebitNote.findById(id)
      .populate("supplier")
      .populate("supplierInvoice")
      .populate("grn")
      .populate("warehouse", "name")
      .populate("items.product")
      .populate("createdBy", "name email")
      .populate("approvedBy", "name email")
      .populate("rejectedBy", "name email");

    res.json({
      success: true,
      message: `Debit note ${status.toLowerCase()} successfully`,
      debitNote: updatedDebitNote
    });
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    if (handlePeriodLockError(error, res)) return;
    console.error("Update Debit Note Status Error:", error);
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    }
    res.status(500).json({ success: false, message: "Error updating debit note status", error: error.message });
  } finally {
    if (stockLease) {
      try {
        await StockMovementService.releaseStockLeases(req.dbConnection, stockLease);
      } catch (e) { console.error("Failed to release DebitNote lease:", e.message); }
    }
    session.endSession();
  }
};

// @desc    Delete debit note
// @route   DELETE /api/debit-notes/:id
// @access  Private
export const deleteDebitNote = async (req, res) => {
  try {
    const { DebitNote } = getModels(req.dbConnection);
    const debitNote = await DebitNote.findById(req.params.id);
    if (!debitNote) {
      return res.status(404).json({ success: false, message: "Debit note not found" });
    }

    if (debitNote.status !== "Draft") {
      return res.status(400).json({ success: false, message: "Can only delete draft debit notes" });
    }

    await assertPeriodOpen(req.dbConnection, debitNote.debitNoteDate || Date.now(), 'debit note deletion');
    await DebitNote.findByIdAndDelete(req.params.id);

    res.json({ success: true, message: "Debit note deleted successfully" });
  } catch (error) {
    if (handlePeriodLockError(error, res)) return;
    console.error("Delete Debit Note Error:", error);
    res.status(500).json({ success: false, message: "Error deleting debit note", error: error.message });
  }
};

// @desc    Get debit note statistics
// @route   GET /api/debit-notes/stats/summary
// @access  Private
export const getDebitNoteStats = async (req, res) => {
  try {
    const { DebitNote } = getModels(req.dbConnection);
    const { fromDate, toDate, supplier } = req.query;
    
    const query = {};
    
    if (fromDate || toDate) {
      query.debitNoteDate = {};
      if (fromDate) {
        query.debitNoteDate.$gte = new Date(fromDate);
      }
      if (toDate) {
        query.debitNoteDate.$lte = new Date(toDate);
      }
    }
    
    if (supplier) {
      query.supplier = supplier;
    }

    console.log("Getting debit note stats with query:", query);

    const [
      totalDebitNotes,
      draftDebitNotes,
      pendingDebitNotes,
      approvedDebitNotes,
      rejectedDebitNotes,
      totalAmount
    ] = await Promise.all([
      DebitNote.countDocuments(query),
      DebitNote.countDocuments({ ...query, status: "Draft" }),
      DebitNote.countDocuments({ ...query, status: "Pending" }),
      DebitNote.countDocuments({ ...query, status: "Approved" }),
      DebitNote.countDocuments({ ...query, status: "Rejected" }),
      DebitNote.aggregate([
        { $match: query },
        { $group: { _id: null, total: { $sum: "$totalAmount" } } }
      ])
    ]);

    const stats = {
      totalDebitNotes,
      draftDebitNotes,
      pendingDebitNotes,
      approvedDebitNotes,
      rejectedDebitNotes,
      totalAmount: totalAmount[0]?.total || 0
    };

    console.log("Debit note stats:", stats);

    res.json({
      success: true,
      stats
    });
  } catch (error) {
    console.error("Get Debit Note Stats Error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching debit note statistics",
      error: error.message
    });
  }
};

// @desc    Get available supplier invoices for debit note creation
// @route   GET /api/debit-notes/available-invoices
// @access  Private
export const getAvailableSupplierInvoices = async (req, res) => {
  try {
    const { SupplierInvoice, DebitNote } = getModels(req.dbConnection);
    const { supplier, excludeDebitNoteId } = req.query;
    
    const query = { 
      status: { $in: ["Approved", "Paid"] }
    };
    
    if (supplier) {
      query.supplier = supplier;
    }

    const invoices = await SupplierInvoice.find(query)
      .populate("supplier", "name code")
      .populate("grn", "grnNo warehouseId")
      .populate("items.product", "productCode itemName")
      .sort({ invoiceDate: -1 })
      .lean();

    // Compute remaining returnable quantities across active (non-cancelled, non-rejected) debit notes
    const availableInvoices = [];
    for (const invoice of invoices) {
      const priorQuery = {
        supplierInvoice: invoice._id,
        status: { $nin: ["Cancelled", "Rejected"] }
      };
      if (excludeDebitNoteId) {
        priorQuery._id = { $ne: excludeDebitNoteId };
      }
      const existingNotes = await DebitNote.find(priorQuery).select("items").lean();
      const returnedByPid = new Map();
      for (const dn of existingNotes) {
        for (const dnItem of dn.items || []) {
          const pid = String(dnItem.product?._id || dnItem.product || '');
          returnedByPid.set(pid, (returnedByPid.get(pid) || 0) + Number(dnItem.quantity || 0));
        }
      }

      const itemsWithRemaining = (invoice.items || []).map((it) => {
        const pid = String(it.product?._id || it.product || '');
        const maxQty = Math.max(0, Number(it.quantity || 0) - (returnedByPid.get(pid) || 0));
        return { ...it, remainingReturnableQuantity: maxQty };
      });
      const hasReturnable = itemsWithRemaining.some((it) => it.remainingReturnableQuantity > 0);
      if (hasReturnable) {
        availableInvoices.push({ ...invoice, items: itemsWithRemaining });
      }
    }

    res.json({
      success: true,
      invoices: availableInvoices
    });
  } catch (error) {
    console.error("Get Available Supplier Invoices Error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching available supplier invoices",
      error: error.message
    });
  }
};
