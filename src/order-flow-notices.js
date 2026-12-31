import { privilegedAdminMemberships, queueInvalidate } from './notifications.js';
import { sameReviewData } from './review-data.js';
import { formatMinorPhp } from './payout-copy.js';

// An Admin request never goes to the selected printer's request inbox.
// Once assigned, only the operator handling it needs replies.
function responders(store, row, audience) {
  if (!row.bigOrder) {
    const members = (store.shopMemberships || []).filter(m => m.shopId === row.supplierId);
    if (!members.length) return [{ userId: row.supplierId, role: 'supplier' }];
    return members.filter(m => m.role === 'owner' && m.status === 'active')
      .map(m => ({ userId: m.userId, role: 'supplier', shopId: row.supplierId }));
  }
  const assigned = row.bigOrder.assignedAdminId;
  return privilegedAdminMemberships(store).filter(m => (!assigned || m.userId === assigned)
    && (!row.bigOrderDecision || audience?.has(m.userId)));
}

export function notifyRequest({ store, id, at, side, submitBy, audience }, row, action) {
  const client = [{ userId: row.clientId, role: 'client' }];
  const team = responders(store, row, audience);
  const recipients = new Set();
  function send(to, title, body, type = 'order_flow_update') {
    for (const { userId, role, shopId } of to) {
      if (row.oneOrderFlow && !store.users.some(user => user.id === userId && sameReviewData(row, user))) continue;
      store.notifications.push({ id: id('ntf'), at, userId, appRole: role, read: false,
        ...(shopId ? { shopId } : {}), ...(submitBy ? { orderId: row.orderId } : {}),
        orderFlowRequestId: row.id, ...(row.oneOrderFlow ? { oneOrderFlow: true } : {}),
        type, title, body, ...(row.oneOrderFlow && row.reviewData ? { reviewData: true, title: '[Review data] ' + title } : {}) });
      recipients.add(userId);
    }
  }
  const name = row.bigOrder ? 'GRIDGO' : row.shop?.name || 'Your shop';
  switch (action) {
    case 'request':
      if (row.oneOrderFlow && !row.fixed) {
        const waiting = Date.parse(row.acceptStartsAt) > Date.parse(at);
        const when = waiting ? new Date(row.acceptStartsAt).toLocaleString('en-PH', {
          timeZone: 'Asia/Manila', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
        }) : null;
        send(team, row.rush ? 'New rush request' : 'New print request',
          waiting ? 'Your 15 minutes to answer start at ' + when + ' (Manila).' : 'Review the files and answer in 15 minutes.');
      } else if (row.fixed) {
        const seconds = (Date.parse(row.expiresAt) - Date.parse(row.createdAt)) / 1000;
        send(team, 'New Express request', 'Answer in ' + seconds + ' seconds.');
      } else if (row.bigOrder) send(team, 'New big order request', 'Review the request in Big orders.', 'ops_big_order_queued');
      else send(team, 'New print request', 'Review the files and send an offer.');
      break;
    case 'opening': {
      const deadline = new Date(row.acceptBy).toLocaleTimeString('en-PH', {
        timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit',
      });
      send(team, row.rush ? 'Rush request timer started' : 'Print request timer started',
        'Review the request and answer by ' + deadline + ' (Manila).');
      break;
    }
    case 'schedule':
    case 'offer':
      send(client, action === 'schedule' ? 'New ready time' : 'New offer', name + ' offers ' + formatMinorPhp(row.offerMinor) + '.');
      break;
    case 'counter':
      send(team, 'Client counter', 'The client proposes ' + formatMinorPhp(row.events.at(-1).counterMinor) + '.');
      break;
    case 'decline':
      send(client, 'Your request was declined', name + ' could not take this job. Nothing was charged.');
      break;
    case 'accept':
    case 'accept_counter':
      if (side === 'client') send(team, 'Offer accepted', 'Waiting for the client to check out.');
      send(client, 'Ready to pay', 'Your price is ' + formatMinorPhp(row.offerMinor) + '. Review and pay.');
      break;
    case 'payment_reminder': {
      const deadline = new Date(submitBy).toLocaleString('en-PH', {
        timeZone: 'Asia/Manila', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      });
      send(client, 'Send your payment receipt', 'Submit your receipt before ' + deadline + ' (Manila) to keep your print slot.');
      break;
    }
    case 'payment_expired':
      send(team, 'Print slot released', 'This unpaid order was cancelled. Do not print it.');
      break;
    case 'expired':
      send(client, 'Print request expired', 'Nothing was charged. You can send a new request.');
      send(team, 'Print request expired', 'This request is closed. No work is needed.');
      break;
    case 'message':
      send(side === 'client' ? team : client, 'New request message', 'Open the print request to read it.');
      break;
    case 'cancel':
      send(team, 'Request cancelled', 'The client cancelled this request. No work is needed.');
      break;
    case 'replaced':
      send(team, 'Print request replaced', 'The client replaced this request.');
      break;
    // File review needs no reply. Checkout uses the order's own notices.
  }
  // Admin inboxes receive a status only. Private chat, artwork and price
  // cards stay between the client and the selected printer.
  // An expired order already generates the ordinary Operations cancellation.
  if (row.oneOrderFlow && recipients.size && action !== 'payment_expired') {
    send(privilegedAdminMemberships(store), 'Print request updated',
      submitBy ? 'Payment reminder sent.'
        : 'Request status is ' + (row.cancelled ? 'cancelled' : row.status) + '.');
  }
  if (recipients.size) queueInvalidate(store, { resource: 'notifications', userIds: [...recipients] });
}
