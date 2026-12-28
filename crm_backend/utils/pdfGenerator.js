import PDFDocument from "pdfkit";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const generateSalaryPDF = (salary) => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        margin: 50,
        size: "A4",
        info: {
          Title: `Salary Slip - ${salary.employee.name}`,
          Author: "Jain Impex",
          Subject: `Salary Slip for ${salary.month}/${salary.year}`,
        },
      });

      const buffers = [];
      doc.on("data", buffers.push.bind(buffers));
      doc.on("end", () => {
        const pdfData = Buffer.concat(buffers);
        resolve(pdfData);
      });

      // Add company header with background
      doc.fillColor("#1e3a8a").rect(0, 0, doc.page.width, 120).fill();

      // Add company logo
      try {
        const logoPath = path.join(__dirname, "../public/logo.jpeg");
        doc.image(logoPath, 50, 30, { width: 60, height: 45 });
      } catch (error) {
        console.log("Logo not found, continuing without it");
      }

      // Add company text
      doc
        .fillColor("#ffffff")
        .fontSize(24)
        .font("Helvetica-Bold")
        .text("JAIN IMPEX", 120, 40)
        .fontSize(12)
        .font("Helvetica")
        .text("Plumbing Solutions & Services", 120, 70)
        .text("123 Market Road, New Delhi - 110001", 120, 85)
        .text("GSTIN: 07ABCDE1234F125 | PAN: ABCDE1234F", 120, 100);

      // Salary slip title
      doc
        .fillColor("#1e3a8a")
        .fontSize(18)
        .font("Helvetica-Bold")
        .text("SALARY SLIP", 0, 140, { align: "center" })
        .fontSize(12)
        .font("Helvetica")
        .text(`For the month of ${salary.month}/${salary.year}`, 0, 160, {
          align: "center",
        });

      // Employee details box
      const employeeTop = 190;
      doc
        .fillColor("#f8fafc")
        .rect(50, employeeTop, doc.page.width - 100, 80)
        .fill()
        .strokeColor("#e2e8f0")
        .rect(50, employeeTop, doc.page.width - 100, 80)
        .stroke();

      doc
        .fillColor("#1e293b")
        .fontSize(10)
        .text("Employee Details", 60, employeeTop + 10)
        .fontSize(9);

      // Employee details columns
      const col1 = 60;
      const col2 = 250;

      doc
        .text(`Name: ${salary.employee.name}`, col1, employeeTop + 25)
        .text(`Employee ID: ${salary.employee.empId}`, col1, employeeTop + 40)
        .text(
          `Designation: ${salary.employee.designation}`,
          col1,
          employeeTop + 55
        )
        .text(
          `Department: ${salary.employee.department}`,
          col2,
          employeeTop + 25
        )
        .text(
          `Payment Date: ${new Date().toLocaleDateString()}`,
          col2,
          employeeTop + 40
        )
        .text(
          `Days Worked: ${salary.daysWorked}/${salary.workingDays}`,
          col2,
          employeeTop + 55
        )
        .fontSize(8)
        .text(
          `Paid Leave: ${salary.leaveDays || 0}  |  Absent/LOP: ${salary.lopDays || 0
          }`,
          col2,
          employeeTop + 68
        )
        .fontSize(9);

      // Salary breakdown table
      const tableTop = employeeTop + 100;

      // Earnings section
      doc
        .fillColor("#1e3a8a")
        .fontSize(10)
        .font("Helvetica-Bold")
        .text("EARNINGS", 50, tableTop)
        .fillColor("#64748b")
        .font("Helvetica")
        .text("Amount (₹)", 400, tableTop, { align: "right" });

      let currentY = tableTop + 20;

      const earnings = [
        ["Basic Salary", salary.basicSalary],
        ["House Rent Allowance (HRA)", salary.hra],
        ["Conveyance Allowance", salary.conveyance],
        ["Medical Allowance", salary.medicalAllowance],
        ["Special Allowance", salary.specialAllowance],
      ];

      earnings.forEach(([label, amount]) => {
        if (amount > 0) {
          doc
            .fillColor("#374151")
            .text(label, 50, currentY)
            .fillColor("#059669")
            .text(amount.toFixed(2), 400, currentY, { align: "right" });
          currentY += 15;
        }
      });

      // Gross salary
      doc
        .fillColor("#1e3a8a")
        .font("Helvetica-Bold")
        .text("Gross Salary", 50, currentY + 5)
        .text(salary.grossSalary.toFixed(2), 400, currentY + 5, {
          align: "right",
        });

      // Deductions section
      const deductionsTop = currentY + 30;

      doc
        .fillColor("#dc2626")
        .fontSize(10)
        .font("Helvetica-Bold")
        .text("DEDUCTIONS", 50, deductionsTop)
        .fillColor("#64748b")
        .font("Helvetica")
        .text("Amount (₹)", 400, deductionsTop, { align: "right" });

      currentY = deductionsTop + 20;

      const deductions = [
        ["Provident Fund (PF)", salary.pf],
        ["Professional Tax", salary.professionalTax],
        ["Tax Deducted at Source (TDS)", salary.tds],
        ["Other Deductions", salary.otherDeductions],
        [`Loss of Pay (${salary.lopDays || 0} days)`, salary.lopAmount],
        [`Late Deduction (${salary.lateMinutes || 0} min)`, salary.lateDeduction],
        [`Shortfall (${salary.shortfallMinutes || 0} min)`, salary.shortfallDeduction],
        [`Excess Break (${salary.excessBreakMinutes || 0} min × ₹${salary.excessBreakDeductionPerMinute || 0}/min)`, salary.breakPenalty],
        ["Loan / Advance Installment", salary.loanDeduction],
        ["Manual Adjustment", salary.manualAdjustment],
      ];

      deductions.forEach(([label, amount]) => {
        if (amount > 0) {
          doc
            .fillColor("#374151")
            .text(label, 50, currentY)
            .fillColor("#dc2626")
            .text(amount.toFixed(2), 400, currentY, { align: "right" });
          currentY += 15;
        }
      });

      // Total deductions
      doc
        .fillColor("#dc2626")
        .font("Helvetica-Bold")
        .text("Total Deductions", 50, currentY + 5)
        .text(salary.totalDeductions.toFixed(2), 400, currentY + 5, {
          align: "right",
        });

      // Net salary section
      const netSalaryTop = currentY + 30;

      doc
        .fillColor("#1e3a8a")
        .rect(50, netSalaryTop, doc.page.width - 100, 40)
        .fill()
        .fillColor("#ffffff")
        .fontSize(12)
        .font("Helvetica-Bold")
        .text("NET SALARY PAYABLE", 60, netSalaryTop + 15)
        .fontSize(14)
        .text(`₹ ${salary.netSalary.toFixed(2)}`, 400, netSalaryTop + 13, {
          align: "right",
        });

      // Footer with signatures
      const footerTop = doc.page.height - 120;

      doc
        .strokeColor("#e2e8f0")
        .moveTo(50, footerTop)
        .lineTo(doc.page.width - 50, footerTop)
        .stroke();

      // Signature areas
      const sigWidth = (doc.page.width - 100) / 3;

      ["Employee Signature", "HR Manager", "Authorized Signatory"].forEach(
        (label, index) => {
          const x = 50 + index * sigWidth;

          doc
            .fillColor("#64748b")
            .fontSize(9)
            .text(label, x, footerTop + 20, {
              width: sigWidth - 20,
              align: "center",
            })
            .strokeColor("#cbd5e1")
            .moveTo(x, footerTop + 50)
            .lineTo(x + sigWidth - 20, footerTop + 50)
            .stroke()
            .fontSize(8)
            .text("Name & Signature", x, footerTop + 60, {
              width: sigWidth - 20,
              align: "center",
            });
        }
      );

      // Final footer note
      doc
        .fillColor("#94a3b8")
        .fontSize(8)
        .text(
          "This is a computer generated document and does not require a physical signature.",
          0,
          doc.page.height - 30,
          { align: "center" }
        )
        .text(
          `Generated on: ${new Date().toLocaleDateString("en-IN", {
            day: "2-digit",
            month: "long",
            year: "numeric",
          })}`,
          0,
          doc.page.height - 20,
          { align: "center" }
        );

      doc.end();
    } catch (error) {
      reject(error);
    }
  });
};

