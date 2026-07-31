/**
 * Thin client for the CPI integration flow.
 *
 * The iFlow does the heavy lifting:
 *   POST <IFLOW_URL>            multipart/form-data  file + options  -> submits to DOX
 *   GET  <IFLOW_STATUS_URL>?jobId=...                               -> returns DOX result + S/4 posting result
 *
 * Auth: OAuth2 client credentials against the Process Integration Runtime service key.
 */
const axios = require('axios');
const FormData = require('form-data');

let cachedToken = null;
let cachedTokenExp = 0;
let cachedDoxToken = null;
let cachedDoxTokenExp = 0;
let cachedSchemas = null;
let cachedSchemasAt = 0;

function cfg() {
  return {
    tokenUrl:  process.env.CPI_TOKEN_URL,
    clientId:  process.env.CPI_CLIENT_ID,
    clientSecret: process.env.CPI_CLIENT_SECRET,
    uploadUrl: process.env.IFLOW_UPLOAD_URL,
    statusUrl: process.env.IFLOW_STATUS_URL,
    postUrl:   process.env.IFLOW_POST_URL,
    doxBaseUrl: process.env.DOX_BASE_URL,
    doxClientId: process.env.DOX_CLIENT_ID || 'c_00',
    // 'single' = one iFlow does upload -> DOX -> poll -> post to S/4 and returns everything
    // 'split'  = separate upload / status / post endpoints
    mode: (process.env.IFLOW_MODE || 'single').toLowerCase(),
    timeout: Number(process.env.IFLOW_TIMEOUT_MS || 300000),
    // schema list: either an iFlow passthrough endpoint, or DOX called directly
    schemasUrl: process.env.IFLOW_SCHEMAS_URL,
    doxTokenUrl: process.env.DOX_TOKEN_URL,
    doxOauthClientId: process.env.DOX_OAUTH_CLIENT_ID,
    doxOauthClientSecret: process.env.DOX_OAUTH_CLIENT_SECRET,
    schemaCacheTtl: Number(process.env.SCHEMA_CACHE_TTL_MS || 300000),
    mock: String(process.env.MOCK_MODE || 'false').toLowerCase() === 'true'
  };
}

async function getToken() {
  const c = cfg();
  const now = Date.now();
  if (cachedToken && now < cachedTokenExp - 60_000) return cachedToken;

  const body = new URLSearchParams({ grant_type: 'client_credentials' });
  const res = await axios.post(c.tokenUrl, body.toString(), {
    auth: { username: c.clientId, password: c.clientSecret },
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 20000
  });
  cachedToken = res.data.access_token;
  cachedTokenExp = now + (res.data.expires_in || 3600) * 1000;
  return cachedToken;
}

/** OAuth token for the DOX service itself (used only to read the schema list). */
async function getDoxToken() {
  const c = cfg();
  const now = Date.now();
  if (cachedDoxToken && now < cachedDoxTokenExp - 60_000) return cachedDoxToken;
  if (!c.doxTokenUrl || !c.doxOauthClientId) throw new Error('DOX OAuth is not configured');

  const body = new URLSearchParams({ grant_type: 'client_credentials' });
  const res = await axios.post(c.doxTokenUrl, body.toString(), {
    auth: { username: c.doxOauthClientId, password: c.doxOauthClientSecret },
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 20000
  });
  cachedDoxToken = res.data.access_token;
  cachedDoxTokenExp = now + (res.data.expires_in || 3600) * 1000;
  return cachedDoxToken;
}

/** Normalise whatever DOX/iFlow returns into { schemaId, schemaName, documentType, description }. */
function normaliseSchemas(payload) {
  const list = payload?.schemas || payload?.value || (Array.isArray(payload) ? payload : []);
  return list.map(s => ({
    schemaId:     s.id || s.schemaId || s.schemaID || null,
    schemaName:   s.name || s.schemaName || null,
    documentType: s.documentType || s.docType || null,
    clientId:     s.clientId || null,
    description:  s.description || [s.documentType, s.schemaDescription].filter(Boolean).join(' - ') || null,
    isDefault:    (s.name || s.schemaName) === 'SAP_invoice_schema'
  })).filter(s => s.schemaName);
}

