import { voucherSchema } from '../models/Voucher.js';
import { bankAccountSchema } from '../models/BankAccount.js';
import { cashAccountSchema } from '../models/CashAccount.js';
import { dealerInvoiceSchema } from '../models/DealerInvoice.js';
import { dealerLedgerSchema } from '../models/DealerLedger.js';
import { supplierLedgerSchema } from '../models/SupplierLedger.js';
import { supplierInvoiceSchema } from '../models/SupplierInvoice.js';
import { paymentAllocationSchema } from '../models/PaymentAllocation.js';
import { generateVoucherNumber, getFinancialYear } from '../services/voucherNumberService.js';
import { assertPeriodOpen, handlePeriodLockError } from '../services/periodLockService.js';
import { postDealerReceipt, reverseDealerReceipt } from '../services/dealerReceiptService.js';
import { reversePaymentAllocationById } from './paymentAllocationController.js';
import { withPartyLedgerLock } from '../utils/ledgerLockService.js';
import { recordCancel, recordUpdate } from '../services/auditTrailService.js';
import { archiveBeforeDelete } from '../utils/safeDeleteService.js';
import { 
  splitCashPayment, 
  requiresCashSplitting, 
  getSplitPreview,
  getDetailedSplitPreview,
  findAvailableCashDates,
  validateCashTransaction 
} from '../services/cashSplittingService.js';

// Helper function to get models for the current company database
const getModels = (dbConnection) => {
  return {
    Voucher: dbConnection.models.Voucher || 
             dbConnection.model('Voucher', voucherSchema),
    BankAccount: dbConnection.models.BankAccount || 
                 dbConnection.model('BankAccount', bankAccountSchema),
    CashAccount: dbConnection.models.CashAccount || 
                 dbConnection.model('CashAccount', cashAccountSchema),
    DealerInvoice: dbConnection.models.DealerInvoice || 
                   dbConnection.model('DealerInvoice', dealerInvoiceSchema),
    DealerLedger: dbConnection.models.DealerLedger || 
                  dbConnection.model('DealerLedger', dealerLedgerSchema),
    SupplierLedger: dbConnection.models.SupplierLedger || 
                  dbConnection.model('SupplierLedger', supplierLedgerSchema),
    SupplierInvoice: dbConnection.models.SupplierInvoice || 
                   dbConnection.model('SupplierInvoice', supplierInvoiceSchema),
    PaymentAllocation: dbConnection.models.PaymentAllocation || 
                       dbConnection.model('PaymentAllocation', paymentAllocationSchema)
  };
};

/**
 * Create Receipt Voucher
 * POST /api/vouchers/receipt
 */
