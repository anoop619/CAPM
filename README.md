# Supplier Invoice Scanning — SAP Document AI (DOX) → CPI iFlow → S/4HANA

A minimal SAP CAP (Node.js) application with a freestyle Fiori/UI5 front end that lets a user:

1. Pick an **extraction schema**, then upload **individual files or a whole folder** of scanned invoices.
2. Send each document to the **CPI integration flow**, which submits it to **SAP Document AI (DOX)** and posts the result to **S/4HANA on-premise**.
3. Review the extracted data with **per-field confidence values**, plus the resulting **S/4 Supplier Invoice number and Fiscal Year**.
4. Click through to the **Document AI job** for the full extraction payload.

---

## Quick start

```bash
npm install
cp .env.sample .env      # already copied; edit values
npm start                # http://localhost:4004
```

The app ships with **`MOCK_MODE=true`** in `.env`, so it runs standalone with sample
extraction data and no CPI/S4 tenant attached — useful for demoing the UI. Set
`MOCK_MODE=false` and fill in the endpoints below to go live.

> **Note on `npm install`:** the SQLite driver (`better-sqlite3`) compiles a native
> binding and needs network access to nodejs.org for headers. If your environment blocks
> that, either use a prebuilt binary, or switch the `db` kind in `package.json` to SAP HANA
> for BTP deployment.

---

## Configuration (`.env`)

> **Using one iFlow that does everything?** That is the default (`IFLOW_MODE=single`).
> Set only `IFLOW_UPLOAD_URL`, leave `IFLOW_STATUS_URL` and `IFLOW_POST_URL` empty, and see
> **IFLOW_CONTRACT.md** for the response the iFlow must return.

| Variable | Purpose |
|---|---|
| `IFLOW_MODE` | `single` (one iFlow returns extraction + S/4 result) or `split` (separate upload/status/post endpoints) |
| `IFLOW_TIMEOUT_MS` | HTTP timeout for the iFlow call — single-call flows run DOX polling + posting inline (default 300000) |
| `CPI_TOKEN_URL` | OAuth token endpoint of the **Process Integration Runtime** service key (`<uaa.url>/oauth/token`) |
| `CPI_CLIENT_ID` / `CPI_CLIENT_SECRET` | Client credentials from that service key |
| `IFLOW_UPLOAD_URL` | iFlow HTTPS sender endpoint that accepts the document (e.g. `https://<host>/http/invoice/scan`) — **the only one needed in `single` mode** |
| `IFLOW_STATUS_URL` | *(split mode only)* endpoint returning the DOX result for a job id |
| `IFLOW_POST_URL` | *(split mode only)* endpoint that posts an extracted invoice to S/4 |
| `DOX_BASE_URL` | DOX service-key `url` — used for the "Open in DOX" deep links and the live schema list |
| `DOX_CLIENT_ID` | DOX client, e.g. `c_00` (must exist in your DOX instance) |
| `DOX_TOKEN_URL` / `DOX_OAUTH_CLIENT_ID` / `DOX_OAUTH_CLIENT_SECRET` | DOX service-key `uaa` credentials — used to read the schema list directly from DOX |
| `IFLOW_SCHEMAS_URL` | *(optional)* an iFlow that proxies `GET /schemas`, so DOX credentials stay inside CPI. Takes precedence over the direct call |
| `SCHEMA_CACHE_TTL_MS` | how long the schema list is cached (default 300000) |
| `MOCK_MODE` | `true` = sample data, no outbound calls |

---

## What the CAP service exposes

**OData V4 at `/invoice`**

- `Uploads` — one row per document (extraction + S/4 result), with actions
  `refreshStatus()` and `postToS4()`
- `UploadItems` — extracted line items
- `ExtractedFields` — every DOX field with its confidence (drives the detail dialog)
- `Schemas` — seeded fallback list, used only if DOX is unreachable

**REST helpers**

