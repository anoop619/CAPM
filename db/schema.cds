namespace invoice.dox;

using { cuid, managed } from '@sap/cds/common';

/**
 * One row per uploaded invoice document.
 * Carries the DOX extraction result and the S/4 posting result.
 */
entity Uploads : cuid, managed {
  fileName          : String(255);
  mimeType          : String(100);
  fileSize          : Integer;

  // what was requested
  schemaName        : String(100);
  schemaId          : String(60);
  clientId          : String(50);

  // processing state
  status            : String(20);   // UPLOADED | PENDING | DONE | FAILED | POSTED
  statusMessage     : String(1000);
  doxJobId          : String(60);
  doxLink           : String(500);  // deep link to the DOX job (extraction + confidence)
  overallConfidence : Decimal(5,4);
  minConfidence     : Decimal(5,4);

  // extracted header data (from DOX)
  supplierName      : String(200);
  supplierTaxId     : String(40);
  invoiceNumber     : String(60);
  documentDate      : Date;
  netAmount         : Decimal(15,2);
  taxAmount         : Decimal(15,2);
  grossAmount       : Decimal(15,2);
  currency          : String(5);
  purchaseOrder     : String(20);

  // S/4HANA posting result
  supplierInvoice   : String(10);   // SAP document number
  fiscalYear        : String(4);
  companyCode       : String(4);
  postingDate       : Date;
  invoicingParty    : String(10);   // resolved vendor number
  s4Message         : String(1000);
  postedAt          : Timestamp;

  items             : Composition of many UploadItems   on items.parent  = $self;
  fields            : Composition of many ExtractedFields on fields.parent = $self;
}

/** Line items extracted from the invoice. */
entity UploadItems : cuid {
  parent            : Association to Uploads;
  itemNo            : Integer;
  description       : String(200);
  quantity          : Decimal(13,3);
  unitPrice         : Decimal(15,2);
  netAmount         : Decimal(15,2);
  materialNumber    : String(40);
  purchaseOrder     : String(20);
  purchaseOrderItem : String(10);
  confidence        : Decimal(5,4);
}

/** Every field DOX returned, with its confidence - drives the detail dialog. */
entity ExtractedFields : cuid {
  parent      : Association to Uploads;
  fieldGroup  : String(20);   // header | lineItem
  lineNo      : Integer;
  name        : String(100);
  value       : String(1000);
  confidence  : Decimal(5,4);
}

/** Value help for the schema picker. */
entity Schemas {
  key schemaId    : String(60);
      schemaName  : String(100);
      documentType: String(40);
      description : String(200);
      isDefault   : Boolean;
}
