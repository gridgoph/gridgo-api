import { createHash } from 'node:crypto';
import { designPreview } from './design-preview.js';
import { loadShopChatStore } from './postgres-store.js';
import { parseDeliveryMessage } from './delivery-chat.js';
import { tooManyRequests } from './support-rate-limit.js';
import { actorUserId, shopTeamError as fail } from './shop-team.js';
import { chatWorkerKey, firstName, clientInboxRows } from './shop-chat.js';
import { mapMessage as clientMessage } from './client-shop-chat-routes.js';
import { homePrinterResponse } from './home-printers.js';

const GROUP = 'group';
const unavailable = () => fail(404, 'not_found');
const invalidCursor = () => fail(400, 'invalid_chat_cursor');
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const directId = (shop, a, b) => createHash('sha256')
  .update(JSON.stringify([shop, ...[a, b].sort()])).digest('hex');

function paging(search) {
  const limit = Number(search.get('limit') ?? 50);
  const offset = Number(search.get('offset') ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0)
    fail(400, 'invalid_chat_filter');
  return {limit, offset};
}

// Resolve both ends from current account memberships. The legacy business
// user ID by itself says nothing about who owns or works in this shop.
async function audience(db, user, identity, at) {
  if (user.role !== 'supplier' || user.actorPinStaffId || !user.shopRole || actorUserId(user) !== identity.id)
    fail(403, 'forbidden');
  if (!await designPreview(db, identity, 'supplier')) unavailable();
  const {rows} = await db.query(`
    SELECT m.user_id, u.name, u.review_data, prefs.photo_file_id,
      CASE WHEN m.role='owner' THEN 'owner' WHEN prefs.manager THEN 'manager' ELSE 'staff' END AS role,
      p.last_active_at
    FROM shop_memberships m
    JOIN users shop ON shop.id=m.shop_id AND shop.account_status='active'
    JOIN user_role_memberships r ON r.user_id=shop.id AND r.role='supplier'
    JOIN approval_cases a ON a.user_id=shop.id AND a.kind='supplier' AND a.status='approved'
    JOIN users u ON u.id=m.user_id AND u.account_status='active' AND u.review_data=shop.review_data
    JOIN design_preview_accounts t ON t.user_id=u.id AND t.enabled
    LEFT JOIN shop_team_member_settings prefs ON prefs.shop_id=m.shop_id AND prefs.user_id=m.user_id
    LEFT JOIN team_chat_presence p ON p.shop_id=m.shop_id AND p.user_id=m.user_id AND p.review_data=shop.review_data
      AND p.last_active_at > $2::timestamptz - interval '5 minutes' AND p.last_active_at <= $2
    WHERE m.shop_id=$1 AND m.status='active'
      -- Test Operations sessions cannot open team chats, even in a review shop.
      AND NOT (u.review_data
        AND EXISTS (SELECT 1 FROM user_role_memberships x WHERE x.user_id=u.id AND x.role='ops_admin')
        AND NOT EXISTS (SELECT 1 FROM user_role_memberships x WHERE x.user_id=u.id AND x.role='super_admin'))
      -- The original business account may now be a former owner. A shop
      -- registered by its manager has a legitimate non-owner business ID.
      AND (m.user_id<>m.shop_id OR m.role='owner' OR EXISTS (
        SELECT 1 FROM supplier_signups s WHERE s.supplier_id=m.shop_id
          AND s.steps#>>'{eligibility,registrantRole}'='manager'))`, [user.id, at]);
  const self = rows.find(row => row.user_id === identity.id);
  if (!self || !rows.some(row => row.role === 'owner')) unavailable();
  const peers = new Map(rows.filter(row => row !== self).map(row =>
    [directId(user.id, identity.id, row.user_id), row]));
  return {shop: user.id, self, peers};
}

function message(row, me) {
  return {id: row.id, senderFirstName: row.sender_first_name, body: row.body,
    mine: row.sender_id === me, createdAt: row.created_at};
}