/**
 * Read the schema list.
 *   1. IFLOW_SCHEMAS_URL   - an iFlow that proxies GET /schemas (keeps DOX creds in CPI)
 *   2. DOX direct          - GET <DOX_BASE_URL>/document-information-extraction/v1/schemas
 * Result is cached for SCHEMA_CACHE_TTL_MS.
 */
async function fetchSchemas({ force = false } = {}) {
  const c = cfg();
  const now = Date.now();
  if (!force && cachedSchemas && (now - cachedSchemasAt) < c.schemaCacheTtl) {
    return { schemas: cachedSchemas, source: 'cache' };
  }

  if (c.mock) {
    cachedSchemas = normaliseSchemas({ schemas: [
      { id: 'cf8cc8a9-1eee-42d9-9a3e-507a61baac23', name: 'SAP_invoice_schema',       documentType: 'invoice',       description: 'SAP standard invoice schema' },
      { id: 'a1b2c3d4-0000-0000-0000-000000000001', name: 'SAP_purchaseOrder_schema', documentType: 'purchaseOrder', description: 'SAP standard purchase order schema' },
      { id: 'a1b2c3d4-0000-0000-0000-000000000002', name: 'ZINVOICE_CUSTOM',          documentType: 'invoice',       description: 'Custom cloned invoice schema', clientId: 'c_00' }
    ]});
    cachedSchemasAt = now;
    return { schemas: cachedSchemas, source: 'mock' };
  }

  let payload, source;
  if (c.schemasUrl) {
    const token = await getToken();                       // CPI token - iFlow proxy
    const res = await axios.get(c.schemasUrl, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, timeout: 30000
    });
    payload = res.data; source = 'iflow';
  } else {
    const token = await getDoxToken();                    // DOX token - direct call
    const url = `${String(c.doxBaseUrl).replace(/\/$/, '')}/document-information-extraction/v1/schemas`;
    const res = await axios.get(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      params: c.doxClientId ? { clientId: c.doxClientId } : undefined,
      timeout: 30000
    });
    payload = res.data; source = 'dox';
  }

  cachedSchemas = normaliseSchemas(payload);
  cachedSchemasAt = now;
  return { schemas: cachedSchemas, source };
}

/** Build the DOX deep link shown to the user for a job. */
function doxLink(jobId) {
  const c = cfg();
  if (!c.doxBaseUrl || !jobId) return null;
  return `${c.doxBaseUrl.replace(/\/$/, '')}/document-information-extraction/v1/document/jobs/${jobId}?extractedValues=true`;
}

/** Submit one file to the iFlow. Returns { jobId, status, raw }. */
async function submitDocument({ buffer, fileName, mimeType, schemaName, schemaId, clientId }) {
  const c = cfg();

  if (c.mock) {
    const jobId = 'mock-' + Math.random().toString(36).slice(2, 12);
    if (c.mode === 'single') {
      const result = mockResult(jobId);
      result.s4 = {
        supplierInvoice: '51' + Math.floor(Math.random() * 90000000 + 10000000),
        fiscalYear: String(new Date().getFullYear()),
        companyCode: '1000',
        postingDate: new Date().toISOString().slice(0, 10),
        invoicingParty: '0001000123',
        message: 'Mock posting - no S/4 call made'
      };
      return { jobId, status: 'DONE', raw: result, result, link: doxLink(jobId) };
    }
    return { jobId, status: 'PENDING', raw: { mock: true }, link: doxLink(jobId) };
  }

  const form = new FormData();
  form.append('file', buffer, { filename: fileName, contentType: mimeType || 'application/pdf' });
  form.append('options', JSON.stringify({
    schemaName: schemaName || 'SAP_invoice_schema',
    schemaId:   schemaId || undefined,
    clientId:   clientId || c.doxClientId,
    documentType: 'invoice',
    receivedDate: new Date().toISOString().slice(0, 10)
  }));

  const token = await getToken();
  const res = await axios.post(c.uploadUrl, form, {
    headers: { ...form.getHeaders(), Authorization: `Bearer ${token}` },
    maxBodyLength: Infinity,
    timeout: c.timeout          // single-call iFlows run DOX polling + S/4 posting inline
  });

  const data = res.data || {};
  const jobId = data.id || data.jobId || data.doxJobId;

  // A single-call iFlow returns the finished result in this same response.
  const isComplete = !!(data.extraction || data.s4 || data.S4);
  return {
    jobId,
    status: data.status || (isComplete ? 'DONE' : 'PENDING'),
    raw: data,
    result: isComplete ? data : null,
    link: doxLink(jobId)
  };
}

