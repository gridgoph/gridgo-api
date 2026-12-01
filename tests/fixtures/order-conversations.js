import { setupOrders } from './order-reads.js';
import { saveStore } from '../../src/postgres-store.js';
import { AT } from './reschedule.js';

export const CHAT_MESSAGE = '00000000-0000-4000-9000-000000000001';
export async function setupConversations(database) {
  const store = await setupOrders(database);
  const file = store.files.find(row => row.fileId === 'art_a_active');
  for (const [id, state, references] of [['chat_ready', 'ready', []], ['chat_deleted', 'deleted', []],
    ['chat_hidden', 'ready', [{ type: 'client_shop_chat_message', id: CHAT_MESSAGE, field: 'attachmentFileIds', hidden: true }]]]) {
    store.files.push({ ...structuredClone(file), fileId: id, purpose: 'client_shop_chat_attachment',
      originalFilename: 'fixture.png', detectedContentType: 'image/png', size: 100,
      objectKey: state === 'deleted' ? null : `private/${id}`, state, references });
  }
  const order = store.orders.find(row => row.id === 'a_active');
  order.physicalInvoiceRequest = { contactPerson: 'Fixture', officeAddress: 'Fixture office', operatingHours: 'Weekdays', requestedAt: AT };
  order.handover = { otp: '123456', qrToken: 'private-fixture-token', hubId: 'fixture', point: order.dropoff, readyAt: AT };
  order.acknowledgementSignature = { fileId: 'signature', signerName: 'Fixture', signedAt: AT, riderId: 'rider', arNumber: 'AR-000001' };
  store.orderInvoices.push({ orderId: order.id, invoiceNumber: 'INV-FIXTURE', issuedAt: AT,
    snapshot: { orderId: order.id, invoiceNumber: 'INV-FIXTURE', itemSubtotalMinor: 100, serviceFeeMinor: 20,
      serviceFeeRateBps: 2000, totalMinor: 120, lines: [{ id: 'fixture', unitPriceMinor: 100, amountMinor: 100 }],
      paymentPlan: { downpaymentMinor: 120, balanceMinor: 0 } } });
  await database.transaction(() => saveStore(database, store));
  for (const orderId of ['a_active', 'review', 'unreleased', 'z_history']) {
    const current = store.orders.find(row => row.id === orderId);
    await database.query('INSERT INTO client_shop_chat_threads(order_id,flagged_at,created_at,updated_at) VALUES($1,$2,$2,$2)', [orderId, AT]);
    for (const [index, supplierId] of [current.supplierId, 'replacement'].entries()) {
      await database.query(`INSERT INTO client_shop_chat_messages(id,order_id,supplier_id,sender_user_id,sender_role,
        original_body,masked_body,contact_attempt,attachment_file_ids,created_at)
        VALUES($1,$2,$3,$4,'client','Original fixture','Masked fixture',true,$5,$6)`,
      [`00000000-0000-4000-900${index}-${String(['a_active','review','unreleased','z_history'].indexOf(orderId)+1).padStart(12,'0')}`,
        orderId, supplierId, current.clientId, ['chat_ready', 'chat_hidden', 'chat_deleted', 'missing'], AT]);
    }
  }
  for (const kind of ['pickup', 'delivery']) {
    await database.query(`INSERT INTO ${kind}_chat_messages(id,order_id,rider_id,sender_user_id,sender_role,body,attachment_file_ids,created_at)
      VALUES($1,'a_active','rider',$2,$3,'Fixture',$4,$5)`, [CHAT_MESSAGE, kind === 'pickup' ? 'supplier' : 'client',
      kind === 'pickup' ? 'supplier' : 'client', ['chat_ready', 'chat_deleted', 'missing'], AT]);
    // A previous rider's attachment must not enter this conversation's graph.
    await database.query(`INSERT INTO ${kind}_chat_messages(order_id,rider_id,sender_user_id,sender_role,body,attachment_file_ids,created_at)
      VALUES('a_active','review_rider','review_rider','rider','Old assignment',ARRAY['art_unrelated'],$1)`, [AT]);
  }
  const snapshot = { arNumber: 'AR-000001', orderId: order.id, orderNumber: order.id, issuedAt: AT, issuedTo: 'Fixture',
    lines: [{ id: 'fixture', description: 'Fixture item', quantity: 1, unitPriceMinor: 100, subtotalMinor: 100 }],
    payments: [{ code: 'initial', method: 'qr_manual', amountMinor: 100, type: 'digital', reference: 'FIXTURE' }],
    deliveryFeeMinor: 0, grandTotalMinor: 100, roundingAdjustmentMinor: 0, note: 'Fixture' };
  await database.query(`INSERT INTO acknowledgement_receipts(order_id,ar_sequence,issued_at,grand_total_minor,rounding_adjustment_minor,snapshot)
    VALUES('a_active',1,$1,100,0,$2)`, [AT, snapshot]);
  return store;
}

export async function clearChatReads(database) {
  for (const name of ['client_shop_chat_reads', 'pickup_chat_reads', 'delivery_chat_reads']) await database.query(`DELETE FROM ${name}`);
}
export async function chatReadRows(database) {
  const rows = {};
  for (const name of ['client_shop_chat_reads', 'pickup_chat_reads', 'delivery_chat_reads']) {
    rows[name] = (await database.query(`SELECT * FROM ${name} ORDER BY order_id,user_id`)).rows.map(({ last_read_at, ...row }) => {
      assertReadInstant(last_read_at);
      return row;
    });
  }
  return rows;
}
function assertReadInstant(at) {
  if (!Number.isFinite(Date.parse(at))) throw new Error('Missing committed chat read instant');
}