export const createReceiptVoucher = async (req, res) => {
  try {
    const { Voucher, BankAccount, CashAccount, DealerInvoice, DealerLedger, PaymentAllocation } = getModels(req.dbConnection);
    
    console.log('=== CREATE RECEIPT VOUCHER ===');
    console.log('Request body:', JSON.stringify(req.body, null, 2));
    console.log('User:', req.user ? req.user._id : 'NO USER');
    
    const {
      voucherDate,
      partyType,
      partyId,
      partyName,
      transactionMode,
      bankAccount,
      chequeNumber,
      chequeDate,
      upiTransactionId,
      referenceNumber,
      totalAmount,
      allocationType,
      allocations,
      narration,
      notes,
      confirmSplit,
      splitFrequency,
      splitDirection,
      checkDuplicates
    } = req.body;
    
    // Validate authentication
    if (!req.user || !req.user._id) {
      console.error('Authentication error: req.user is missing');
      return res.status(401).json({
        success: false,
        message: 'Authentication required. Please log in again.'
      });
    }
    
    // Validate required fields
    if (!voucherDate || !partyType || !transactionMode || !totalAmount) {
      console.error('Validation error: Missing required fields');
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: voucherDate, partyType, transactionMode, totalAmount'
      });
    }
    
    // Validate amount
    const normalizedTotalAmount = Number(totalAmount);
    if (!Number.isFinite(normalizedTotalAmount) || normalizedTotalAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Amount must be greater than zero'
      });
    }

    // Invoice allocations must use the canonical allocation endpoint after voucher creation.
    if (allocations !== undefined
      && (!Array.isArray(allocations) || allocations.length > 0)) {
      return res.status(400).json({
        success: false,
        message: 'Create the voucher first, then allocate it through Payment Allocations'
      });
    }

    // Block posting into a closed financial year
    await assertPeriodOpen(req.dbConnection, voucherDate, 'receipt voucher');
    
    // Validate cash transaction
    const validation = validateCashTransaction(totalAmount, transactionMode);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: validation.message
      });
    }
    
    // Check if cash splitting is required
    const needsSplitting = requiresCashSplitting(transactionMode, totalAmount);
    
    if (needsSplitting && !confirmSplit) {
      // Return split preview for user confirmation
      const splitPreview = getSplitPreview(totalAmount, new Date(voucherDate), {
        frequency: splitFrequency || 1,
        direction: splitDirection || 'backward',
        skipWeekends: false
      });
      
      return res.status(200).json({
        success: true,
        requiresSplitting: true,
        splitPreview,
        message: validation.message,
        daysRequired: validation.daysRequired
      });
    }

    // Dealer receipts use the canonical atomic posting service. Other party
    // types retain their existing voucher path until supplier posting is
    // consolidated separately.
    if (partyType === 'Dealer') {
      if (!partyId) {
        return res.status(400).json({ success: false, message: 'Dealer is required for a dealer receipt' });
      }
      const sourceId = req.get?.('Idempotency-Key') || req.body.idempotencyKey;
      if (!sourceId || !/^[A-Za-z0-9._:-]{16,100}$/.test(String(sourceId))) {
        return res.status(400).json({
          success: false,
          message: 'A stable Idempotency-Key of 16-100 letters, numbers, dots, colons, underscores, or hyphens is required',
        });
      }
      let splitEntries;
      if (needsSplitting) {
        const parsedFrequency = Math.max(1, parseInt(splitFrequency, 10) || 1);
        const parsedDirection = splitDirection || 'backward';
        if (checkDuplicates !== false) {
          const totalSplits = Math.ceil(normalizedTotalAmount / 10000);
          const availableDates = await findAvailableCashDates(
            new Date(voucherDate),
            totalSplits,
            parsedFrequency,
            parsedDirection,
            req.dbConnection,
            { partyType, partyId, partyName }
          );
          if (availableDates.length < totalSplits) {
            return res.status(400).json({
              success: false,
              message: `Could not find ${totalSplits} available dates. Only ${availableDates.length} dates available. Please choose different dates or frequency.`
            });
          }
          let remaining = normalizedTotalAmount;
          splitEntries = availableDates.map((date, idx) => {
            const amount = Math.min(remaining, 10000);
            remaining -= amount;
            return { date, amount, sequence: idx + 1, total: totalSplits };
          });
        } else {
          splitEntries = getSplitPreview(normalizedTotalAmount, new Date(voucherDate), {
            frequency: parsedFrequency,
            direction: parsedDirection,
            skipWeekends: false
          });
        }
      } else {
        splitEntries = [{ date: new Date(voucherDate), amount: normalizedTotalAmount, sequence: 1, total: 1 }];
      }

      const tenders = splitEntries.map((split, idx) => ({
        mode: transactionMode,
        amount: split.amount,
        date: split.date,
        bankAccountId: bankAccount || null,
        chequeNumber,
        chequeDate,
        chequeBank: req.body.chequeBank || 'Not Provided',
        upiTransactionId,
        referenceNumber,
        narration: needsSplitting
          ? `${narration || ''} [Auto-split ${idx + 1}/${splitEntries.length}]`.trim()
          : narration,
        isCashSplit: needsSplitting,
        splitSequence: needsSplitting ? idx + 1 : null,
        totalSplits: needsSplitting ? splitEntries.length : null,
        originalAmount: needsSplitting ? normalizedTotalAmount : null,
        splitDirection: needsSplitting ? (splitDirection || 'backward') : null,
        splitFrequency: needsSplitting ? Math.max(1, parseInt(splitFrequency, 10) || 1) : null,
        splitReason: needsSplitting
          ? `Cash limit compliance (₹10,000/day) - Split ${idx + 1} of ${splitEntries.length} [${splitDirection || 'backward'}, ${Math.max(1, parseInt(splitFrequency, 10) || 1)}-day interval]`
          : null,
      }));
      const result = await postDealerReceipt({
        dbConnection: req.dbConnection,
        dealerId: partyId,
        receiptDate: voucherDate,
        sourceType: 'ManualVoucher',
        sourceId,
        tenders,
        actorId: req.user._id,
        narration,
        notes
      });
      return res.status(result.replayed ? 200 : 201).json({
        success: true,
        replayed: result.replayed,
        message: result.replayed
          ? 'Receipt voucher already posted; returning the original result'
          : needsSplitting
            ? `Receipt voucher created with ${result.vouchers.length} splits for cash compliance`
            : 'Receipt voucher created successfully',
        vouchers: result.vouchers,
        splitInfo: needsSplitting ? {
          totalSplits: result.vouchers.length,
          splits: result.vouchers.map((voucher) => ({
            voucherNumber: voucher.voucherNumber,
            date: voucher.voucherDate,
            amount: voucher.totalAmount
          }))
        } : null
      });
    }
    
    // Validate party selection for Supplier receipts (Dealer is validated in canonical block above)
    if (partyType === 'Supplier' && !partyId) {
      return res.status(400).json({
        success: false,
        message: 'Please select a valid Supplier from the dropdown list (or choose Party Type "Other" for Suspense).'
      });
    }

    // Prepare voucher data
    const voucherData = {
      voucherType: 'Receipt',
      voucherDate: new Date(voucherDate),
      financialYear: getFinancialYear(new Date(voucherDate)),
      partyType,
      partyId: partyId || null, // Convert empty string to null
      partyName,
      transactionMode,
      bankAccount: bankAccount || null, // Convert empty string to null
      chequeNumber,
      chequeDate: chequeDate ? new Date(chequeDate) : null,
      chequeStatus: chequeNumber ? 'Pending' : null,
      upiTransactionId,
      referenceNumber,
      totalAmount,
      allocationType: allocationType || 'OnAccount',
      allocations: allocations || [],
      narration,
      notes,
      status: 'Posted',
      createdBy: req.user._id
    };
    
    // Get bank account name if bank account is provided
    if (bankAccount) {
      try {
        const bankAcc = await BankAccount.findById(bankAccount);
        voucherData.bankAccountName = bankAcc?.accountName || null;
      } catch (err) {
        console.error('Error fetching bank account:', err);
        voucherData.bankAccountName = null;
      }
    } else {
      voucherData.bankAccountName = null;
    }
    
    // Calculate allocated amount
    if (allocations && allocations.length > 0) {
      voucherData.allocatedAmount = allocations.reduce((sum, alloc) => sum + alloc.allocatedAmount, 0);
    }
    
    let createdVouchers = [];
    
    // Handle cash splitting
    if (needsSplitting) {
      try {
        const splits = await splitCashPayment(voucherData, totalAmount, new Date(voucherDate), {
          frequency: splitFrequency || 1,
          direction: splitDirection || 'backward',
          checkDuplicates: checkDuplicates !== false,
          dbConnection: req.dbConnection
        });
        
        // Create all split vouchers
        for (const splitData of splits) {
          const voucher = new Voucher(splitData);
          await voucher.save();
          createdVouchers.push(voucher);
          
          // Update account balance for each split
          await updateAccountBalance('Receipt', splitData.transactionMode, splitData.bankAccount, splitData.totalAmount, req.dbConnection);
        }
        
        // Set parent voucher ID for child splits
        if (createdVouchers.length > 1) {
          const parentId = createdVouchers[0]._id;
          for (let i = 1; i < createdVouchers.length; i++) {
            createdVouchers[i].parentVoucherId = parentId;
            await createdVouchers[i].save();
          }
        }
      } catch (splitError) {
        console.error('Error in cash splitting:', splitError);
        throw new Error(`Cash splitting failed: ${splitError.message}`);
      }
    } else {
      // Create single voucher
      try {
        voucherData.voucherNumber = await generateVoucherNumber('Receipt', new Date(voucherDate), req.dbConnection);
        console.log('Generated voucher number:', voucherData.voucherNumber);
      } catch (genError) {
        console.error('Error generating voucher number:', genError);
        throw new Error(`Voucher number generation failed: ${genError.message}`);
      }
      
      try {
        const voucher = new Voucher(voucherData);
        await voucher.save();
        createdVouchers.push(voucher);
        console.log('Voucher saved successfully:', voucher.voucherNumber);
      } catch (saveError) {
        console.error('Error saving voucher:', saveError);
        throw new Error(`Voucher save failed: ${saveError.message}`);
      }
      
      // Update account balance
      try {
        await updateAccountBalance('Receipt', voucherData.transactionMode, voucherData.bankAccount, voucherData.totalAmount, req.dbConnection);
        console.log('Account balance updated successfully');
      } catch (balanceError) {
        console.error('Error updating account balance:', balanceError);
        throw new Error(`Account balance update failed: ${balanceError.message}`);
      }
    }
    
    // Create dealer ledger entries for all vouchers
    for (const voucher of createdVouchers) {
      await createDealerLedgerEntry(voucher, req.user._id, req.dbConnection);
    }

    // Create supplier ledger entries for all vouchers (party = Supplier)
    for (const voucher of createdVouchers) {
      await createSupplierLedgerEntry(voucher, req.user._id, req.dbConnection);
    }

    // Post journal entries (skips Dealer/Supplier — owned by payment modules)
    try {
      const { createVoucherEntry } = await import('../services/accountingService.js');
      for (const voucher of createdVouchers) {
        await createVoucherEntry(voucher, req.dbConnection, req.user._id);
      }
    } catch (accErr) {
      console.error('⚠️ Failed to post receipt voucher journal entry (non-critical):', accErr.message);
    }

    // Update invoice status if allocated
    if (allocations && allocations.length > 0) {
      for (const allocation of allocations) {
        await updateInvoicePaymentStatus(allocation.invoiceId, allocation.allocatedAmount, req.dbConnection);
      }
    }
    
    res.status(201).json({
      success: true,
      message: needsSplitting 
        ? `Receipt voucher created with ${createdVouchers.length} splits for cash compliance`
        : 'Receipt voucher created successfully',
      vouchers: createdVouchers,
      splitInfo: needsSplitting ? {
        totalSplits: createdVouchers.length,
        splits: createdVouchers.map(v => ({
          voucherNumber: v.voucherNumber,
          date: v.voucherDate,
          amount: v.totalAmount
        }))
      } : null
    });
    
  } catch (error) {
    if (handlePeriodLockError(error, res)) return;
    console.error('=== ERROR CREATING RECEIPT VOUCHER ===');
    console.error('Error message:', error.message);
    console.error('Error stack:', error.stack);
    console.error('Request body:', JSON.stringify(req.body, null, 2));
    const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode < 500 ? error.message : 'Error creating receipt voucher',
      error: error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
};

/**
 * Create Payment Voucher
 * POST /api/vouchers/payment
 */
