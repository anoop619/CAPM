using invoice.dox as db from '../db/schema';

@path: '/invoice'
service InvoiceService {

  entity Uploads as projection on db.Uploads actions {
    /** Re-poll the iFlow / DOX for this document and refresh status + results. */
    action refreshStatus() returns String;
    /** Ask the iFlow to (re)post this invoice to S/4HANA. */
    action postToS4()      returns String;
  };

  entity UploadItems     as projection on db.UploadItems;
  entity ExtractedFields as projection on db.ExtractedFields;

  @readonly
  entity Schemas as projection on db.Schemas;
}
