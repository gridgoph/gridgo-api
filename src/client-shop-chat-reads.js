const invalid = error => Object.assign(new Error(error), { status: 400, code: error });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function chatMessageLimit(search) {
  const value = search.get('limit') ?? '50';
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) throw invalid('invalid_chat_limit');
  return Number(value);
}

/** Shared page selection for the handler and its file metadata graph. No read
 * marker writes here: authorization and marking remain in the route handler. */
export async function clientShopChatPage(database, orderId, supplierId, search) {
  const limit = chatMessageLimit(search);
  const after = search.get('after');
  if (after && !UUID.test(after)) throw invalid('invalid_chat_cursor');
  if (after) {
    const cursor = await database.query('SELECT 1 FROM client_shop_chat_messages WHERE id=$1 AND order_id=$2 AND ($3::text IS NULL OR supplier_id=$3)', [after, orderId, supplierId]);
    if (!cursor.rowCount) throw invalid('invalid_chat_cursor');
  }
  const result = await database.query(`SELECT * FROM client_shop_chat_messages m WHERE order_id=$1 AND ($2::text IS NULL OR supplier_id=$2)
    AND ($3::uuid IS NULL OR m.position>(SELECT position FROM client_shop_chat_messages WHERE id=$3))
    ORDER BY position LIMIT $4`, [orderId, supplierId, after || null, limit + 1]);
  return { page: result.rows.slice(0, limit), nextAfter: result.rows.length > limit ? result.rows[limit - 1].id : null };
}
