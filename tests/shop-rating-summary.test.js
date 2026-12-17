import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyReviewTags, ratingTags, visibleReviewComment, shopRatingsSummary, shopJobsAhead } from '../src/shop-rating.js';
const AT = '2026-11-27T10:00:00.000Z';

test('structured tags enforce the score group and count a selection once', () => {
  assert.deepEqual(ratingTags(['Clear print','Accepted fast','Clear print'], 5), ['Clear print','Accepted fast']);
  assert.deepEqual(ratingTags(undefined, 1), []);
  for (const [tags, stars] of [[['Friendly'],2], [['Rude'],4], [['Other'],5], ['Friendly',5], [null,5]]) {
    assert.throws(() => ratingTags(tags, stars), { code:'invalid_rating_tags' });
  }
});
test('only one complete known legacy Tags line converts without changing its comment', () => {
  assert.deepEqual(legacyReviewTags('Good work.\nTags: Clear print, Accepted fast',5), ['Clear print','Accepted fast']);
  assert.deepEqual(legacyReviewTags('Tags: Faded print · Wrong settings',2), ['Faded print','Wrong settings']);
  assert.deepEqual(legacyReviewTags('Tags: Friendly\nMore words',5), ['Friendly']);
  assert.deepEqual(legacyReviewTags('Before\r\nTags: Friendly\r\nAfter',5), ['Friendly']);
  for (const comment of ['Tags: Friendly, unknown','Good Tags: Friendly','Tags: Friendly\nTags: Clear print','Tags: Friendly,', 'Tags: Rude']) {
    assert.deepEqual(legacyReviewTags(comment,5), []);
  }
});
test('review display suppresses contact, account numbers, links and address disclosures', () => {
  for (const text of ['Call 0912 345 6789','Pay 123456789012','Visit https://example.invalid/x','example dot com',
    'Unit 8, 42 Cedar Street','12 Cedar Lane','House 8','Building 4','#42 Cedar','Near the blue gate','Address: Cedar Grove','Brgy. Oakfield',
    '7.12345, 125.6789', 'Pick up at Cedar Grove', 'Beside the red kiosk']) {
    assert.equal(visibleReviewComment(text), null, text);
  }
  assert.equal(visibleReviewComment('Clear print. Ready before I got there.'), 'Clear print. Ready before I got there.');
  assert.equal(visibleReviewComment('Great at Secret Orchard', ['Secret Orchard']), null);
});
function fixture() {
  const scores=[5,5,4,3,1];
  const orders=scores.map((_,i)=>({id:`o${i}`,supplierId:'shop',state:'completed'}));
  const shopReviews=scores.map((qualityStars,i)=>({id:`r${i}`,orderId:`o${i}`,supplierId:'shop',clientId:'client',qualityStars,
    tags:i<3?['Clear print','Friendly']:['Faded print'],comment:i===4?'Call 09123456789':'Nice print',createdAt:`2026-11-${20+i}T00:00:00.000Z`}));
  const offer=(id,status,seconds,extra={})=>({id,supplierId:'shop',state:'cancelled',orderType:'express',expressOrder:{acceptFlow:2,
    events:status==='declined'?[{state:status,supplierId:'shop',at:`2026-11-27T09:00:${seconds}.000Z`}]:[]},
    shopAcceptance:{supplierId:'shop',assignedAt:'2026-11-27T09:00:00.000Z',status,
      ...(status==='accepted'?{acceptedAt:`2026-11-27T09:00:${seconds}.000Z`}:{})},...extra});
  orders.push(offer('accepted','accepted','20'),offer('declined','declined','10'),offer('timeout','timed_out','00'),
    offer('pending','pending','00'),offer('withdrawn','withdrawn','00'),offer('test','accepted','02',{reviewData:true}),
    offer('old','accepted','01',{shopAcceptance:{supplierId:'shop',status:'accepted',assignedAt:'2026-10-01T00:00:00.000Z',acceptedAt:'2026-10-01T00:00:01.000Z'}}));
  orders.push({id:'queue',supplierId:'shop',state:'production'});
  return {orders,shopReviews,users:[{id:'client',name:'Mira Willow Hart',email:'private@example.invalid'}]};
}
test('shop summary uses quality, five descending bars, deduplicated tags, resolved offers and a private latest review', () => {
  const store=fixture(),result=shopRatingsSummary(store,'shop',AT);
  assert.equal(result.average,3.6);assert.equal(result.count,5);
  assert.deepEqual(result.starBars,[{stars:5,count:2},{stars:4,count:1},{stars:3,count:1},{stars:2,count:0},{stars:1,count:1}]);
  assert.deepEqual(result.topTags,[{tag:'Clear print',count:3},{tag:'Friendly',count:3},{tag:'Faded print',count:2}]);
  assert.equal(result.acceptRate.rate,0.3333);assert.equal(result.averageAnswerSeconds,15);assert.equal(result.jobsAhead,1);
  assert.deepEqual(result.latestReview,{reviewer:'Mira H.',qualityStars:1,tags:['Faded print'],comment:null,createdAt:'2026-11-24T00:00:00.000Z'});
  assert.ok(!JSON.stringify(result).includes('private@'));
});
test('four reviews show no rating data; fifth opens summary; marked orders never contribute', () => {
  const store=fixture();store.shopReviews.pop();
  assert.equal(shopRatingsSummary(store,'shop',AT),null);
  store.shopReviews.push({id:'fifth',supplierId:'shop',orderId:'test',qualityStars:5});
  assert.equal(shopRatingsSummary(store,'shop',AT),null);
});