export const createPaymentVoucher = async (req, res) => {
  try {
    const { Voucher, BankAccount, CashAccount, DealerInvoice, DealerLedger, PaymentAllocation } = getModels(req.dbConnection);
    const {
      voucherDate,
      partyType,
      partyId,
      partyName,
      transactionMode,
      bankAccount,
      chequeNumber,
      chequeDate,
      upiTransactionId,
      referenceNumber,
      totalAmount,
      allocationType,
      allocations,
      narration,
      notes,
      confirmSplit
    } = req.body;
    
    // Validate required fields
    if (!voucherDate || !partyType || !transactionMode || !totalAmount) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields'
      });
    }

    const normalizedTotalAmount = Number(totalAmount);
    if (!Number.isFinite(normalizedTotalAmount) || normalizedTotalAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Amount must be greater than zero'
      });
    }

    // Invoice allocations must use the canonical allocation endpoint after voucher creation.
    if (allocations !== undefined
      && (!Array.isArray(allocations) || allocations.length > 0)) {
      return res.status(400).json({
        success: false,
        message: 'Create the voucher first, then allocate it through Payment Allocations'
      });
    }

    if (['Dealer', 'Supplier'].includes(partyType) && !partyId) {
      return res.status(400).json({
        success: false,
        message: `Please select a valid ${partyType} from the dropdown list (or choose Party Type "Other" for Suspense).`
      });
    }

    // Block posting into a closed financial year
    await assertPeriodOpen(req.dbConnection, voucherDate, 'payment voucher');
    
    // Validate cash transaction
    const validation = validateCashTransaction(totalAmount, transactionMode);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: validation.message
      });
    }
    
    // Check if cash splitting is required
    const needsSplitting = requiresCashSplitting(transactionMode, totalAmount);
    
    if (needsSplitting && !confirmSplit) {
      const splitPreview = getSplitPreview(totalAmount, new Date(voucherDate), {
        frequency: req.body.splitFrequency || 1,
        direction: req.body.splitDirection || 'backward',
        skipWeekends: false
      });
      
      return res.status(200).json({
        success: true,
        requiresSplitting: true,
        splitPreview,
        message: validation.message
      });
    }
    
    // Prepare voucher data
    const voucherData = {
      voucherType: 'Payment',
      voucherDate: new Date(voucherDate),
      financialYear: getFinancialYear(new Date(voucherDate)),
      partyType,
      partyId: partyId || null,                  // prevent empty string cast error
      partyName: partyName || null,
      transactionMode,
      bankAccount: bankAccount || null,          // prevent empty string cast error
      bankAccountName: bankAccount ? (await BankAccount.findById(bankAccount))?.accountName : null,
      chequeNumber: chequeNumber || null,
      chequeDate: chequeDate ? new Date(chequeDate) : null,
      chequeStatus: chequeNumber ? 'Pending' : null,
      upiTransactionId: upiTransactionId || null,
      referenceNumber: referenceNumber || null,
      totalAmount,
      allocationType: allocationType || 'OnAccount',
      allocations: allocations || [],
      narration,
      notes,
      status: 'Posted',
      createdBy: req.user._id
    };
    
    // Calculate allocated amount
    if (allocations && allocations.length > 0) {
      voucherData.allocatedAmount = allocations.reduce((sum, alloc) => sum + alloc.allocatedAmount, 0);
    }
    
    let createdVouchers = [];
    
    // Handle cash splitting
    if (needsSplitting) {
      const splits = await splitCashPayment(voucherData, totalAmount, new Date(voucherDate), {
        frequency: req.body.splitFrequency || 1,
        direction: req.body.splitDirection || 'backward',
        checkDuplicates: req.body.checkDuplicates !== false,
        dbConnection: req.dbConnection
      });
      
      for (const splitData of splits) {
        const voucher = new Voucher(splitData);
        await voucher.save();
        createdVouchers.push(voucher);
        
        await updateAccountBalance('Payment', splitData.transactionMode, splitData.bankAccount, splitData.totalAmount, req.dbConnection);
      }
      
      if (createdVouchers.length > 1) {
        const parentId = createdVouchers[0]._id;
        for (let i = 1; i < createdVouchers.length; i++) {
          createdVouchers[i].parentVoucherId = parentId;
          await createdVouchers[i].save();
        }
      }
    } else {
      voucherData.voucherNumber = await generateVoucherNumber('Payment', new Date(voucherDate), req.dbConnection);
      const voucher = new Voucher(voucherData);
      await voucher.save();
      createdVouchers.push(voucher);
      
      await updateAccountBalance('Payment', voucherData.transactionMode, voucherData.bankAccount, voucherData.totalAmount, req.dbConnection);
    }
    
    // Create dealer ledger entries for all vouchers
    for (const voucher of createdVouchers) {
      await createDealerLedgerEntry(voucher, req.user._id, req.dbConnection);
    }

    // Create supplier ledger entries for all vouchers (party = Supplier)
    for (const voucher of createdVouchers) {
      await createSupplierLedgerEntry(voucher, req.user._id, req.dbConnection);
    }

    // Post journal entries (skips Dealer/Supplier — owned by payment modules)
    try {
      const { createVoucherEntry } = await import('../services/accountingService.js');
      for (const voucher of createdVouchers) {
        await createVoucherEntry(voucher, req.dbConnection, req.user._id);
      }
    } catch (accErr) {
      console.error('⚠️ Failed to post payment voucher journal entry (non-critical):', accErr.message);
    }

    res.status(201).json({
      success: true,
      message: needsSplitting 
        ? `Payment voucher created with ${createdVouchers.length} splits for cash compliance`
        : 'Payment voucher created successfully',
      vouchers: createdVouchers,
      splitInfo: needsSplitting ? {
        totalSplits: createdVouchers.length,
        splits: createdVouchers.map(v => ({
          voucherNumber: v.voucherNumber,
          date: v.voucherDate,
          amount: v.totalAmount
        }))
      } : null
    });
    
  } catch (error) {
    if (handlePeriodLockError(error, res)) return;
    console.error('Error creating payment voucher:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating payment voucher',
      error: error.message
    });
  }
};

/**
 * Create Contra Voucher (Internal Transfer)
 * POST /api/vouchers/contra
 */
export const createContraVoucher = async (req, res) => {
  try {
    const { Voucher, BankAccount, CashAccount } = getModels(req.dbConnection);
    const {
      voucherDate,
      fromAccountType,
      fromAccountId,
      toAccountType,
      toAccountId,
      totalAmount,
      narration,
      notes
    } = req.body;
    
    // Validate
    if (!voucherDate || !fromAccountType || !toAccountType || !totalAmount) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields'
      });
    }

    // Block posting into a closed financial year
    await assertPeriodOpen(req.dbConnection, voucherDate, 'contra voucher');
    
    if (fromAccountType === toAccountType && fromAccountId === toAccountId) {
      return res.status(400).json({
        success: false,
        message: 'Cannot transfer to the same account'
      });
    }
    
    // Get account names
    let fromAccountName, toAccountName;
    
    if (fromAccountType === 'Cash') {
      const cashAccount = await CashAccount.getCashAccount();
      fromAccountName = cashAccount.accountName;
    } else {
      const bankAccount = await BankAccount.findById(fromAccountId);
      fromAccountName = bankAccount?.accountName;
    }
    
    if (toAccountType === 'Cash') {
      const cashAccount = await CashAccount.getCashAccount();
      toAccountName = cashAccount.accountName;
    } else {
      const bankAccount = await BankAccount.findById(toAccountId);
      toAccountName = bankAccount?.accountName;
    }
    
    // Create voucher
    const voucherNumber = await generateVoucherNumber('Contra', new Date(voucherDate), req.dbConnection);
    
    const voucher = new Voucher({
      voucherNumber,
      voucherType: 'Contra',
      voucherDate: new Date(voucherDate),
      financialYear: getFinancialYear(new Date(voucherDate)),
      partyType: 'Internal',
      transactionMode: 'Internal',
      totalAmount,
      contraDetails: {
        fromAccount: {
          accountType: fromAccountType,
          accountId: fromAccountId,
          accountName: fromAccountName
        },
        toAccount: {
          accountType: toAccountType,
          accountId: toAccountId,
          accountName: toAccountName
        }
      },
      narration,
      notes,
      status: 'Posted',
      createdBy: req.user._id
    });
    
    await voucher.save();
    
    // Update account balances atomically via $inc
    // Deduct from source account
    if (fromAccountType === 'Cash') {
      const cashAccount = await CashAccount.getCashAccount();
      await CashAccount.updateOne(
        { _id: cashAccount._id },
        { $inc: { currentBalance: -totalAmount }, $set: { lastUpdated: new Date() } }
      );
    } else if (fromAccountId) {
      await BankAccount.updateOne(
        { _id: fromAccountId },
        { $inc: { currentBalance: -totalAmount }, $set: { updatedAt: new Date() } }
      );
    }

    // Add to destination account
    if (toAccountType === 'Cash') {
      const cashAccount = await CashAccount.getCashAccount();
      await CashAccount.updateOne(
        { _id: cashAccount._id },
        { $inc: { currentBalance: totalAmount }, $set: { lastUpdated: new Date() } }
      );
    } else if (toAccountId) {
      await BankAccount.updateOne(
        { _id: toAccountId },
        { $inc: { currentBalance: totalAmount }, $set: { updatedAt: new Date() } }
      );
    }
    
    // Post journal entry for the transfer (Dr destination / Cr source)
    try {
      const { createVoucherEntry } = await import('../services/accountingService.js');
      await createVoucherEntry(voucher, req.dbConnection, req.user._id);
    } catch (accErr) {
      console.error('⚠️ Failed to post contra voucher journal entry (non-critical):', accErr.message);
    }

    res.status(201).json({
      success: true,
      message: 'Contra voucher created successfully',
      voucher
    });
    
  } catch (error) {
    if (handlePeriodLockError(error, res)) return;
    console.error('Error creating contra voucher:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating contra voucher',
      error: error.message
    });
  }
};

