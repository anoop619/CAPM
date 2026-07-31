const { parseExtraction } = require('./mapper');

/**
 * Write a DOX/iFlow result onto an Uploads row.
 * Accepts the consolidated response of a single-call iFlow, or a status-poll response.
 */
async function persistResult(entities, id, result) {
  const { Uploads, UploadItems, ExtractedFields } = entities;
  const status = (result && (result.status || result.doxStatus)) || 'PENDING';

  // still extracting -> just record the state
  if (status !== 'DONE' && !result?.extraction) {
    await UPDATE(Uploads)
      .set({ status, statusMessage: result?.message || result?.error || null })
      .where({ ID: id });
    return status;
  }

  const { header, items, fields, overallConfidence, minConfidence } = parseExtraction(result);

  await DELETE.from(UploadItems).where({ parent_ID: id });
  await DELETE.from(ExtractedFields).where({ parent_ID: id });

  await UPDATE(Uploads).set({
    ...header,
    status: 'DONE',
    statusMessage: null,
    overallConfidence,
    minConfidence
  }).where({ ID: id });

  if (items.length)  await INSERT.into(UploadItems).entries(items.map(i => ({ ...i, parent_ID: id })));
  if (fields.length) await INSERT.into(ExtractedFields).entries(fields.map(f => ({ ...f, parent_ID: id })));

  // S/4 posting result - the single-call iFlow returns this in the same response
  const s4 = result.s4 || result.S4 || result.s4Result || null;
  if (s4 && (s4.supplierInvoice || s4.SupplierInvoice)) {
    await UPDATE(Uploads).set({
      supplierInvoice: s4.supplierInvoice || s4.SupplierInvoice,
      fiscalYear:      s4.fiscalYear      || s4.FiscalYear      || null,
      companyCode:     s4.companyCode     || s4.CompanyCode     || null,
      postingDate:     s4.postingDate     || s4.PostingDate     || null,
      invoicingParty:  s4.invoicingParty  || s4.InvoicingParty  || null,
      s4Message:       s4.message || 'Posted by iFlow',
      status: 'POSTED',
      postedAt: new Date().toISOString()
    }).where({ ID: id });
    return 'POSTED';
  }

  // iFlow reported a posting error but extraction succeeded
  if (s4 && (s4.error || s4.message)) {
    await UPDATE(Uploads).set({ s4Message: String(s4.error || s4.message).slice(0, 900) }).where({ ID: id });
  }
  return 'DONE';
}

module.exports = { persistResult };