test('summary answer times omit missing, negative, future, old and unresolved answers', () => {
  const store=fixture();
  store.orders=store.orders.filter(order=>!order.expressOrder);
  const add=(id,status,assignedAt,answeredAt)=>store.orders.push({id,supplierId:'shop',state:'cancelled',orderType:'express',expressOrder:{acceptFlow:2,events:[]},
    shopAcceptance:{supplierId:'shop',status,assignedAt,acceptedAt:answeredAt}});
  add('boundary','accepted','2026-10-28T10:00:00.000Z','2026-10-28T10:00:01.000Z');
  add('negative','accepted','2026-11-27T09:00:00.000Z','2026-11-27T08:59:59.000Z');
  add('future','accepted','2026-11-27T09:00:00.000Z','2026-11-28T00:00:00.000Z');
  add('missing','accepted','2026-11-27T09:00:00.000Z',undefined);
  add('open','pending','2026-11-27T09:00:00.000Z','2026-11-27T09:00:20.000Z');
  let result=shopRatingsSummary(store,'shop',AT);
  assert.equal(result.averageAnswerSeconds,null);
  assert.equal(result.acceptRate.offered,3);
  add('valid','accepted','2026-11-27T09:00:00.000Z','2026-11-27T09:00:09.000Z');
  result=shopRatingsSummary(store,'shop',AT);
  assert.equal(result.averageAnswerSeconds,9);
  assert.equal(result.acceptRate.offered,4);
});
test('summaries isolate shops, count repeated legacy selections once and use safe reviewer names', () => {
  const store=fixture();
  store.shopReviews[0].tags=['Clear print','Clear print','Friendly'];
  store.shopReviews.push({id:'unrelated',orderId:'unrelated',supplierId:'other',qualityStars:1,tags:['Rude']});
  store.users[0].name='https://example.invalid';
  let result=shopRatingsSummary(store,'shop',AT);
  assert.equal(result.count,5);assert.equal(result.topTags[0].count,3);
  assert.equal(result.latestReview.reviewer,'Client');
  store.users[0].name='Mira';
  result=shopRatingsSummary(store,'shop',AT);
  assert.equal(result.latestReview.reviewer,'Mira');
  assert.equal(shopRatingsSummary(store,'other',AT),null);
});

