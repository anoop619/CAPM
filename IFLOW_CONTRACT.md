# Wiring the CAP app to your existing single iFlow

Your iFlow already does everything in one synchronous pass:

```
HTTPS sender  →  Groovy multipart  →  DOX POST /document/jobs
              →  poll loop until DONE
              →  flatten → JSON-to-XML → Message Mapping
              →  LIP_PostS4 (CSRF fetch + OData deep-create)
              →  End
```

Because the **HTTPS sender is request-reply**, whatever body sits at the End event is
returned to the caller. So you need **one URL, not three**:

```properties
IFLOW_MODE=single
IFLOW_UPLOAD_URL=https://<runtime-host>/http/invoice/scan
IFLOW_STATUS_URL=       # leave empty
IFLOW_POST_URL=         # leave empty
```

The app then stores the extraction **and** the S/4 document number from that single
response — no polling, and the "Post to S/4" button is unnecessary.

---

## What the iFlow must return

Add a final **Groovy script** before the End event that assembles the response the app
expects. It merges the DOX extraction (with confidence) and the S/4 posting result.

```groovy
import com.sap.gateway.ip.core.customdev.util.Message
import groovy.json.JsonSlurper
import groovy.json.JsonOutput

def Message processData(Message message) {

    // Read the S/4 response ONCE, streamed (satisfies the tenant linter).
    // Reading twice returns an empty stream and yields nulls.
    def rd = message.getBody(java.io.Reader.class)
    def body = rd ? rd.text : ""

    // The OData V2 adapter may return either format:
    //   ODataResponseType = Properties -> <SupplierInvoice>5105600184</SupplierInvoice>
    //   raw Atom/OData                 -> <d:SupplierInvoice>5105600184</d:SupplierInvoice>
    // (?:d:)? makes the namespace prefix optional so both work.
    def grab = { tag ->
        def m = (body =~ ('<(?:d:)?' + tag + '>([^<]*)</(?:d:)?' + tag + '>'))
        m.find() ? m.group(1) : null
    }

    def supplierInvoice = grab("SupplierInvoice")
    def fiscalYear      = grab("FiscalYear")
    def companyCode     = grab("CompanyCode")
    def invoicingParty  = grab("InvoicingParty")
    def postingDate     = grab("PostingDate")
    if (postingDate) postingDate = postingDate.take(10)   // 2025-07-31T00:00:00 -> 2025-07-31

    // fallback: the OData 'location' header also carries the key
    if (!supplierInvoice) {
        def loc = message.getHeaders().get("location") ?: message.getHeaders().get("Location")
        if (loc) {
            def m1 = (loc =~ /SupplierInvoice='([^']+)'/); if (m1.find()) supplierInvoice = m1.group(1)
            def m2 = (loc =~ /FiscalYear='([^']+)'/);      if (m2.find()) fiscalYear      = m2.group(1)
        }
    }

    // the raw DOX result was parked in a property earlier (see next section)
    def doxRaw = message.getProperty("dox_result")
    def dox = doxRaw ? new JsonSlurper().parseText(doxRaw) : [:]

    def out = [
        id        : message.getProperty("dox_jobId"),
        status    : "DONE",
        extraction: dox.extraction,
        s4        : [
            supplierInvoice: supplierInvoice,
            fiscalYear     : fiscalYear,
            companyCode    : companyCode,
            postingDate    : postingDate,
            invoicingParty : invoicingParty,
            message        : supplierInvoice ? "Posted" : "Not posted"
        ]
    ]

    message.setBody(JsonOutput.toJson(out))
    message.setHeader("Content-Type", "application/json")
    return message
}
```

**Placement:** this script goes in the **main integration process, immediately after the
Process Call to `LIP_PostS4`** — not inside the local process, and not before the posting.
At that point the body is the S/4 response (`CamelHttpResponseCode: 201`).

**If you get nulls,** drop in a diagnostic script that returns `body.length()`, the first
1500 characters of the body, and the header names. The two usual causes are (a) the body
already consumed by an earlier `getBody` call, and (b) a namespace-prefix mismatch in the
regex — both are handled above.

## Prerequisite: park the DOX result before it is overwritten

The message body is replaced twice downstream — the flatten script rewrites it, and the S/4
posting replaces it with the OData response. So the extraction data (and its confidence
values) must be copied into a property **while the body still holds the raw DOX JSON**.

**Where to add it — the flatten script, at the top.** This is the recommended spot: that
script is the last step that receives the untouched DOX JSON, and it runs exactly once
(the status script inside the loop runs on every iteration). Add the one marked line:

```groovy
import com.sap.gateway.ip.core.customdev.util.Message
import groovy.json.JsonSlurper
import groovy.json.JsonOutput

def Message processData(Message message) {
    def raw = message.getBody(java.io.Reader.class).text

    message.setProperty("dox_result", raw)      // <<< park the full DOX JSON here

    def dox = new JsonSlurper().parse(new StringReader(raw))

    def h = [:]
    dox.extraction?.headerFields?.each { h[it.name] = it.value }

    def items = []
    dox.extraction?.lineItems?.each { li ->
        def m = [:]
        li.each { m[it.name] = it.value }
        m.purchaseOrderNumber = h.purchaseOrderNumber
        m.currencyCode        = h.currencyCode
        items << m
    }

    message.setBody(JsonOutput.toJson([ header: h, items: items ]))
    return message
}
```

**Alternative — the status script inside `LIP_PollDOX`.** If you prefer to capture it in the
loop, add the same line to the script that reads `status`. It will be overwritten on each
iteration, which is harmless: the final iteration (status `DONE`) leaves the complete
extraction in the property.

```groovy
def body = message.getBody(java.io.Reader.class).text
def r = new JsonSlurper().parse(new StringReader(body))
message.setProperty("dox_status", r.status)
message.setProperty("dox_result", body)   // <<< same line, loop variant
message.setBody(body)
return message
```

Do **not** put it in the script that captures the job id — at that point the response only
contains `{ id, status }` and no extraction data.

---

## Expected response shape

```json
{
  "id": "3f2b...c9",
  "status": "DONE",
  "extraction": {
    "headerFields": [ { "name": "documentNumber", "value": "INV-2026-5567", "confidence": 0.98 } ],
    "lineItems":   [ [ { "name": "description", "value": "Widgets", "confidence": 0.94 } ] ]
  },
  "s4": {
    "supplierInvoice": "5105600000",
    "fiscalYear": "2026",
    "companyCode": "1000",
    "postingDate": "2026-07-30",
    "invoicingParty": "0001000123",
    "message": "Posted"
  }
}
```

The app is tolerant here: `extraction` alone is enough (the row shows as `DONE`), and the
`s4` block promotes it to `POSTED`. If posting fails, return the error text in
`s4.message` and it appears in the detail dialog.

---

## Timeout warning

A single synchronous call holds the HTTP connection open for the whole DOX extraction
(often 10–60 s) **plus** the S/4 posting. Two consequences:

- `IFLOW_TIMEOUT_MS` defaults to **300000 (5 min)** in this app — keep it generous.
- **Folder uploads are processed one file at a time**, so 20 invoices can mean several
  minutes. The UI shows a busy indicator throughout.

If that becomes painful, the cleaner long-term design is to split the iFlow: return the
job id immediately, and let the app poll. Set `IFLOW_MODE=split` and populate
`IFLOW_STATUS_URL` — no code changes needed, the app supports both.