/**
 * Get all vouchers with filters
 * GET /api/vouchers
 */
export const getVouchers = async (req, res) => {
  try {
    const { Voucher, PaymentAllocation } = getModels(req.dbConnection);
    const {
      voucherType,
      partyType,
      partyId,
      transactionMode,
      includeCashContra,
      bankAccount,
      startDate,
      endDate,
      status,
      search,
      page = 1,
      limit = 50
    } = req.query;
    
    const query = {};
    
    if (voucherType) query.voucherType = voucherType;
    if (partyType) query.partyType = partyType;
    if (partyId) query.partyId = partyId;
    if (transactionMode === 'Cash' && String(includeCashContra) === 'true') {
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { transactionMode: 'Cash' },
          { voucherType: 'Contra', 'contraDetails.fromAccount.accountType': 'Cash' },
          { voucherType: 'Contra', 'contraDetails.toAccount.accountType': 'Cash' }
        ]
      });
    } else if (transactionMode) {
      query.transactionMode = transactionMode;
    }
    if (bankAccount) {
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { bankAccount },
          { 'contraDetails.fromAccount.accountId': bankAccount },
          { 'contraDetails.toAccount.accountId': bankAccount }
        ]
      });
    }
    if (status) query.status = status;
    
    if (startDate || endDate) {
      query.voucherDate = {};
      if (startDate) query.voucherDate.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query.voucherDate.$lte = end;
      }
    }
    
    if (search) {
      query.$or = [
        { voucherNumber: { $regex: search, $options: 'i' } },
        { partyName: { $regex: search, $options: 'i' } },
        { narration: { $regex: search, $options: 'i' } }
      ];
    }
    
    const skip = (page - 1) * limit;
    
    const vouchers = await Voucher.find(query)
      .populate('bankAccount')
      .populate('createdBy', 'name email')
      .sort({ voucherDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean(); // Convert to plain objects for modification
    
    // Fetch payment allocations for each voucher
    for (const voucher of vouchers) {
      if (voucher.allocatedAmount > 0) {
        const allocations = await PaymentAllocation.find({ voucherId: voucher._id })
          .populate('allocations.invoiceId', 'invoiceNumber')
          .lean();
        
        voucher.allocationDetails = allocations.flatMap(pa => 
          pa.allocations.map(alloc => ({
            targetType: alloc.targetType || 'Invoice',
            targetLabel: alloc.targetLabel || alloc.invoiceNumber,
            invoiceNumber: alloc.invoiceNumber || alloc.targetLabel,
            allocatedAmount: alloc.allocatedAmount,
            allocationDate: pa.allocationDate,
            allocationNumber: pa.allocationNumber
          }))
        );
      }
    }
    
    const total = await Voucher.countDocuments(query);
    
    res.status(200).json({
      success: true,
      vouchers,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(total / limit),
        totalRecords: total,
        limit: parseInt(limit)
      }
    });
    
  } catch (error) {
    console.error('Error fetching vouchers:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching vouchers',
      error: error.message
    });
  }
};

/**
 * Get voucher by ID
 * GET /api/vouchers/:id
 */
export const getVoucherById = async (req, res) => {
  try {
    const { Voucher } = getModels(req.dbConnection);
    const voucher = await Voucher.findById(req.params.id)
      .populate('partyId')
      .populate('bankAccount')
      .populate('parentVoucherId')
      .populate('createdBy', 'name email')
      .populate('allocations.invoiceId');
    
    if (!voucher) {
      return res.status(404).json({
        success: false,
        message: 'Voucher not found'
      });
    }
    
    // If this is a split voucher, get all related splits
    let relatedSplits = [];
    if (voucher.isCashSplit) {
      if (voucher.parentVoucherId) {
        // This is a child split, get parent and all siblings
        relatedSplits = await Voucher.find({
          $or: [
            { _id: voucher.parentVoucherId },
            { parentVoucherId: voucher.parentVoucherId }
          ]
        }).sort({ splitSequence: 1 });
      } else {
        // This is the parent, get all children
        relatedSplits = await Voucher.find({
          $or: [
            { _id: voucher._id },
            { parentVoucherId: voucher._id }
          ]
        }).sort({ splitSequence: 1 });
      }
    }
    
    res.status(200).json({
      success: true,
      voucher,
      relatedSplits: relatedSplits.length > 0 ? relatedSplits : null
    });
    
  } catch (error) {
    console.error('Error fetching voucher:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching voucher',
      error: error.message
    });
  }
};

/**
 * Cancel voucher
 * DELETE /api/vouchers/:id
 */