// Generic PDF generator for reports
export const generatePDF = (data) => {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        margin: 50,
        size: "A4",
        info: {
          Title: data.title || "Report",
          Author: "Jain Impex",
          Subject: data.subtitle || "Generated Report",
        },
      });

      const buffers = [];
      doc.on("data", buffers.push.bind(buffers));
      doc.on("end", () => {
        const pdfData = Buffer.concat(buffers);
        resolve(pdfData);
      });

      // Add company header with background
      doc.fillColor("#1e3a8a").rect(0, 0, doc.page.width, 120).fill();

      // Add company logo
      try {
        const logoPath = path.join(__dirname, "../public/logo.jpeg");
        doc.image(logoPath, 50, 30, { width: 60, height: 45 });
      } catch (error) {
        console.log("Logo not found, continuing without it");
      }

      // Add company text
      doc
        .fillColor("#ffffff")
        .fontSize(24)
        .font("Helvetica-Bold")
        .text("JAIN IMPEX", 120, 40)
        .fontSize(12)
        .font("Helvetica")
        .text("Plumbing Solutions & Services", 120, 70)
        .text("123 Market Road, New Delhi - 110001", 120, 85)
        .text("GSTIN: 07ABCDE1234F125 | PAN: ABCDE1234F", 120, 100);

      // Report title
      doc
        .fillColor("#1e3a8a")
        .fontSize(18)
        .font("Helvetica-Bold")
        .text(data.title || "REPORT", 0, 140, { align: "center" })
        .fontSize(12)
        .font("Helvetica")
        .text(data.subtitle || "", 0, 160, { align: "center" });

      // Report info section
      const infoTop = 190;
      doc
        .fillColor("#f8fafc")
        .rect(50, infoTop, doc.page.width - 100, 60)
        .fill()
        .strokeColor("#e2e8f0")
        .rect(50, infoTop, doc.page.width - 100, 60)
        .stroke();

      doc
        .fillColor("#1e293b")
        .fontSize(10)
        .font("Helvetica-Bold")
        .text("Report Information", 60, infoTop + 10)
        .fontSize(9)
        .font("Helvetica")
        .text(`Generated At: ${data.generatedAt || new Date().toLocaleString()}`, 60, infoTop + 25)
        .text(`Total Records: ${data.data?.length || 0}`, 60, infoTop + 40);

      // Filters section
      if (data.filters) {
        const filtersTop = infoTop + 80;
        doc
          .fillColor("#f8fafc")
          .rect(50, filtersTop, doc.page.width - 100, 40)
          .fill()
          .strokeColor("#e2e8f0")
          .rect(50, filtersTop, doc.page.width - 100, 40)
          .stroke();

        doc
          .fillColor("#1e293b")
          .fontSize(10)
          .font("Helvetica-Bold")
          .text("Applied Filters", 60, filtersTop + 10)
          .fontSize(9)
          .font("Helvetica");

        let filterY = filtersTop + 25;
        Object.entries(data.filters).forEach(([key, value]) => {
          if (value && value !== 'All') {
            doc.text(`${key}: ${value}`, 60, filterY);
            filterY += 12;
          }
        });
      }

      // Data table
      if (data.data && data.data.length > 0) {
        const tableTop = (data.filters ? infoTop + 140 : infoTop + 80);

        // Define optimal column widths for better readability
        const columnWidths = {
          'Name': 90,
          'Username': 80,
          'Email': 120,
          'Phone': 80,
          'Role': 90,
          'Status': 60,
          'Location': 80,
          'Permissions': 60,
          'Regions': 60,
          'Created': 80,
          'Last Login': 100
        };

        const headers = Object.keys(data.data[0]);
        const totalWidth = Object.values(columnWidths).reduce((sum, width) => sum + width, 0);
        const startX = Math.max(30, (doc.page.width - totalWidth) / 2);

        // Draw table headers with proper styling
        doc
          .fillColor("#1e3a8a")
          .fontSize(9)
          .font("Helvetica-Bold");

        let currentX = startX;
        headers.forEach((header, index) => {
          const width = columnWidths[header] || 80;

          // Draw header background
          doc.fillColor("#e3f2fd")
            .rect(currentX, tableTop, width, 18)
            .fill();

          // Draw header border
          doc.strokeColor("#1e3a8a")
            .rect(currentX, tableTop, width, 18)
            .stroke();

          // Draw header text
          doc.fillColor("#1e3a8a")
            .text(header, currentX + 4, tableTop + 5, {
              width: width - 8,
              align: 'left'
            });

          currentX += width;
        });

        // Table rows with better formatting
        let currentY = tableTop + 18;
        doc.fontSize(7).font("Helvetica");

        data.data.forEach((row, rowIndex) => {
          // Check if we need a new page
          if (currentY > doc.page.height - 80) {
            doc.addPage();
            currentY = 50;
          }

          // Alternate row colors for better readability
          const isEvenRow = rowIndex % 2 === 0;
          if (isEvenRow) {
            doc.fillColor("#f8f9fa")
              .rect(startX, currentY, totalWidth, 16)
              .fill();
          }

          currentX = startX;
          headers.forEach((header, colIndex) => {
            const width = columnWidths[header] || 80;
            let value = row[header] || '';

            // Truncate long values to prevent wrapping
            if (header === 'Email' && value.length > 20) {
              value = value.substring(0, 17) + '...';
            } else if (header === 'Last Login' && value.length > 15) {
              value = value.substring(0, 12) + '...';
            } else if (header === 'Phone' && value.length > 12) {
              value = value.substring(0, 9) + '...';
            }

            // Draw cell border
            doc.strokeColor("#dee2e6")
              .rect(currentX, currentY, width, 16)
              .stroke();

            // Draw cell text
            doc.fillColor("#495057")
              .text(String(value), currentX + 3, currentY + 4, {
                width: width - 6,
                align: 'left'
              });

            currentX += width;
          });

          currentY += 16;
        });
      } else {
        // No data message
        const noDataTop = (data.filters ? infoTop + 140 : infoTop + 80);
        doc
          .fillColor("#64748b")
          .fontSize(12)
          .font("Helvetica")
          .text("No data available for the selected criteria", 0, noDataTop, { align: "center" });
      }

      // Footer
      const footerTop = doc.page.height - 60;
      doc
        .strokeColor("#e2e8f0")
        .moveTo(50, footerTop)
        .lineTo(doc.page.width - 50, footerTop)
        .stroke()
        .fillColor("#94a3b8")
        .fontSize(8)
        .text("This is a computer generated document and does not require a physical signature.", 0, footerTop + 10, { align: "center" })
        .text(`Generated on: ${new Date().toLocaleDateString("en-IN", { day: "2-digit", month: "long", year: "numeric" })}`, 0, footerTop + 25, { align: "center" });

      doc.end();
    } catch (error) {
      reject(error);
    }
  });
};