async function inbox(db, {shop, self, peers}, user, search, at) {
  const filter = search.get('filter') ?? 'all';
  if (!['all', 'clients', 'team', 'needs_reply', 'mine'].includes(filter)) fail(400, 'invalid_chat_filter');
  const {limit, offset} = paging(search);
  const store = await loadShopChatStore(db, shop);
  // The legacy Mine query narrows its total too. Here the badge always
  // includes every accessible job, so apply assignment only to the rows.
  const clients = await clientInboxRows(db, store, user, filter === 'mine' ? 'all' : filter, at, clientMessage);
  const {rows} = await db.query(`
    SELECT thread_id, m.*, (
      SELECT count(*)::int FROM team_chat_deliveries d
      WHERE d.shop_id=$1 AND d.user_id=$2 AND d.thread_id=threads.thread_id AND d.review_data=$4 AND d.unread
    ) AS unread
    FROM unnest($3::text[]) threads(thread_id)
    JOIN LATERAL (
      SELECT position FROM team_chat_deliveries d
      WHERE d.shop_id=$1 AND d.user_id=$2 AND d.thread_id=threads.thread_id AND d.review_data=$4
      ORDER BY position DESC LIMIT 1
    ) latest ON true
    JOIN team_chat_messages m ON m.shop_id=$1 AND m.position=latest.position`,
  [shop, self.user_id, [GROUP, ...peers.keys()], self.review_data]);
  const recent = new Map(rows.map(row => [row.thread_id, row]));
  const unread = id => recent.get(id)?.unread ?? 0;
  const latest = id => recent.get(id)?.position ?? 0;
  const members = [...peers].map(([threadId, peer]) => ({
    threadId, firstName: firstName(peer.name), role: peer.role, photoFileId: peer.photo_file_id,
    online: Boolean(peer.last_active_at), lastActiveAt: peer.last_active_at, unread: unread(threadId),
  })).sort((a, b) => Number(b.online) - Number(a.online) || latest(b.threadId) - latest(a.threadId)
    || compare(a.firstName, b.firstName) || compare(a.threadId, b.threadId));

  // Merge before slicing so page boundaries cannot push an unanswered job
  // behind a newer team conversation. Break equal timestamps deterministically.
  const entries = [];
  if (filter !== 'team') for (const row of clients.rows) {
    if (filter === 'mine' && row.owner_worker_key !== chatWorkerKey(user)) continue;
    entries.push({needsReply: Boolean(row.unanswered_since), at: row.activity_at, key: row.id,
      project: () => ({type: 'client', ...clients.project(row)})});
  }
  if (filter === 'all' || filter === 'team') for (const row of rows) {
    entries.push({needsReply: false, at: row.created_at, key: row.thread_id, position: row.position,
      project: () => ({type: 'team', threadId: row.thread_id, kind: row.thread_id === GROUP ? 'group' : 'direct',
        lastMessage: message(row, self.user_id), updatedAt: row.created_at, unread: row.unread})});
  }
  const unansweredFirst = filter === 'all' || filter === 'clients';
  entries.sort((a, b) => (unansweredFirst && Number(b.needsReply) - Number(a.needsReply)) || compare(b.at, a.at)
    || (b.position ?? 0) - (a.position ?? 0) || compare(a.key, b.key));
  const teamUnreadCount = rows.reduce((sum, row) => sum + row.unread, 0);
  return homePrinterResponse(store, {
    group: {threadId: GROUP, unread: unread(GROUP)}, members,
    threads: entries.slice(offset, offset + limit).map(entry => entry.project()),
    nextOffset: entries.length > offset + limit ? offset + limit : null,
    teamUnreadCount, clientUnreadCount: clients.unreadCount, unreadCount: teamUnreadCount + clients.unreadCount,
  }, user);
}