export const cancelVoucher = async (req, res) => {
  let session;
  try {
    const { Voucher, DealerLedger, PaymentAllocation } = getModels(req.dbConnection);
    const { cancelReason } = req.body;

    if (!cancelReason) {
      return res.status(400).json({
        success: false,
        message: 'Cancel reason is required'
      });
    }

    const voucher = await Voucher.findById(req.params.id);
    if (!voucher) {
      return res.status(404).json({
        success: false,
        message: 'Voucher not found'
      });
    }
    if (voucher.status === 'Cancelled') {
      return res.status(400).json({
        success: false,
        message: 'Voucher is already cancelled'
      });
    }

    // Canonical dealer receipts compose allocation reversal and financial
    // reversal in one transaction. Reversing one tender from a multi-tender
    // source through this endpoint reverses the complete source receipt.
    if (voucher.partyType === 'Dealer'
      && voucher.voucherType === 'Receipt'
      && voucher.sourceType
      && voucher.sourceId) {
      const sourceVouchers = await Voucher.find({
        sourceType: voucher.sourceType,
        sourceId: voucher.sourceId,
      });
      session = await req.dbConnection.startSession();
      let reversalResult;
      await session.withTransaction(async () => {
        const activeAllocations = await PaymentAllocation.find({
          voucherId: { $in: sourceVouchers.map((item) => item._id) },
          $or: [{ status: 'Active' }, { status: null }, { status: { $exists: false } }],
        }).session(session);
        for (const allocation of activeAllocations) {
          await reversePaymentAllocationById({
            dbConnection: req.dbConnection,
            allocationId: allocation._id,
            userId: req.user._id,
            reason: cancelReason,
          }, { session });
        }
        reversalResult = await reverseDealerReceipt({
          dbConnection: req.dbConnection,
          voucherIds: sourceVouchers.map((item) => item._id),
          actorId: req.user._id,
          reason: cancelReason,
          reversalDate: new Date(),
        }, { session });
      });

      await recordCancel(req.dbConnection, {
        entity: 'Voucher',
        entityId: voucher._id,
        documentNumber: voucher.voucherNumber || '',
        req,
        reason: cancelReason,
      });
      return res.status(200).json({
        success: true,
        replayed: reversalResult.replayed,
        message: reversalResult.replayed ? 'Receipt was already reversed' : 'Receipt and its allocations reversed successfully',
        vouchers: reversalResult.vouchers,
      });
    }

    const hasAllocations = Number(voucher.allocatedAmount ?? 0) > 0
      || await PaymentAllocation.exists({ voucherId: voucher._id, status: { $ne: 'Reversed' } });
    if (hasAllocations) {
      return res.status(409).json({
        success: false,
        message: 'Allocated vouchers cannot be cancelled because allocation reversal is not supported.'
      });
    }

    await assertPeriodOpen(req.dbConnection, voucher.voucherDate, 'voucher cancellation');

    session = await req.dbConnection.startSession();
    const cancelledAt = new Date();
    await session.withTransaction(async () => {
      // Claim cancellation atomically. Allocation updates require status=Posted
      // and increase allocatedAmount, so exactly one concurrent operation wins.
      const allocationExists = await PaymentAllocation.exists({ voucherId: voucher._id, status: { $ne: 'Reversed' } })
        .session(session);
      if (allocationExists) {
        const error = new Error('Allocated vouchers cannot be cancelled because allocation reversal is not supported.');
        error.statusCode = 409;
        throw error;
      }

      const cancellationResult = await Voucher.updateOne({
        _id: voucher._id,
        status: voucher.status,
        $or: [
          { allocatedAmount: 0 },
          { allocatedAmount: null },
          { allocatedAmount: { $exists: false } }
        ]
      }, {
        $set: {
          status: 'Cancelled',
          cancelledAt,
          cancelledBy: req.user._id,
          cancelReason
        }
      }, { session });
      if (cancellationResult.matchedCount !== 1) {
        const error = new Error('Voucher changed or was allocated while cancelling; refresh and try again.');
        error.statusCode = 409;
        throw error;
      }

      // Reverse cash/bank in the same transaction as the status claim.
      if (voucher.voucherType === 'Contra') {
        const { BankAccount, CashAccount } = getModels(req.dbConnection);
        const fromAcc = voucher.contraDetails?.fromAccount;
        const toAcc = voucher.contraDetails?.toAccount;
        if (fromAcc?.accountType === 'Cash') {
          const cashAccount = await CashAccount.getCashAccount();
          await CashAccount.updateOne(
            { _id: cashAccount._id },
            { $inc: { currentBalance: voucher.totalAmount }, $set: { lastUpdated: new Date() } },
            { session }
          );
        } else if (fromAcc?.accountType === 'Bank' && fromAcc?.accountId) {
          await BankAccount.updateOne(
            { _id: fromAcc.accountId },
            { $inc: { currentBalance: voucher.totalAmount }, $set: { updatedAt: new Date() } },
            { session }
          );
        }
        if (toAcc?.accountType === 'Cash') {
          const cashAccount = await CashAccount.getCashAccount();
          await CashAccount.updateOne(
            { _id: cashAccount._id },
            { $inc: { currentBalance: -voucher.totalAmount }, $set: { lastUpdated: new Date() } },
            { session }
          );
        } else if (toAcc?.accountType === 'Bank' && toAcc?.accountId) {
          await BankAccount.updateOne(
            { _id: toAcc.accountId },
            { $inc: { currentBalance: -voucher.totalAmount }, $set: { updatedAt: new Date() } },
            { session }
          );
        }
      } else {
        // Passing -totalAmount reverses both Receipt (-totalAmount) and Payment (-(-totalAmount) = +totalAmount).
        await updateAccountBalance(
          voucher.voucherType,
          voucher.transactionMode,
          voucher.bankAccount,
          voucher.totalAmount * -1,
          req.dbConnection,
          { session }
        );
      }

      // Reverse the dealer subledger only when the source posting exists. Older
      // rows are identified by their deterministic description.
      if (voucher.partyType === 'Dealer' && voucher.partyId
          && ['Receipt', 'Payment'].includes(voucher.voucherType)) {
        const sourcePrefix = voucher.voucherType === 'Receipt'
          ? `Payment Received - ${voucher.voucherNumber}`
          : `Payment Made - ${voucher.voucherNumber}`;
        const sourceLedger = await DealerLedger.findOne({
          dealer: voucher.partyId,
          $or: [
            { referenceId: voucher._id },
            { referenceNumber: voucher.voucherNumber },
            { description: sourcePrefix },
            { description: `${sourcePrefix} (${voucher.transactionMode})` }
          ]
        }).session(session);
        if (sourceLedger) {
          const reversal = new DealerLedger({
            dealer: voucher.partyId,
            dealerName: voucher.partyName,
            entryDate: cancelledAt,
            transactionType: 'Adjustment',
            referenceType: 'VoucherCancellation',
            referenceId: voucher._id,
            referenceNumber: voucher.voucherNumber,
            debitAmount: voucher.voucherType === 'Receipt' ? voucher.totalAmount : 0,
            creditAmount: voucher.voucherType === 'Payment' ? voucher.totalAmount : 0,
            runningBalance: 0,
            description: `Reversal of cancelled voucher ${voucher.voucherNumber}`,
            remarks: cancelReason,
            paymentMethod: 'Adjustment',
            createdBy: req.user._id
          });
          await reversal.save({ session });
        }
      }

      if (voucher.partyType === 'Supplier' && voucher.partyId
          && ['Receipt', 'Payment'].includes(voucher.voucherType)) {
        const { SupplierLedger } = getModels(req.dbConnection);
        const lastEntry = await SupplierLedger.findOne({ supplier: voucher.partyId })
          .sort({ entryDate: -1, createdAt: -1 })
          .session(session);
        const previousBalance = lastEntry ? lastEntry.runningBalance : 0;
        const debitAmount = voucher.voucherType === 'Payment' ? voucher.totalAmount : 0;
        const creditAmount = voucher.voucherType === 'Receipt' ? voucher.totalAmount : 0;
        const reversal = new SupplierLedger({
          supplier: voucher.partyId,
          supplierName: voucher.partyName,
          entryDate: cancelledAt,
          transactionType: 'Adjustment',
          debitAmount,
          creditAmount,
          runningBalance: previousBalance + debitAmount - creditAmount,
          description: `Reversal of cancelled voucher ${voucher.voucherNumber}`,
          remarks: cancelReason,
          createdBy: req.user._id
        });
        await reversal.save({ session });
      }

      const { cancelVoucherEntry } = await import('../services/accountingService.js');
      await cancelVoucherEntry(
        voucher._id,
        req.dbConnection,
        req.user._id,
        cancelReason,
        { session, throwOnError: true }
      );
    });

    voucher.status = 'Cancelled';
    voucher.cancelledAt = cancelledAt;
    voucher.cancelledBy = req.user._id;
    voucher.cancelReason = cancelReason;

    // Audit trail is deliberately best-effort and runs only after a successful
    // financial transaction, matching the audit service contract.
    await recordCancel(req.dbConnection, {
      entity: 'Voucher',
      entityId: voucher._id,
      documentNumber: voucher.voucherNumber || voucher.voucherNo || '',
      req,
      reason: cancelReason,
    });

    try {
      const { notifyVoucherCancelled } = await import('../services/adminNotificationService.js');
      const company = req.company || req.headers['x-company'];
      notifyVoucherCancelled(voucher.voucherNumber, voucher.voucherType, voucher.totalAmount, cancelReason, company);
    } catch { /* non-blocking */ }

    return res.status(200).json({
      success: true,
      message: 'Voucher cancelled successfully',
      voucher
    });
  } catch (error) {
    if (handlePeriodLockError(error, res)) return;
    console.error('Error cancelling voucher:', error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : 'Error cancelling voucher',
      error: error.statusCode ? undefined : error.message
    });
  } finally {
    if (session) await session.endSession();
  }
};

