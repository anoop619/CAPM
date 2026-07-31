const cds = require('@sap/cds');
const iflow = require('./lib/iflow');
const { persistResult } = require('./lib/persist');

module.exports = class InvoiceService extends cds.ApplicationService {
  async init() {
    const { Uploads, UploadItems, ExtractedFields } = this.entities;

    /** Re-poll DOX (via the iFlow) and refresh stored results. */
    this.on('refreshStatus', Uploads, async req => {
      const id = req.params[0]?.ID || req.params[0];
      const row = await SELECT.one.from(Uploads).where({ ID: id });
      if (!row) return req.error(404, `Upload ${id} not found`);
      if (!row.doxJobId) return 'No DOX job id on this document yet.';

      let result;
      try {
        result = await iflow.fetchResult(row.doxJobId);
      } catch (e) {
        await UPDATE(Uploads).set({ status: 'FAILED', statusMessage: errText(e) }).where({ ID: id });
        return `Failed: ${errText(e)}`;
      }
      await applyResult(id, result);
      return `Status: ${result?.status || 'UNKNOWN'}`;
    });

    /** Ask the iFlow to post this invoice to S/4HANA. */
    this.on('postToS4', Uploads, async req => {
      const id = req.params[0]?.ID || req.params[0];
      const row = await SELECT.one.from(Uploads).where({ ID: id });
      if (!row) return req.error(404, `Upload ${id} not found`);
      try {
        const s4 = await iflow.postToS4(row.doxJobId, { fileName: row.fileName });
        await UPDATE(Uploads).set({
          supplierInvoice: s4.supplierInvoice || null,
          fiscalYear: s4.fiscalYear || null,
          companyCode: s4.companyCode || null,
          postingDate: s4.postingDate || null,
          invoicingParty: s4.invoicingParty || null,
          s4Message: s4.message || 'Posted',
          status: s4.supplierInvoice ? 'POSTED' : row.status,
          postedAt: new Date().toISOString()
        }).where({ ID: id });
        return s4.supplierInvoice ? `Posted as ${s4.supplierInvoice}/${s4.fiscalYear}` : (s4.message || 'No document number returned');
      } catch (e) {
        await UPDATE(Uploads).set({ s4Message: errText(e) }).where({ ID: id });
        return `S/4 posting failed: ${errText(e)}`;
      }
    });

    /** Shared: write a DOX result onto an upload row. */
    async function applyResult(id, result) {
      return persistResult({ Uploads, UploadItems, ExtractedFields }, id, result);
    }

    // expose for the express upload route
    this.applyResult = applyResult;

    await super.init();
  }
};

function errText(e) {
  return e?.response?.data?.error?.message?.value
      || e?.response?.data?.message
      || (typeof e?.response?.data === 'string' ? e.response.data.slice(0, 300) : null)
      || e?.message
      || 'Unknown error';
}