test('configured review minimum controls public stars and summaries', async () => {
  const { publicShopRating, shopRatingsSummary } = await import('../src/shop-rating.js');
  const store = { settings: { shopLeaderboard: { minimumReviewsForStars: 2 } },
    orders: [{ id: 'review_order' }], shopReviews: [{ id: 'review_1', orderId: 'review_order', supplierId: 'shop', qualityStars: 4 }] };
  assert.equal(publicShopRating(store, 'shop'), null);
  store.shopReviews.push({ id: 'review_2', orderId: 'review_order', supplierId: 'shop', qualityStars: 5 });
  assert.deepEqual(publicShopRating(store, 'shop'), { average: 4.5, count: 2 });
  assert.equal(shopRatingsSummary(store, 'shop', '2026-11-01T00:00:00Z').count, 2);
  store.settings.shopLeaderboard.minimumReviewsForStars = 3;
  assert.equal(shopRatingsSummary(store, 'shop', '2026-11-01T00:00:00Z'), null);
});
test('jobs ahead counts only work really in the shop line', () => {
  const assigned=(id,status,extra={})=>({id,supplierId:'shop',state:'supplier_assigned',orderType:'express',
    expressOrder:{acceptFlow:extra.acceptFlow??2},shopAcceptance:{supplierId:'shop',assignedAt:'2026-10-26T00:00:00.000Z',status},...extra});
  const regular=(id,state,extra={})=>({id,supplierId:'shop',state,...extra});
  const orders=[
    // Not in the line: refused or closed offers on either accept flow, and stale old offers.
    assigned('x_timeout2','timed_out'),assigned('x_decline2','declined'),
    assigned('x_timeout1','timed_out',{acceptFlow:1}),assigned('x_decline1','declined',{acceptFlow:1}),
    assigned('x_withdrawn','withdrawn'),assigned('x_given_back','given_back',{acceptFlow:1}),
    regular('r_timeout','supplier_assigned',{shopAcceptance:{supplierId:'shop',status:'timed_out'},
      shopRecovery:{status:'awaiting_client',originalSupplierId:'shop'}}),
    regular('r_recovering','production',{shopRecovery:{status:'ops_review',originalSupplierId:'shop'}}),
    regular('other_shop','production',{supplierId:'other'}),
    regular('done','completed'),regular('moved','cancelled'),
    // In the line.
    assigned('x_pending','pending'),assigned('x_discussing','discussing'),assigned('x_pending1','pending',{acceptFlow:1}),
    regular('x_paid','payment_authorized',{orderType:'express',shopAcceptance:{supplierId:'shop',status:'accepted'}}),
    regular('x_printing','production',{orderType:'express'}),regular('x_check','supplier_self_qc',{orderType:'express'}),
    regular('r_pending','supplier_assigned',{shopAcceptance:{supplierId:'shop',status:'pending'}}),
    regular('r_legacy','supplier_assigned'),
    regular('r_paid','payment_authorized'),regular('r_production','production'),regular('r_qc','supplier_self_qc'),
    regular('r_back','production',{shopRecovery:{status:'accepted',originalSupplierId:'shop'}}),
    regular('r_moved_here','production',{shopRecovery:{status:'ops_review',originalSupplierId:'other'}}),
  ];
  assert.equal(shopJobsAhead({orders},'shop'),13);
  // Test orders stay out of a real shop's line and count at a test shop.
  const test=[regular('t_paid','production',{reviewData:true}),regular('t_pending','supplier_assigned',{reviewData:true})];
  assert.equal(shopJobsAhead({orders:[...orders,...test],users:[{id:'shop'}]},'shop'),13);
  assert.equal(shopJobsAhead({orders:[...orders,...test],users:[{id:'shop',reviewData:true}]},'shop'),2);
  assert.equal(shopJobsAhead({orders:orders.filter(o=>o.id.startsWith('x_timeout')||o.id.startsWith('x_decline'))},'shop'),0);
});
test('a replacement shop keeps a job moved to it while the client pays the top-up; the failed shop does not', () => {
  // As the recovery route leaves it: the parent and job at the replacement, the failed shop's closed acceptance kept.
  const order={id:'moved',supplierId:'new_shop',state:'supplier_assigned',
    shopAcceptance:{supplierId:'old_shop',status:'timed_out'},shopRecovery:{status:'awaiting_payment',originalSupplierId:'old_shop'}};
  const store={orders:[order],users:[{id:'new_shop'},{id:'old_shop'}]};
  assert.equal(shopJobsAhead(store,'new_shop'),1);
  assert.equal(shopJobsAhead(store,'old_shop'),0);
  // Top-up confirmed: the recovery is accepted and the replacement gets a fresh window.
  Object.assign(order,{shopAcceptance:{supplierId:'new_shop',status:'pending'},shopRecovery:{status:'accepted',originalSupplierId:'old_shop'}});
  assert.equal(shopJobsAhead(store,'new_shop'),1);
  assert.equal(shopJobsAhead(store,'old_shop'),0);
  // The replacement then lets it lapse: out of its line too.
  order.shopAcceptance.status='timed_out';
  assert.equal(shopJobsAhead(store,'new_shop'),0);
});
test('an accepted Express job counts through its payment hold; regular and unaccepted holds do not', () => {
  const hold=(id,state,extra={})=>({id,supplierId:'shop',state,orderType:'express',shopAcceptance:{supplierId:'shop',status:'accepted'},...extra});
  const orders=[hold('wait','awaiting_initial_payment'),hold('review','initial_payment_review'),
    hold('other_shop_accept','awaiting_initial_payment',{shopAcceptance:{supplierId:'other',status:'accepted'}}),
    hold('not_accepted','awaiting_initial_payment',{shopAcceptance:{supplierId:'shop',status:'withdrawn'}}),
    {id:'regular_wait',supplierId:'shop',state:'awaiting_initial_payment'},{id:'regular_review',supplierId:'shop',state:'initial_payment_review'}];
  assert.equal(shopJobsAhead({orders,users:[{id:'shop'}]},'shop'),2);
  orders[0].state='payment_authorized'; orders[1].state='cancelled';
  assert.equal(shopJobsAhead({orders,users:[{id:'shop'}]},'shop'),1);
});