/**
 * Safely edit a Posted voucher (metadata always editable; financial fields editable in atomic tx when unallocated/non-split/non-cheque)
 * PUT /api/vouchers/:id
 */
export const updateVoucher = async (req, res) => {
  let session;
  try {
    const {
      Voucher,
      BankAccount,
      DealerLedger,
      SupplierLedger,
      PaymentAllocation,
    } = getModels(req.dbConnection);

    const voucher = await Voucher.findById(req.params.id);
    if (!voucher) {
      return res.status(404).json({ success: false, message: 'Voucher not found' });
    }
    if (voucher.status !== 'Posted') {
      return res.status(400).json({
        success: false,
        message: `Only Posted vouchers can be edited (current status: ${voucher.status})`
      });
    }

    const {
      voucherDate,
      transactionMode,
      bankAccount,
      totalAmount,
      upiTransactionId,
      referenceNumber,
      narration,
      notes,
      editReason = ''
    } = req.body;

    const beforeSnapshot = voucher.toObject();

    const nextDate = voucherDate ? new Date(voucherDate) : new Date(voucher.voucherDate);
    const nextMode = transactionMode || voucher.transactionMode;
    const nextBankAccountId = nextMode === 'Cash'
      ? null
      : (bankAccount !== undefined ? (bankAccount || null) : (voucher.bankAccount || null));
    const nextAmount = totalAmount !== undefined ? Number(totalAmount) : Number(voucher.totalAmount);

    if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Amount must be greater than zero' });
    }

    const oldDateStr = new Date(voucher.voucherDate).toISOString().split('T')[0];
    const newDateStr = nextDate.toISOString().split('T')[0];
    const oldBankStr = voucher.bankAccount ? String(voucher.bankAccount) : '';
    const newBankStr = nextBankAccountId ? String(nextBankAccountId) : '';

    const isFinancialChange =
      oldDateStr !== newDateStr ||
      nextMode !== voucher.transactionMode ||
      oldBankStr !== newBankStr ||
      Math.abs(nextAmount - Number(voucher.totalAmount)) > 0.001;

    if (!isFinancialChange) {
      if (upiTransactionId !== undefined) voucher.upiTransactionId = upiTransactionId;
      if (referenceNumber !== undefined) voucher.referenceNumber = referenceNumber;
      if (narration !== undefined) voucher.narration = narration;
      if (notes !== undefined) voucher.notes = notes;
      voucher.updatedBy = req.user._id;
      await voucher.save();

      await recordUpdate(req.dbConnection, {
        entity: 'Voucher',
        entityId: voucher._id,
        documentNumber: voucher.voucherNumber,
        before: beforeSnapshot,
        after: voucher.toObject(),
        fields: ['upiTransactionId', 'referenceNumber', 'narration', 'notes'],
        req,
        reason: editReason || 'Voucher metadata edited',
      });

      return res.json({
        success: true,
        message: `Voucher ${voucher.voucherNumber} updated successfully`,
        voucher
      });
    }

    // Financial change safety guards
    if (voucher.isCashSplit) {
      return res.status(400).json({
        success: false,
        message: 'Cash-split vouchers cannot be edited directly. Please cancel and re-enter.'
      });
    }
    if (voucher.voucherType === 'Contra') {
      return res.status(400).json({
        success: false,
        message: 'Contra vouchers cannot be edited directly. Please cancel and re-enter.'
      });
    }
    if (voucher.transactionMode === 'Cheque' || nextMode === 'Cheque' || voucher.cheque) {
      return res.status(400).json({
        success: false,
        message: 'Cheque vouchers cannot be edited directly. Please use Cheque Management or cancel and re-enter.'
      });
    }
    const hasAllocations = Number(voucher.allocatedAmount || 0) > 0
      || await PaymentAllocation.exists({ voucherId: voucher._id, status: { $ne: 'Reversed' } });
    if (hasAllocations) {
      return res.status(409).json({
        success: false,
        message: 'Allocated vouchers cannot change financial fields. Reverse the Payment Allocation first.'
      });
    }
    if (nextMode === 'Cash' && nextAmount > 10000) {
      return res.status(400).json({
        success: false,
        message: 'Cash amounts above ₹10,000 require cash splitting. Please cancel and re-enter.'
      });
    }
    if (nextMode !== 'Cash' && !nextBankAccountId) {
      return res.status(400).json({
        success: false,
        message: 'Bank account is required for non-Cash transactions.'
      });
    }

    await assertPeriodOpen(req.dbConnection, voucher.voucherDate, 'voucher edit (original date)');
    await assertPeriodOpen(req.dbConnection, nextDate, 'voucher edit (new date)');

    let nextBankName = null;
    if (nextBankAccountId) {
      const bankAcc = await BankAccount.findById(nextBankAccountId);
      if (!bankAcc) {
        return res.status(404).json({ success: false, message: 'Selected bank account not found' });
      }
      nextBankName = bankAcc.accountName || null;
    }

    session = await req.dbConnection.startSession();
    await session.withTransaction(async () => {
      // 1. Reverse old Cash/Bank balance
      await updateAccountBalance(
        voucher.voucherType,
        voucher.transactionMode,
        voucher.bankAccount,
        Number(voucher.totalAmount) * -1,
        req.dbConnection,
        { session }
      );

      // 2. Apply new Cash/Bank balance
      await updateAccountBalance(
        voucher.voucherType,
        nextMode,
        nextBankAccountId,
        nextAmount,
        req.dbConnection,
        { session }
      );

      // 3. Update Voucher
      voucher.voucherDate = nextDate;
      voucher.financialYear = getFinancialYear(nextDate);
      voucher.transactionMode = nextMode;
      voucher.bankAccount = nextBankAccountId;
      voucher.bankAccountName = nextBankName;
      voucher.totalAmount = nextAmount;
      voucher.unallocatedAmount = nextAmount;
      if (upiTransactionId !== undefined) voucher.upiTransactionId = upiTransactionId;
      if (referenceNumber !== undefined) voucher.referenceNumber = referenceNumber;
      if (narration !== undefined) voucher.narration = narration;
      if (notes !== undefined) voucher.notes = notes;
      voucher.updatedBy = req.user._id;
      await voucher.save({ session });

      // 4. Sync DealerLedger / SupplierLedger entry if present
      if (voucher.partyType === 'Dealer' && voucher.partyId) {
        const ledgerUpdate = {
          entryDate: nextDate,
          paymentMethod: nextMode,
          bankAccount: nextBankName || undefined,
        };
        if (voucher.voucherType === 'Receipt') ledgerUpdate.creditAmount = nextAmount;
        if (voucher.voucherType === 'Payment') ledgerUpdate.debitAmount = nextAmount;
        await DealerLedger.updateMany(
          {
            dealer: voucher.partyId,
            $or: [{ referenceId: voucher._id }, { referenceNumber: voucher.voucherNumber }]
          },
          { $set: ledgerUpdate },
          { session }
        );
      } else if (voucher.partyType === 'Supplier' && voucher.partyId) {
        const ledgerUpdate = {
          entryDate: nextDate,
          paymentMethod: nextMode,
        };
        if (voucher.voucherType === 'Payment') ledgerUpdate.debitAmount = nextAmount;
        if (voucher.voucherType === 'Receipt') ledgerUpdate.creditAmount = nextAmount;
        await SupplierLedger.updateMany(
          {
            supplier: voucher.partyId,
            $or: [{ referenceId: voucher._id }, { referenceNumber: voucher.voucherNumber }]
          },
          { $set: ledgerUpdate },
          { session }
        );
      }

      // 5. Sync JournalVoucher amount/date if linked
      const { journalVoucherSchema } = await import('../models/JournalVoucher.js');
      const JournalVoucher = req.dbConnection.models.JournalVoucher
        || req.dbConnection.model('JournalVoucher', journalVoucherSchema);
      const jvQuery = voucher.journalVoucher
        ? { _id: voucher.journalVoucher, status: 'Posted' }
        : { referenceId: voucher._id, referenceNumber: voucher.voucherNumber, status: 'Posted' };
      const jv = await JournalVoucher.findOne(jvQuery).session(session);
      if (jv) {
        const updatedEntries = (jv.entries || []).map((entry) => {
          const obj = entry.toObject ? entry.toObject() : { ...entry };
          if (Number(obj.debit) > 0) obj.debit = nextAmount;
          if (Number(obj.credit) > 0) obj.credit = nextAmount;
          return obj;
        });
        jv.voucherDate = nextDate;
        jv.entries = updatedEntries;
        jv.totalDebit = nextAmount;
        jv.totalCredit = nextAmount;
        jv.totalAmount = nextAmount;
        if (narration !== undefined && narration) jv.narration = narration;
        await jv.save({ session });
      }
    });

    await recordUpdate(req.dbConnection, {
      entity: 'Voucher',
      entityId: voucher._id,
      documentNumber: voucher.voucherNumber,
      before: beforeSnapshot,
      after: voucher.toObject(),
      fields: ['voucherDate', 'transactionMode', 'bankAccount', 'totalAmount', 'narration', 'notes'],
      req,
      reason: editReason || 'Voucher edited',
    });

    return res.json({
      success: true,
      message: `Voucher ${voucher.voucherNumber} updated and balances synced successfully`,
      voucher
    });
  } catch (error) {
    if (handlePeriodLockError(error, res)) return;
    console.error('Error updating voucher:', error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Error updating voucher'
    });
  } finally {
    if (session) await session.endSession();
  }
};