| Route | Purpose |
|---|---|
| `POST /api/upload` | multipart upload of 1..n files (`files[]`, `schemaName`, `schemaId`) → submits each to the iFlow |
| `POST /api/refresh` | polls the iFlow/DOX for every document still `UPLOADED`/`PENDING` and stores the results |
| `GET /api/schemas` | live schema list from DOX (or the iFlow proxy); `?refresh=true` bypasses the cache. Falls back to the seeded `Schemas` entity if DOX is unreachable |
| `GET /api/health` | liveness + whether mock mode is on |

---

## Front end

`app/webapp/index.html` — a single self-contained UI5 page (served at `/`):

- **Schema picker** populated live from Document AI, with a reload button, a `source:` indicator
  (`dox` / `iflow` / `cache` / `fallback-db`) and a warning strip if the live list was unavailable.
- **Select files** (multi-select) and **Upload whole folder** (uses `webkitdirectory`).
- **Results table**: file, supplier, invoice no., date, gross, PO, average confidence,
  status, **S/4 Supplier Invoice**, **Fiscal Year**, and an **Open in DOX** link.
- **Row click → detail dialog** with four tabs:
  - *Overview* — job id, avg/lowest confidence, link to the Document AI extraction result
  - *Header fields* — every field, its value, and a colour-coded confidence bar
  - *Line items* — extracted items with per-line confidence
  - *S/4HANA result* — SupplierInvoice, FiscalYear, CompanyCode, PostingDate, InvoicingParty
- Auto-refresh every 20 s while documents are still being extracted.

Confidence colouring: **≥ 90 % green**, **75–90 % orange**, **< 75 % red** — so low-confidence
extractions are obvious before anyone posts them.

---

## Expected iFlow contract

The CAP service talks to CPI with this shape. Adjust `srv/lib/iflow.js` if your iFlow differs.

**Upload** — `POST {IFLOW_UPLOAD_URL}`, `multipart/form-data`:
- `file` — the binary document
- `options` — JSON: `{ "schemaName": "...", "clientId": "c_00", "documentType": "invoice", "receivedDate": "YYYY-MM-DD" }`
- Response: `{ "id": "<dox job id>", "status": "PENDING" }`

**Status** — `GET {IFLOW_STATUS_URL}?jobId=<id>` returns the DOX result:
```json
{ "status": "DONE",
  "extraction": { "headerFields": [{ "name": "...", "value": "...", "confidence": 0.98 }],
                  "lineItems": [[{ "name": "...", "value": "...", "confidence": 0.9 }]] },
  "s4": { "supplierInvoice": "5105600000", "fiscalYear": "2026", "companyCode": "1000" } }
```
The `s4` block is optional — if the iFlow already posted, the app captures the document number;
otherwise the user can trigger **Post to S/4** from the detail dialog.

---

## Project layout

```
invoice-dox-app/
├── db/schema.cds                  Uploads, UploadItems, ExtractedFields, Schemas
├── db/data/…Schemas.csv           seeded schema list
├── srv/invoice-service.cds        OData service + actions
├── srv/invoice-service.js         action handlers
├── srv/server.js                  express routes: /api/upload, /api/refresh, /api/health
├── srv/lib/iflow.js               CPI client (OAuth, multipart submit, status, post) + mock data
├── srv/lib/persist.js             stores a DOX/iFlow result onto an Uploads row
├── srv/lib/mapper.js              DOX name/value arrays → flat rows + confidence stats
└── app/webapp/index.html          Fiori/UI5 front end
```

---

## Notes before production

- **Vendor resolution**: DOX returns the supplier *name*; S/4 `InvoicingParty` needs a *vendor number*.
  Resolve it (value mapping or a `A_BusinessPartner` lookup) in the iFlow before posting.
- **Tax code**: `TaxCode` is a 2-character S/4 code (e.g. `V1`) — not the supplier's VAT/`taxId`.
- **Auth**: the service uses CAP's mocked auth in dev. Add XSUAA and restrict the REST routes before deploying.
- **Persistence**: SQLite is for local dev. Switch `cds.requires.db` to `hana` for BTP.
