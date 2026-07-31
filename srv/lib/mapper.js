/** Turn a raw DOX result into flat rows for the CAP entities. */

function toMap(arr) {
  const m = {};
  (arr || []).forEach(f => { m[f.name] = f.value; });
  return m;
}

function num(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function date(v) {
  if (!v) return null;
  const d = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
}

/**
 * @returns { header, items, fields, overallConfidence, minConfidence }
 */
function parseExtraction(result) {
  const ex = (result && result.extraction) || {};
  const headerFields = ex.headerFields || [];
  const lineItems = ex.lineItems || [];

  const h = toMap(headerFields);
  const fields = [];
  const confs = [];

  headerFields.forEach(f => {
    if (typeof f.confidence === 'number') confs.push(f.confidence);
    fields.push({
      fieldGroup: 'header',
      lineNo: null,
      name: f.name,
      value: f.value == null ? '' : String(f.value),
      confidence: typeof f.confidence === 'number' ? f.confidence : null
    });
  });

  const items = lineItems.map((li, idx) => {
    const m = toMap(li);
    const itemConfs = [];
    li.forEach(f => {
      if (typeof f.confidence === 'number') { confs.push(f.confidence); itemConfs.push(f.confidence); }
      fields.push({
        fieldGroup: 'lineItem',
        lineNo: idx + 1,
        name: f.name,
        value: f.value == null ? '' : String(f.value),
        confidence: typeof f.confidence === 'number' ? f.confidence : null
      });
    });
    return {
      itemNo: idx + 1,
      description: m.description || null,
      quantity: num(m.quantity),
      unitPrice: num(m.unitPrice),
      netAmount: num(m.netAmount),
      materialNumber: m.materialNumber || null,
      purchaseOrder: m.purchaseOrderNumber || h.purchaseOrderNumber || null,
      purchaseOrderItem: m.purchaseOrderItem || null,
      confidence: itemConfs.length ? avg(itemConfs) : null
    };
  });

  const header = {
    supplierName: h.senderName || null,
    supplierTaxId: h.taxId || null,
    invoiceNumber: h.documentNumber || null,
    documentDate: date(h.documentDate),
    netAmount: num(h.netAmount),
    taxAmount: num(h.taxAmount),
    grossAmount: num(h.grossAmount),
    currency: h.currencyCode || null,
    purchaseOrder: h.purchaseOrderNumber || null
  };

  return {
    header,
    items,
    fields,
    overallConfidence: confs.length ? round4(avg(confs)) : null,
    minConfidence: confs.length ? round4(Math.min(...confs)) : null
  };
}

const avg = a => a.reduce((s, x) => s + x, 0) / a.length;
const round4 = n => Math.round(n * 10000) / 10000;

module.exports = { parseExtraction };