/**
 * Archive & delete an already-Cancelled/Reversed voucher (Super Admin only)
 * DELETE /api/vouchers/:id/purge
 */
export const purgeCancelledVoucher = async (req, res) => {
  try {
    const role = String(req.user?.role || '').toLowerCase().replace(/\s+/g, '_');
    if (role !== 'super_admin') {
      return res.status(403).json({
        success: false,
        message: 'Only Super Admin can delete cancelled vouchers'
      });
    }

    const { Voucher } = getModels(req.dbConnection);
    const voucher = await Voucher.findById(req.params.id);
    if (!voucher) {
      return res.status(404).json({
        success: false,
        message: 'Voucher not found'
      });
    }

    if (!['Cancelled', 'Reversed'].includes(voucher.status)) {
      return res.status(400).json({
        success: false,
        message: 'Only Cancelled or Reversed vouchers can be deleted. Please cancel & reverse it first.'
      });
    }

    await archiveBeforeDelete({
      dbConnection: req.dbConnection,
      entityType: 'Voucher',
      collectionName: Voucher.collection.name,
      doc: voucher,
      label: `${voucher.voucherNumber} (${voucher.voucherType})`,
      code: voucher.partyName || voucher.voucherNumber,
      user: req.user,
      reason: req.body?.reason || voucher.cancelReason || 'Deleted cancelled voucher'
    });

    await Voucher.findByIdAndDelete(voucher._id);

    return res.json({
      success: true,
      message: `Voucher ${voucher.voucherNumber} archived to Recycle Bin and deleted`
    });
  } catch (error) {
    console.error('Error deleting cancelled voucher:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Error deleting cancelled voucher'
    });
  }
};

/**
 * Get cash split preview
 * GET /api/vouchers/cash-split-preview
 */
export const getCashSplitPreview = async (req, res) => {
  try {
    const {
      amount,
      startDate,
      direction = 'backward',
      frequency = 1,
      checkDuplicates = 'true',
      partyType,
      partyId,
      partyName
    } = req.query;
    
    if (!amount) {
      return res.status(400).json({
        success: false,
        message: 'Amount is required'
      });
    }
    
    const preview = await getDetailedSplitPreview(
      parseFloat(amount),
      startDate ? new Date(startDate) : new Date(),
      {
        direction,
        frequency: Math.max(1, parseInt(frequency, 10) || 1),
        checkDuplicates: checkDuplicates !== 'false' && checkDuplicates !== false,
        dbConnection: req.dbConnection,
        partyFilter: { partyType, partyId, partyName }
      }
    );
    
    res.status(200).json({
      success: true,
      preview,
      requiresSplitting: preview.length > 1
    });
    
  } catch (error) {
    console.error('Error generating split preview:', error);
    res.status(500).json({
      success: false,
      message: 'Error generating split preview',
      error: error.message
    });
  }
};

/**
 * Get unadjusted vouchers (for payment allocation)
 * GET /api/vouchers/unadjusted
 */
export const getUnadjustedVouchers = async (req, res) => {
  try {
    const { Voucher } = getModels(req.dbConnection);
    const { partyId, voucherType = 'Receipt' } = req.query;
    
    const query = {
      voucherType,
      status: 'Posted',
      unallocatedAmount: { $gt: 0 }
    };
    
    if (partyId) {
      query.partyId = partyId;
    }
    
    const vouchers = await Voucher.find(query)
      .populate('partyId')
      .sort({ voucherDate: -1 });
    
    res.status(200).json({
      success: true,
      vouchers
    });
    
  } catch (error) {
    console.error('Error fetching unadjusted vouchers:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching unadjusted vouchers',
      error: error.message
    });
  }
};

/**
 * Helper: Update account balance
/**
 * Get Current Balances (Cash and Bank)
 * GET /api/vouchers/balances
 */
export const getBalances = async (req, res) => {
  try {
    const { CashAccount, BankAccount } = getModels(req.dbConnection);
    // Get cash balance
    const cashAccount = await CashAccount.getCashAccount();
    const cashBalance = cashAccount ? cashAccount.currentBalance : 0;
    
    // Get all bank account balances
    const bankAccounts = await BankAccount.find({ isActive: true })
      .select('accountName accountNumber bankName currentBalance')
      .sort({ accountName: 1 });
    
    const bankBalances = bankAccounts.map(acc => ({
      _id: acc._id,
      accountName: acc.accountName,
      accountNumber: acc.accountNumber,
      bankName: acc.bankName,
      currentBalance: acc.currentBalance || 0
    }));
    
    res.json({
      success: true,
      cashBalance,
      bankBalances,
      totalBankBalance: bankBalances.reduce((sum, acc) => sum + acc.currentBalance, 0)
    });
  } catch (error) {
    console.error('Get balances error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching balances',
      error: error.message
    });
  }
};

/**
 * Helper: Update account balance
 */
const updateAccountBalance = async (
  voucherType,
  transactionMode,
  bankAccountId,
  amount,
  dbConnection,
  { session = null } = {}
) => {
  const { BankAccount, CashAccount } = getModels(dbConnection);
  // Ensure amount is a number (req.body values arrive as strings)
  const numAmount = parseFloat(amount) || 0;
  const delta = voucherType === 'Receipt' ? numAmount : voucherType === 'Payment' ? -numAmount : 0;
  if (delta === 0) return;

  const sessionOpts = session ? { session } : {};

  if (transactionMode === 'Cash') {
    let cashQuery = CashAccount.findOne();
    if (session) cashQuery = cashQuery.session(session);
    let cashAccount = await cashQuery;
    if (!cashAccount) {
      cashAccount = new CashAccount({
        accountName: 'Cash in Hand',
        openingBalance: 0,
        currentBalance: 0
      });
      await cashAccount.save(sessionOpts);
    }
    await CashAccount.updateOne(
      { _id: cashAccount._id },
      { $inc: { currentBalance: delta }, $set: { lastUpdated: new Date() } },
      sessionOpts
    );
  } else if (
    // All non-cash modes (Bank, Cheque, UPI, NEFT, RTGS, Card, Internal) go to/from the bank account
    ['Bank', 'Cheque', 'UPI', 'NEFT', 'RTGS', 'Card', 'Internal'].includes(transactionMode) &&
    bankAccountId
  ) {
    await BankAccount.updateOne(
      { _id: bankAccountId },
      { $inc: { currentBalance: delta }, $set: { updatedAt: new Date() } },
      sessionOpts
    );
  }
};

