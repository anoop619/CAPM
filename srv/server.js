require('dotenv').config();
const cds = require('@sap/cds');
const express = require('express');
const multer = require('multer');
const iflow = require('./lib/iflow');
const { persistResult } = require('./lib/persist');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 100 }
});

cds.on('bootstrap', app => {
  app.use(express.json({ limit: '2mb' }));
  app.use('/', express.static(__dirname + '/../app/webapp'));

  /**
   * Upload 1..n files (or a whole folder).
   *
   * SINGLE-CALL iFlow (IFLOW_MODE=single, the default):
   *   the one iFlow does upload -> DOX -> poll -> map -> post to S/4 and returns
   *   the consolidated result, which is stored immediately. No polling from here.
   *
   * SPLIT iFlow (IFLOW_MODE=split):
   *   the upload only returns a job id; /api/refresh polls IFLOW_STATUS_URL later.
   */
  app.post('/api/upload', upload.array('files', 100), async (req, res) => {
    try {
      /*const db = await cds.connect.to('db');
      const entities = db.entities('invoice.dox');*/
      await cds.connect.to('db');
      const entities = cds.entities('invoice.dox');
      const { Uploads } = entities;
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ error: 'No files received' });

      const { schemaName, schemaId, clientId } = req.body;
      const results = [];

      for (const f of files) {
        const row = {
          ID: cds.utils.uuid(),
          fileName: f.originalname,
          mimeType: f.mimetype,
          fileSize: f.size,
          schemaName: schemaName || 'SAP_invoice_schema',
          schemaId: schemaId || null,
          clientId: clientId || process.env.DOX_CLIENT_ID || 'c_00',
          status: 'UPLOADED'
        };
        await INSERT.into(Uploads).entries(row);

        try {
          const sub = await iflow.submitDocument({
            buffer: f.buffer,
            fileName: f.originalname,
            mimeType: f.mimetype,
            schemaName: row.schemaName,
            schemaId: row.schemaId,
            clientId: row.clientId
          });

          await UPDATE(Uploads).set({
            doxJobId: sub.jobId || null,
            doxLink: sub.link || null,
            status: sub.status || 'PENDING'
          }).where({ ID: row.ID });

          // single-call iFlow already returned everything -> store it now
          let finalStatus = sub.status || 'PENDING';
          if (sub.result) finalStatus = await persistResult(entities, row.ID, sub.result);

          results.push({ ID: row.ID, fileName: row.fileName, jobId: sub.jobId, status: finalStatus });
        } catch (e) {
          const msg = errText(e);
          await UPDATE(Uploads).set({ status: 'FAILED', statusMessage: String(msg).slice(0, 900) }).where({ ID: row.ID });
          results.push({ ID: row.ID, fileName: row.fileName, status: 'FAILED', error: String(msg).slice(0, 300) });
        }
      }

      res.json({ uploaded: results.length, results });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: errText(e) });
    }
  });

  /**
   * Poll for documents still in flight. Only meaningful when IFLOW_STATUS_URL is set
   * (split design). With a single-call iFlow this is a no-op.
   */
  app.post('/api/refresh', async (req, res) => {
    try {
      const c = iflow.cfg();
      if (!c.statusUrl && !c.mock) {
        return res.json({ checked: 0, updated: 0, note: 'Single-call iFlow: results are stored at upload time.' });
      }
      /*const db = await cds.connect.to('db');
      const entities = db.entities('invoice.dox');*/
      await cds.connect.to('db');
      const entities = cds.entities('invoice.dox');
      const { Uploads } = entities;

      const pending = await SELECT.from(Uploads).where({ status: { in: ['UPLOADED', 'PENDING'] } });
      let updated = 0;

      for (const row of pending) {
        if (!row.doxJobId) continue;
        try {
          const result = await iflow.fetchResult(row.doxJobId);
          if (result?.noStatusEndpoint) continue;
          const st = await persistResult(entities, row.ID, result);
          if (st === 'DONE' || st === 'POSTED') updated++;
        } catch (e) {
          await UPDATE(Uploads).set({ status: 'FAILED', statusMessage: String(errText(e)).slice(0, 900) }).where({ ID: row.ID });
        }
      }
      res.json({ checked: pending.length, updated });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: errText(e) });
    }
  });

  /**
   * Schema list for the dropdown - read live from DOX (or the iFlow proxy).
   * Falls back to the seeded Schemas entity if DOX is unreachable, so the UI still works.
   */
  app.get('/api/schemas', async (req, res) => {
    const force = String(req.query.refresh || '') === 'true';
    try {
      const { schemas, source } = await iflow.fetchSchemas({ force });
      if (schemas && schemas.length) return res.json({ source, schemas });
      throw new Error('DOX returned an empty schema list');
    } catch (e) {
      try {
        /*const db = await cds.connect.to('db');
        const { Schemas } = db.entities('invoice.dox');*/
        await cds.connect.to('db');
        const { Schemas } = cds.entities('invoice.dox');
        const rows = await SELECT.from(Schemas);
        return res.json({
          source: 'fallback-db',
          warning: errText(e),
          schemas: rows.map(r => ({
            schemaId: r.schemaId, schemaName: r.schemaName,
            documentType: r.documentType, description: r.description, isDefault: r.isDefault
          }))
        });
      } catch (e2) {
        return res.status(500).json({ error: errText(e), fallbackError: errText(e2) });
      }
    }
  });

  app.get('/api/health', (_req, res) => {
    const c = iflow.cfg();
    res.json({
      ok: true,
      mock: c.mock,
      mode: c.mode,
      canPoll: !!c.statusUrl || c.mock,
      canRepost: !!c.postUrl || c.mock
    });
  });
});

function errText(e) {
  return e?.response?.data?.error?.message?.value
      || e?.response?.data?.message
      || (typeof e?.response?.data === 'string' ? e.response.data.slice(0, 300) : null)
      || e?.message
      || 'Unknown error';
}

module.exports = cds.server;