// Generate Invoice PDF - Matching web invoice format
const COMPANY_DISPLAY_NAMES = {
  'jain-impex': 'Jain Impex',
  'ridhi': 'Ridhi Build Mart',
  'shree-jain-impex': 'Shree Jain Impex',
  'vinod-personal': 'Vinod Personal',
  'naman-personal': 'Naman Personal',
};

const COMPANY_LOGO_FILES = {
  'jain-impex': 'logo.jpeg',
  'ridhi': 'ridhi-logo.png',
  'shree-jain-impex': 'shree-jain-impex-logo.png',
  'vinod-personal': 'vp-logo.png',
  'naman-personal': 'np-logo.png',
};

const fmtPdfAmt = (amount) => {
  const num = Number(amount) || 0;
  return `Rs. ${num.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

const fmtPdfDate = (d) => {
  if (!d) return '-';
  try {
    return new Date(d).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return '-';
  }
};

export const generateInvoicePDF = (invoice, { company } = {}) => {
  return new Promise((resolve, reject) => {
    try {
      const companyName = COMPANY_DISPLAY_NAMES[company] || 'Jain Impex';
      const doc = new PDFDocument({
        margin: 36,
        size: "A4",
        info: {
          Title: `Invoice - ${invoice.invoiceNumber || ''}`,
          Author: companyName,
          Subject: `Invoice for ${invoice.customerName || invoice.dealerName || invoice.dealerCode || ''}`,
        },
      });

      const buffers = [];
      doc.on("data", buffers.push.bind(buffers));
      doc.on("end", () => {
        const pdfData = Buffer.concat(buffers);
        resolve(pdfData);
      });

      const margin = 36;
      const pageWidth = doc.page.width;
      const contentWidth = pageWidth - margin * 2; // 523pt on A4
      const primaryColor = "#3D2B8A";
      const mutedColor = "#64748b";
      const borderColor = "#cbd5e1";
      const lightBg = "#f8fafc";

      let currentY = margin;

      // Top Banner Header
      doc
        .fillColor(primaryColor)
        .rect(margin, currentY, contentWidth, 62)
        .fill();

      // Company-specific Logo on white badge inside banner
      let titleStartX = margin + 16;
      try {
        const logoFile = COMPANY_LOGO_FILES[company] || 'logo.jpeg';
        const logoPath = path.join(__dirname, "../public", logoFile);
        doc
          .fillColor("#ffffff")
          .roundedRect(margin + 12, currentY + 9, 44, 44, 6)
          .fill();
        doc.image(logoPath, margin + 15, currentY + 12, {
          fit: [38, 38],
          align: "center",
          valign: "center",
        });
        titleStartX = margin + 68;
      } catch {
        // Ignore missing logo
      }

      doc
        .fillColor("#ffffff")
        .font("Helvetica-Bold")
        .fontSize(16)
        .text(companyName.toUpperCase(), titleStartX, currentY + 14, { width: 270 });

      doc
        .font("Helvetica")
        .fontSize(9)
        .fillColor("#e2e8f0")
        .text("TAX INVOICE", titleStartX, currentY + 36, { width: 270 });

      doc
        .fillColor("#ffffff")
        .font("Helvetica-Bold")
        .fontSize(13)
        .text(invoice.invoiceNumber || "DRAFT", margin + 300, currentY + 14, {
          width: contentWidth - 312,
          align: "right",
        });

      doc
        .font("Helvetica")
        .fontSize(9)
        .fillColor("#e2e8f0")
        .text(`Date: ${fmtPdfDate(invoice.invoiceDate)}`, margin + 300, currentY + 36, {
          width: contentWidth - 312,
          align: "right",
        });

      currentY += 74;

      // Two-Column Meta Cards: Left = Invoice Details, Right = Bill To
      const colGap = 14;
      const boxWidth = (contentWidth - colGap) / 2;
      const leftX = margin;
      const rightX = margin + boxWidth + colGap;

      const customerName =
        invoice.customerName || invoice.dealer?.name || invoice.dealerName || "-";
      const customerAddress =
        invoice.customerAddress || invoice.dealer?.address || "";
      const customerPhone =
        invoice.customerPhone || invoice.dealer?.phone || "";
      const customerEmail =
        invoice.customerEmail || invoice.dealer?.email || "";
      const customerGST =
        invoice.customerGST || invoice.dealer?.gst || "";
      const orderNo =
        invoice.salesOrder?.orderNumber || invoice.salesOrderNumber || "";

      // Measure right box height dynamically so address never overlaps phone/GST
      const billToLines = [];
      if (customerAddress) billToLines.push(customerAddress);
      if (customerPhone) billToLines.push(`Phone: ${customerPhone}`);
      if (customerEmail) billToLines.push(`Email: ${customerEmail}`);
      if (customerGST) billToLines.push(`GSTIN: ${customerGST}`);
      const billToDetailText = billToLines.join("\n") || "Address not available";

      doc.font("Helvetica-Bold").fontSize(10);
      const custNameHeight = doc.heightOfString(customerName, { width: boxWidth - 20 });
      doc.font("Helvetica").fontSize(8.5);
      const custDetailHeight = doc.heightOfString(billToDetailText, {
        width: boxWidth - 20,
        lineGap: 2,
      });

      const leftRows = [
        ["Invoice No", invoice.invoiceNumber || "-"],
        ["Invoice Date", fmtPdfDate(invoice.invoiceDate)],
      ];
      if (orderNo) leftRows.push(["Order No", orderNo]);
      if (invoice.creditDays != null) leftRows.push(["Credit Terms", `${invoice.creditDays} days`]);
      if (invoice.dueDate) leftRows.push(["Due Date", fmtPdfDate(invoice.dueDate)]);
      leftRows.push(["Payment Status", invoice.paymentStatus || "Pending"]);

      const leftBoxContentHeight = 24 + leftRows.length * 14 + 8;
      const rightBoxContentHeight = 24 + custNameHeight + 4 + custDetailHeight + 10;
      const metaBoxHeight = Math.max(leftBoxContentHeight, rightBoxContentHeight, 92);

      // Draw Left Box
      doc
        .fillColor(lightBg)
        .rect(leftX, currentY, boxWidth, metaBoxHeight)
        .fill()
        .strokeColor(borderColor)
        .lineWidth(0.75)
        .rect(leftX, currentY, boxWidth, metaBoxHeight)
        .stroke();

      doc
        .fillColor(primaryColor)
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .text("INVOICE DETAILS", leftX + 10, currentY + 8);

      let ly = currentY + 24;
      leftRows.forEach(([label, val]) => {
        doc
          .fillColor(mutedColor)
          .font("Helvetica")
          .fontSize(8.5)
          .text(label, leftX + 10, ly, { width: 85 });
        doc
          .fillColor("#0f172a")
          .font("Helvetica-Bold")
          .fontSize(8.5)
          .text(String(val), leftX + 95, ly, {
            width: boxWidth - 105,
            align: "right",
          });
        ly += 14;
      });

      // Draw Right Box
      doc
        .fillColor(lightBg)
        .rect(rightX, currentY, boxWidth, metaBoxHeight)
        .fill()
        .strokeColor(borderColor)
        .lineWidth(0.75)
        .rect(rightX, currentY, boxWidth, metaBoxHeight)
        .stroke();

      doc
        .fillColor(primaryColor)
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .text("BILL TO", rightX + 10, currentY + 8);

      doc
        .fillColor("#0f172a")
        .font("Helvetica-Bold")
        .fontSize(10)
        .text(customerName, rightX + 10, currentY + 24, { width: boxWidth - 20 });

      doc
        .fillColor("#334155")
        .font("Helvetica")
        .fontSize(8.5)
        .text(billToDetailText, rightX + 10, currentY + 24 + custNameHeight + 4, {
          width: boxWidth - 20,
          lineGap: 2,
        });

      currentY += metaBoxHeight + 14;

      // Items Table Columns (Total = 523pt)
      const cols = [
        { key: "sno", label: "#", width: 24, align: "center" },
        { key: "item", label: "Product / Code / HSN", width: 179, align: "left" },
        { key: "unit", label: "Unit", width: 34, align: "center" },
        { key: "qty", label: "Qty", width: 36, align: "right" },
        { key: "rate", label: "Rate", width: 58, align: "right" },
        { key: "disc", label: "Disc%", width: 42, align: "right" },
        { key: "gst", label: "GST%", width: 38, align: "right" },
        { key: "taxable", label: "Taxable", width: 56, align: "right" },
        { key: "total", label: "Total", width: 56, align: "right" },
      ];

      let cx = margin;
      cols.forEach((c) => {
        c.x = cx;
        cx += c.width;
      });

      const drawTableHeader = (y) => {
        const headerH = 24;
        doc
          .fillColor(primaryColor)
          .rect(margin, y, contentWidth, headerH)
          .fill();

        doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(8);
        cols.forEach((c) => {
          doc.text(c.label, c.x + 4, y + 8, {
            width: c.width - 8,
            align: c.align,
          });
        });
        return y + headerH;
      };

      currentY = drawTableHeader(currentY);

      const items = Array.isArray(invoice.items) ? invoice.items : [];
      if (items.length === 0) {
        doc
          .strokeColor(borderColor)
          .rect(margin, currentY, contentWidth, 26)
          .stroke();
        doc
          .fillColor(mutedColor)
          .font("Helvetica")
          .fontSize(9)
          .text("No items in this invoice", margin + 10, currentY + 8);
        currentY += 26;
      } else {
        items.forEach((item, index) => {
          const productName = item.productName || item.product?.itemName || "Product";
          const code = item.productCode || item.product?.productCode || "";
          const hsn = item.HSNCode || item.product?.HSNCode || "";
          const unit = item.unit || item.product?.unit || "PCS";
          const subParts = [];
          if (code) subParts.push(`Code: ${code}`);
          if (hsn) subParts.push(`HSN: ${hsn}`);
          if (item.isSchemeFreeItem) subParts.push("FREE SCHEME");
          const subText = subParts.join("  |  ");

          const itemColWidth = cols[1].width - 8;
          doc.font("Helvetica-Bold").fontSize(8.5);
          const nameH = doc.heightOfString(productName, { width: itemColWidth });
          let subH = 0;
          if (subText) {
            doc.font("Helvetica").fontSize(7);
            subH = doc.heightOfString(subText, { width: itemColWidth }) + 2;
          }
          const rowH = Math.max(24, nameH + subH + 10);

          // Paginate cleanly without overlapping footer
          if (currentY + rowH > doc.page.height - 90) {
            doc.addPage();
            currentY = margin;
            currentY = drawTableHeader(currentY);
          }

          if (index % 2 === 1) {
            doc
              .fillColor("#f8fafc")
              .rect(margin, currentY, contentWidth, rowH)
              .fill();
          }

          doc
            .strokeColor("#e2e8f0")
            .lineWidth(0.5)
            .rect(margin, currentY, contentWidth, rowH)
            .stroke();

          const quantity = Number(item.quantity) || 0;
          const unitPrice = Number(item.unitPrice) || 0;
          const gstPercent = Number(item.gst) || 0;
          const discPct =
            item.effectiveDiscountPercentage != null
              ? Number(item.effectiveDiscountPercentage)
              : (Number(item.discountPercentage) || 0) + (Number(item.dealerExtraDiscount) || 0);

          const baseAmount = quantity * unitPrice;
          const discountAmount =
            item.discountAmount != null
              ? Number(item.discountAmount)
              : (baseAmount * discPct) / 100;
          const taxableAmount = Math.max(0, baseAmount - discountAmount);
          const gstAmount =
            item.gstAmount != null
              ? Number(item.gstAmount)
              : (taxableAmount * gstPercent) / 100;
          const itemTotal =
            item.totalPrice != null ? Number(item.totalPrice) : taxableAmount + gstAmount;

          const textY = currentY + 5;

          doc
            .fillColor(mutedColor)
            .font("Helvetica")
            .fontSize(8)
            .text(String(index + 1), cols[0].x + 4, textY, {
              width: cols[0].width - 8,
              align: "center",
            });

          doc
            .fillColor("#0f172a")
            .font("Helvetica-Bold")
            .fontSize(8.5)
            .text(productName, cols[1].x + 4, textY, { width: itemColWidth });

          if (subText) {
            doc
              .fillColor(mutedColor)
              .font("Helvetica")
              .fontSize(7)
              .text(subText, cols[1].x + 4, textY + nameH + 2, { width: itemColWidth });
          }

          doc.fillColor("#334155").font("Helvetica").fontSize(8);
          doc.text(unit, cols[2].x + 4, textY, { width: cols[2].width - 8, align: "center" });
          doc.text(String(quantity), cols[3].x + 4, textY, { width: cols[3].width - 8, align: "right" });
          doc.text(fmtPdfAmt(unitPrice), cols[4].x + 4, textY, { width: cols[4].width - 8, align: "right" });
          doc.text(discPct > 0 ? `${discPct.toFixed(1)}%` : "-", cols[5].x + 4, textY, {
            width: cols[5].width - 8,
            align: "right",
          });
          doc.text(`${gstPercent}%`, cols[6].x + 4, textY, { width: cols[6].width - 8, align: "right" });
          doc.text(fmtPdfAmt(taxableAmount), cols[7].x + 4, textY, {
            width: cols[7].width - 8,
            align: "right",
          });

          doc
            .fillColor(primaryColor)
            .font("Helvetica-Bold")
            .fontSize(8)
            .text(fmtPdfAmt(itemTotal), cols[8].x + 4, textY, {
              width: cols[8].width - 8,
              align: "right",
            });

          currentY += rowH;
        });
      }

      // Service Charges Section (if any)
      const serviceCharges = Array.isArray(invoice.serviceCharges) ? invoice.serviceCharges : [];
      if (serviceCharges.length > 0) {
        currentY += 12;
        if (currentY + 50 > doc.page.height - 90) {
          doc.addPage();
          currentY = margin;
        }
        doc
          .fillColor(primaryColor)
          .font("Helvetica-Bold")
          .fontSize(9.5)
          .text("Service / Additional Charges", margin, currentY);
        currentY += 14;

        serviceCharges.forEach((sc) => {
          const scH = 20;
          if (currentY + scH > doc.page.height - 90) {
            doc.addPage();
            currentY = margin;
          }
          doc
            .fillColor(lightBg)
            .rect(margin, currentY, contentWidth, scH)
            .fill()
            .strokeColor("#e2e8f0")
            .rect(margin, currentY, contentWidth, scH)
            .stroke();

          doc
            .fillColor("#0f172a")
            .font("Helvetica")
            .fontSize(8.5)
            .text(
              `${sc.chargeName || "Service Charge"}${sc.sacCode ? ` (SAC: ${sc.sacCode})` : ""}`,
              margin + 8,
              currentY + 6,
              { width: 320 }
            );
          doc
            .fillColor("#0f172a")
            .font("Helvetica-Bold")
            .fontSize(8.5)
            .text(fmtPdfAmt(sc.totalAmount ?? sc.amount), margin + 330, currentY + 6, {
              width: contentWidth - 338,
              align: "right",
            });
          currentY += scH;
        });
      }

      // Financial Summary Box
      const subtotal = Number(invoice.subtotal) || items.reduce((s, i) => s + (Number(i.quantity) || 0) * (Number(i.unitPrice) || 0), 0);
      const totalDiscount = Number(invoice.totalDiscount) || 0;
      const totalGst = Number(invoice.totalGst) || 0;
      const serviceChargesTotal = Number(invoice.serviceChargesTotal) || 0;
      const totalAmount = Number(invoice.totalAmount) || 0;
      const paidAmount = Number(invoice.paidAmount) || 0;
      const balanceDue = Math.max(0, totalAmount - paidAmount);

      const summaryRows = [["Subtotal", fmtPdfAmt(subtotal), "#0f172a"]];
      if (totalDiscount > 0) summaryRows.push(["Total Discount", `- ${fmtPdfAmt(totalDiscount)}`, "#16a34a"]);
      if (serviceChargesTotal > 0) summaryRows.push(["Service Charges", fmtPdfAmt(serviceChargesTotal), "#0f172a"]);
      summaryRows.push(["GST", fmtPdfAmt(totalGst), "#0f172a"]);

      const extraPaymentRows = [];
      if (paidAmount > 0) extraPaymentRows.push(["Paid Amount", fmtPdfAmt(paidAmount), "#16a34a"]);
      if (balanceDue > 0) extraPaymentRows.push(["Balance Due", fmtPdfAmt(balanceDue), "#dc2626"]);

      const summaryBoxH =
        10 + summaryRows.length * 16 + 26 + extraPaymentRows.length * 16 + 8;

      currentY += 14;
      if (currentY + summaryBoxH + 60 > doc.page.height - margin) {
        doc.addPage();
        currentY = margin;
      }

      const summaryWidth = 240;
      const summaryX = margin + contentWidth - summaryWidth;

      doc
        .fillColor(lightBg)
        .rect(summaryX, currentY, summaryWidth, summaryBoxH)
        .fill()
        .strokeColor(borderColor)
        .lineWidth(0.75)
        .rect(summaryX, currentY, summaryWidth, summaryBoxH)
        .stroke();

      let sy = currentY + 10;
      summaryRows.forEach(([label, val, color]) => {
        doc
          .fillColor(mutedColor)
          .font("Helvetica")
          .fontSize(9)
          .text(label, summaryX + 12, sy, { width: 110 });
        doc
          .fillColor(color)
          .font("Helvetica-Bold")
          .fontSize(9)
          .text(val, summaryX + 120, sy, { width: summaryWidth - 132, align: "right" });
        sy += 16;
      });

      // Grand Total Highlight Row
      doc
        .fillColor(primaryColor)
        .rect(summaryX, sy, summaryWidth, 24)
        .fill();
      doc
        .fillColor("#ffffff")
        .font("Helvetica-Bold")
        .fontSize(10)
        .text("Grand Total", summaryX + 12, sy + 7, { width: 110 });
      doc
        .text(fmtPdfAmt(totalAmount), summaryX + 120, sy + 7, {
          width: summaryWidth - 132,
          align: "right",
        });
      sy += 28;

      extraPaymentRows.forEach(([label, val, color]) => {
        doc
          .fillColor(mutedColor)
          .font("Helvetica")
          .fontSize(9)
          .text(label, summaryX + 12, sy, { width: 110 });
        doc
          .fillColor(color)
          .font("Helvetica-Bold")
          .fontSize(9)
          .text(val, summaryX + 120, sy, { width: summaryWidth - 132, align: "right" });
        sy += 16;
      });

      // Footer
      currentY += summaryBoxH + 22;
      if (currentY + 50 > doc.page.height - margin) {
        doc.addPage();
        currentY = margin;
      }

      if (invoice.totalPoints > 0) {
        doc
          .fillColor("#854d0e")
          .font("Helvetica-Bold")
          .fontSize(9.5)
          .text(`Points Earned: ${Number(invoice.totalPoints).toLocaleString('en-IN')}`, margin, currentY, {
            width: contentWidth,
            align: "center",
          });
        currentY += 16;
      }

      doc
        .fillColor("#0f172a")
        .font("Helvetica-Bold")
        .fontSize(10)
        .text("Thank you for your business!", margin, currentY, {
          width: contentWidth,
          align: "center",
        });

      currentY += 14;
      doc
        .fillColor(mutedColor)
        .font("Helvetica")
        .fontSize(8)
        .text(
          `This is a computer-generated invoice from ${companyName} and does not require a physical signature.`,
          margin,
          currentY,
          { width: contentWidth, align: "center" }
        );

      doc.end();
    } catch (error) {
      reject(error);
    }
  });
};