/**
 * Helper: Update invoice payment status
 */
const updateInvoicePaymentStatus = async (invoiceId, paidAmount, dbConnection) => {
  const { DealerInvoice } = getModels(dbConnection);
  
  const invoice = await DealerInvoice.findById(invoiceId);
  if (invoice) {
    invoice.paidAmount = (invoice.paidAmount || 0) + paidAmount;
    invoice.pendingAmount = invoice.totalAmount - invoice.paidAmount;
    
    if (invoice.paidAmount >= invoice.totalAmount) {
      invoice.paymentStatus = 'Paid';
    } else if (invoice.paidAmount > 0) {
      invoice.paymentStatus = 'Partial';
    }
    
    await invoice.save();
  }
};

/**
 * Helper: Create dealer ledger entry for voucher
 */
const createDealerLedgerEntry = async (voucher, userId, dbConnection) => {
  const { DealerLedger } = getModels(dbConnection);
  
  try {
    // Only create ledger entry if party is a Dealer
    if (voucher.partyType !== 'Dealer' || !voucher.partyId) {
      console.log('Skipping ledger entry - not a dealer transaction');
      return;
    }
    
    console.log(`📝 Creating dealer ledger entry for voucher: ${voucher.voucherNumber}`);

    await withPartyLedgerLock(dbConnection, 'DEALER', voucher.partyId, async () => {
      // Get last ledger entry for running balance
      const lastEntry = await DealerLedger.findOne({ dealer: voucher.partyId })
        .sort({ entryDate: -1, createdAt: -1 });
      
      const previousBalance = lastEntry ? lastEntry.runningBalance : 0;
      
      // Determine transaction type and amounts based on voucher type
      let transactionType, debitAmount, creditAmount, runningBalance, description;
      
      if (voucher.voucherType === 'Receipt') {
        // Receipt = Payment received from dealer = Credit (reduces outstanding)
        transactionType = 'Payment'; // Fixed: DealerLedger uses "Payment" not "Receipt"
        debitAmount = 0;
        creditAmount = voucher.totalAmount;
        runningBalance = previousBalance - voucher.totalAmount; // Reduces dealer's debt
        description = `Payment Received - ${voucher.voucherNumber}`;
        if (voucher.transactionMode) {
          description += ` (${voucher.transactionMode})`;
        }
      } else if (voucher.voucherType === 'Payment') {
        // Payment = Payment made to dealer = Debit (increases outstanding - rare case)
        transactionType = 'Payment';
        debitAmount = voucher.totalAmount;
        creditAmount = 0;
        runningBalance = previousBalance + voucher.totalAmount;
        description = `Payment Made - ${voucher.voucherNumber}`;
        if (voucher.transactionMode) {
          description += ` (${voucher.transactionMode})`;
        }
      } else {
        console.log('Skipping ledger entry - unsupported voucher type:', voucher.voucherType);
        return;
      }
      
      // Map transaction mode to payment method enum
      let paymentMethod = voucher.transactionMode;
      if (paymentMethod === 'Bank' || paymentMethod === 'NEFT' || paymentMethod === 'RTGS') {
        paymentMethod = 'Bank Transfer';
      }
      // Valid values: "Cash", "Cheque", "UPI", "Bank Transfer", "Credit Note", "Adjustment"
      
      // Create ledger entry
      const ledgerEntry = new DealerLedger({
        dealer: voucher.partyId,
        dealerName: voucher.partyName,
        entryDate: voucher.voucherDate,
        transactionType,
        referenceType: 'Voucher',
        referenceId: voucher._id,
        referenceNumber: voucher.voucherNumber,
        debitAmount,
        creditAmount,
        paymentReceived: creditAmount, // For payment received
        runningBalance,
        description,
        remarks: voucher.narration || '',
        paymentMethod,
        chequeDetails: voucher.chequeNumber ? {
          chequeNo: voucher.chequeNumber,
          chequeDate: voucher.chequeDate,
          status: voucher.chequeStatus || 'Pending'
        } : undefined,
        upiDetails: voucher.upiTransactionId ? {
          transactionId: voucher.upiTransactionId
        } : undefined,
        createdBy: userId
      });
      
      await ledgerEntry.save();
      console.log(`✅ Dealer ledger entry created: ${ledgerEntry._id}`);
    });
    
  } catch (error) {
    console.error('❌ Error creating dealer ledger entry:', error);
    // Don't throw error - ledger entry failure shouldn't block voucher creation
    // But log it for debugging
  }
};

/**
 * Helper: Create supplier ledger entry for voucher
 * Mirrors createDealerLedgerEntry, but for the Supplier side.
 *
 * Supplier ledger sign convention (matches SupplierInvoice/SupplierPayment):
 *   runningBalance = prev + debit - credit   (positive = WE owe the supplier)
 *   - Payment voucher  → we pay supplier   → creditAmount (reduces what we owe)
 *   - Receipt voucher  → refund/advance in → debitAmount  (reduces supplier advance)
 */
const createSupplierLedgerEntry = async (voucher, userId, dbConnection) => {
  const { SupplierLedger } = getModels(dbConnection);

  try {
    // Only create ledger entry if party is a Supplier
    if (voucher.partyType !== 'Supplier' || !voucher.partyId) {
      return;
    }

    console.log(`📝 Creating supplier ledger entry for voucher: ${voucher.voucherNumber}`);

    await withPartyLedgerLock(dbConnection, 'SUPPLIER', voucher.partyId, async () => {
      // Get last ledger entry for running balance
      const lastEntry = await SupplierLedger.findOne({ supplier: voucher.partyId })
        .sort({ entryDate: -1, createdAt: -1 });
      const previousBalance = lastEntry ? lastEntry.runningBalance : 0;

      let debitAmount = 0;
      let creditAmount = 0;
      let description;

      if (voucher.voucherType === 'Payment') {
        // Payment made to supplier → reduces what we owe
        creditAmount = voucher.totalAmount;
        description = `Payment Made - ${voucher.voucherNumber}`;
      } else if (voucher.voucherType === 'Receipt') {
        // Money received from supplier (refund / advance settlement)
        debitAmount = voucher.totalAmount;
        description = `Payment Received - ${voucher.voucherNumber}`;
      } else {
        return; // Contra / other types do not touch supplier ledger
      }
      if (voucher.transactionMode) {
        description += ` (${voucher.transactionMode})`;
      }

      const runningBalance = previousBalance + debitAmount - creditAmount;

      // Map transaction mode to SupplierLedger payment method enum
      // Valid: "Cash", "Cheque", "UPI", "Bank Transfer", "Debit Note", "Adjustment"
      let paymentMethod = voucher.transactionMode;
      if (['Bank', 'NEFT', 'RTGS'].includes(paymentMethod)) {
        paymentMethod = 'Bank Transfer';
      }
      if (!['Cash', 'Cheque', 'UPI', 'Bank Transfer'].includes(paymentMethod)) {
        paymentMethod = 'Bank Transfer';
      }

      const ledgerEntry = new SupplierLedger({
        supplier: voucher.partyId,
        supplierName: voucher.partyName,
        entryDate: voucher.voucherDate,
        transactionType: 'Payment',
        paymentMade: creditAmount,
        paymentMethod,
        debitAmount,
        creditAmount,
        runningBalance,
        description,
        remarks: voucher.narration || '',
        chequeDetails: voucher.chequeNumber ? {
          chequeNo: voucher.chequeNumber,
          chequeDate: voucher.chequeDate,
          status: voucher.chequeStatus || 'Pending'
        } : undefined,
        upiDetails: voucher.upiTransactionId ? {
          transactionId: voucher.upiTransactionId
        } : undefined,
        createdBy: userId
      });

      await ledgerEntry.save();
      console.log(`✅ Supplier ledger entry created: ${ledgerEntry._id}`);
    });

  } catch (error) {
    console.error('❌ Error creating supplier ledger entry:', error);
    // Don't throw - ledger entry failure shouldn't block voucher creation
  }
};