async function cursor(db, scope, id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) invalidCursor();
  const {rows} = await db.query(`
    SELECT position FROM team_chat_deliveries d JOIN team_chat_messages m USING (shop_id, position)
    WHERE d.shop_id=$1 AND d.user_id=$2 AND d.thread_id=$3 AND d.review_data=$4 AND m.id=$5`, [...scope, id]);
  if (!rows.length) invalidCursor();
  return rows[0].position;
}

async function page(db, scope, search) {
  const {limit} = paging(search);
  const after = search.has('after') ? await cursor(db, scope, search.get('after')) : 0;
  const {rows} = await db.query(`
    SELECT m.* FROM team_chat_deliveries d JOIN team_chat_messages m USING (shop_id, position)
    WHERE d.shop_id=$1 AND d.user_id=$2 AND d.thread_id=$3 AND d.review_data=$4 AND d.position>$5
    ORDER BY d.position LIMIT $6`, [...scope, after, limit + 1]);
  return {threadId: scope[2], messages: rows.slice(0, limit).map(row => message(row, scope[1])),
    nextAfter: rows.length > limit ? rows[limit - 1].id : null};
}

async function post(db, {shop, self, peers}, thread, body, at) {
  const parsed = parseDeliveryMessage(body?.body);
  if (!parsed.ok || parsed.body.includes('\0') || Object.keys(body).length !== 1) fail(400, 'invalid_chat_message');
  if (tooManyRequests('team-chat:' + self.user_id, 30, 600_000)) fail(429, 'too_many_requests');
  const recipients = thread === GROUP ? [...peers.values()] : [peers.get(thread)];
  const {rows: [row]} = await db.query(`
    INSERT INTO team_chat_messages(shop_id,sender_id,sender_first_name,body,created_at)
    VALUES ($1,$2,$3,$4,$5) RETURNING *`, [shop, self.user_id, firstName(self.name), parsed.body, at]);
  await db.query(`
    INSERT INTO team_chat_deliveries(shop_id,user_id,thread_id,position,unread,review_data)
    SELECT $1, person, $2, $3, person<>$4, $6 FROM unnest($5::text[]) AS recipient(person)`,
  [shop, thread, row.position, self.user_id, [self.user_id, ...recipients.map(peer => peer.user_id)], self.review_data]);
  return message(row, self.user_id);
}

export async function routeTeamChats({db, user, identity, req, url, body, at}) {
  const team = await audience(db, user, identity, at);
  const {shop, self, peers} = team;
  if (url.pathname === '/me/team-chats' && req.method === 'GET')
    return {body: await inbox(db, team, user, url.searchParams, at)};
  if (url.pathname === '/me/team-chats/presence' && req.method === 'POST') {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) fail(400, 'invalid_presence');
    await db.query(`INSERT INTO team_chat_presence(shop_id,user_id,last_active_at,review_data) VALUES ($1,$2,$3,$4)
      ON CONFLICT(shop_id,user_id) DO UPDATE SET last_active_at=EXCLUDED.last_active_at,review_data=EXCLUDED.review_data`,
    [shop, self.user_id, at, self.review_data]);
    return {body: {lastActiveAt: at}};
  }
  const [, thread, action] = /^\/me\/team-chats\/([^/]+)(?:\/(messages|read))?$/.exec(url.pathname) ?? [];
  if (thread !== GROUP && !peers.has(thread)) unavailable();
  const scope = [shop, self.user_id, thread, self.review_data];
  if (!action && req.method === 'GET') return {body: await page(db, scope, url.searchParams)};
  if (action === 'messages' && req.method === 'POST')
    return {status: 201, body: {message: await post(db, team, thread, body, at)}};
  if (action === 'read' && req.method === 'POST') {
    const position = await cursor(db, scope, body?.messageId);
    await db.query(`UPDATE team_chat_deliveries SET unread=false
      WHERE shop_id=$1 AND user_id=$2 AND thread_id=$3 AND review_data=$4 AND position<=$5 AND unread`, [...scope, position]);
    return {body: {ok: true}};
  }
  fail(405, 'method_not_allowed');
}