/** Ask the iFlow for the current result of a job. */
async function fetchResult(jobId) {
  const c = cfg();
  if (c.mock) return mockResult(jobId);
  if (!c.statusUrl) {
    // single-call iFlow: nothing to poll, the result arrived with the upload
    return { id: jobId, status: 'DONE', noStatusEndpoint: true };
  }

  const token = await getToken();
  const url = `${c.statusUrl}${c.statusUrl.includes('?') ? '&' : '?'}jobId=${encodeURIComponent(jobId)}`;
  const res = await axios.get(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    timeout: 60000
  });
  return res.data;
}

/** Trigger the S/4 posting branch of the iFlow for an already-extracted job. */
async function postToS4(jobId, payload) {
  const c = cfg();
  if (!c.postUrl && !c.mock) {
    throw new Error('IFLOW_POST_URL is not configured. With a single-call iFlow the invoice is posted during upload.');
  }
  if (c.mock) {
    return {
      supplierInvoice: '51' + Math.floor(Math.random() * 90000000 + 10000000),
      fiscalYear: String(new Date().getFullYear()),
      companyCode: '1000',
      postingDate: new Date().toISOString().slice(0, 10),
      message: 'Mock posting - no S/4 call made'
    };
  }
  const token = await getToken();
  const res = await axios.post(c.postUrl, { jobId, ...payload }, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    timeout: 120000
  });
  return res.data;
}

/** Sample payload so the UI can be demoed with no CPI tenant attached. */
function mockResult(jobId) {
  return {
    id: jobId,
    status: 'DONE',
    extraction: {
      headerFields: [
        { name: 'documentNumber',      value: 'INV-2026-5567',      confidence: 0.98 },
        { name: 'documentDate',        value: '2026-07-20',         confidence: 0.95 },
        { name: 'netAmount',           value: '1100.00',            confidence: 0.93 },
        { name: 'taxAmount',           value: '209.00',             confidence: 0.88 },
        { name: 'grossAmount',         value: '1309.00',            confidence: 0.97 },
        { name: 'currencyCode',        value: 'EUR',                confidence: 0.99 },
        { name: 'purchaseOrderNumber', value: '4500000123',         confidence: 0.91 },
        { name: 'senderName',          value: 'Acme Supplies GmbH', confidence: 0.86 },
        { name: 'taxId',               value: 'DE123456789',        confidence: 0.72 }
      ],
      lineItems: [
        [ { name: 'description', value: 'Widgets',           confidence: 0.94 },
          { name: 'quantity',    value: '10',                confidence: 0.96 },
          { name: 'unitPrice',   value: '100.00',            confidence: 0.9  },
          { name: 'netAmount',   value: '1000.00',           confidence: 0.95 },
          { name: 'materialNumber', value: 'MAT-0001',       confidence: 0.79 } ],
        [ { name: 'description', value: 'Mounting brackets', confidence: 0.9  },
          { name: 'quantity',    value: '5',                 confidence: 0.93 },
          { name: 'unitPrice',   value: '20.00',             confidence: 0.87 },
          { name: 'netAmount',   value: '100.00',            confidence: 0.92 },
          { name: 'materialNumber', value: 'MAT-0002',       confidence: 0.65 } ]
      ]
    },
    s4: null
  };
}

module.exports = { submitDocument, fetchResult, postToS4, doxLink, cfg, fetchSchemas };
