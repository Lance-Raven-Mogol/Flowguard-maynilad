import { Router } from 'express';
import { authRoutes } from './auth.routes.js';
import { resourceRoutes } from './resource.routes.js';
import { userRoutes } from './user.routes.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { findRowsBy, type Row } from '../models/resourceRepo.js';
import { notFound } from '../utils/httpError.js';

export const apiRouter = Router();

/**
 * Serial number of one piece (#4.5): `<Mat Code>-B<batch no>-<piece no>`,
 * e.g. 351-B2-0007 = piece 7 of batch #2 of Mat Code 351. It is printed on the
 * piece's QR label, so a scan traces the piece to the delivery it came in.
 */
const SERIAL_PATTERN = /^(.+)-B(\d{1,6})-(\d{1,6})$/;

async function pieceOf(material: Row, serial: string): Promise<Row> {
  const match = SERIAL_PATTERN.exec(serial);
  if (!match || match[1] !== String(material.sku)) return { serial, valid: false, error: 'This serial number does not belong to this material.' };
  const batchNo = Number(match[2]);
  const pieceNo = Number(match[3]);
  const batch = (await findRowsBy('material_batches', 'material_id', String(material.id)).catch(() => [] as Row[]))
    .find((b) => Number(b.batch_no) === batchNo);
  const received = Number(batch?.quantity_received ?? 0);
  if (!batch || pieceNo < 1 || pieceNo > received) {
    return { serial, valid: false, error: `No piece ${pieceNo} in batch #${batchNo} of this material.` };
  }
  return {
    serial,
    valid: true,
    piece_no: pieceNo,
    of: received,
    batch_no: batchNo,
    received_at: batch.received_at,
    po_number: batch.po_number ?? null,
    supplier: batch.supplier ?? null,
  };
}

apiRouter.get('/health', (_req, res) => res.json({ status: 'ok', service: 'flowguard-api' }));

/**
 * Public — no auth required.
 * Returns safe display fields for a material by SKU.
 * Used by the QR code scan page so anyone can view material info without logging in.
 */
apiRouter.get('/material/:sku', asyncHandler(async (req, res) => {
  const rows = await findRowsBy('materials', 'sku', req.params.sku);
  if (!rows.length) throw notFound('Material not found.');
  const r = rows[0];
  const serial = typeof req.query.serial === 'string' ? req.query.serial.trim() : '';
  res.json({
    piece: serial ? await pieceOf(r, serial) : null,
    data: {
      sku:        r.sku,
      name:       r.name,
      category:   r.category,
      description: r.description,
      quantity:   r.quantity,
      unit:       r.unit,
      unit_price: r.unit_price,
      supplier:   r.supplier,
      source:     r.source,
      status:     r.status,
      min_level:  r.min_level,
    },
  });
}));

apiRouter.use('/auth', authRoutes);
apiRouter.use('/resources', resourceRoutes);
apiRouter.use('/users', userRoutes);
