import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadHotReadStore, loadStore, saveStore } from '../src/postgres-store.js';
import { startListingReview } from '../src/catalog-review-state.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { createSignupDocuments } from '../src/document-capabilities.js';
import { fixture, AT, id } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';
import { instrument } from './fixtures/order-reads.js';
import { routeWaitingShops } from '../src/waiting-shops.js';
import { resetDatabase } from './fixtures/reset-database.js';

const skip = !process.env.DATABASE_URL;
const base = '/ops/supplier-onboarding/waiting-shops';
const map = '/express/shops?lat=7.06&lng=125.6&fulfillmentMode=pickup&verifiedOnly=true';
const locations = '/express/shops/locations?productType=documents&paper=a4&fulfillmentMode=pickup';
const history = '/audit?settingsSection=supplierOnboarding&limit=10';
const ok = response => {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
};

async function setup(t, configure = () => {}, legacyShopId = null) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  store.taxonomy = defaultTaxonomy();
  for (const key of ['orders', 'orderJobs', 'orderLineItems', 'orderLineItemOptions', 'orderInvoices']) store[key] = [];
  for (const shopId of ['supplier', 'replacement']) {
    const approval = store.approvalCases.find(row => row.userId === shopId);
    Object.assign(approval, { status: 'pending', decidedAt: null });
    store.users.find(row => row.id === shopId).verificationStatus = 'pending';
    const profile = store.supplierProfiles.find(row => row.userId === shopId);
    profile.schedule = { utcOffsetMinutes: 480, week: [0,1,2,3,4,5,6].map(weekday => ({ weekday, opensMinute: 0, closesMinute: 1440 })), closures: [] };
    const price = { bw: 200, light: 400, full: 600 };
    const documents = { papers: ['a4','long'], colours: ['bw','colour'], pricesMinor: { a4:price, long:price }, duplex:true, finishing:{} };
    if (shopId === legacyShopId) delete documents.pricesMinor;
    createSignupDocuments(store, shopId, documents, { id, at: AT });
    store.supplierSignups.push({ clerkUserId: 'clerk_' + shopId, supplierId: shopId, version: 5, updatedAt: AT,
      steps: { prints: { documents }, finish: { at: AT, autoApproved: false } } });
  }
  configure(store);
  await db.transaction(() => saveStore(db, store));
  return { db, api: await apiForTest(t) };
}
const inputFor = row => ({ shopId: row.shopId, reviewVersion: row.reviewVersion, photosUnbranded: true });

test('waiting shop approval honors roles and manual attestation, persists both decisions and appears on the next Express map read', { skip }, async t => {
  const { db, api } = await setup(t, store => {
    for (const signup of store.supplierSignups) delete signup.steps.finish;
    store.supplierSignups.find(row => row.supplierId === 'supplier').steps.eligibility = {registrantRole:'owner',adult:true};
    store.files.push({ ...store.files.find(f => f.fileId === 'photo_supplier'), fileId:'payout_qr', objectKey:'private/qr', purpose:'supplier_payout_qr' });
    store.supplierPayoutAccounts.push({ supplierId:'supplier', provider:'other', accountName:'Shop', qrFileId:'payout_qr', updatedAt:AT });
    store.supplierPayoutPolicies.push({ supplierId:'supplier', holder:'business', consent:{accepted:true,wording:'Saved consent',at:AT}, updatedAt:AT });
    store.shopMemberships.push({ shopId:'supplier', userId:'supplier', role:'owner', status:'active', createdAt:AT, updatedAt:AT });
    const document = store.catalogItems.find(item => item.supplierId === 'supplier' && item.signupDocumentStandard);
    store.files.push({...store.files.find(f => f.fileId === 'photo_supplier'),fileId:'review_photo',objectKey:'private/review_photo'});
    store.catalogItemPhotos.push({catalogItemId:document.id,fileId:'review_photo',sortOrder:0,createdAt:AT});
  });
  assert.deepEqual(ok(await api('ops','GET',base)).shops, []);
  const finish = ok(await api('supplier','POST','/me/supplier-signup/finish',{expectedVersion:5}));
  assert.equal(finish.live,false);
  const path = base + '/supplier/approve';
  for (const [actor, status] of [[null,401], ['supplier',403], ['client',403], ['rider',403]]) {
    for (const [method, url] of [['GET', base], ['POST',path], ['POST',base + '/approve']]) {
      assert.equal((await api(actor, method, url, method === 'POST' ? {} : undefined)).status, status);
    }
  }
  const shops = ok(await api('ops', 'GET', base)).shops;
  assert.deepEqual(shops, ok(await api('admin','GET',base)).shops);
  assert.equal(shops.length, 1);
  const [row] = shops;
  const expectedScope = (await loadStore(db)).catalogItems
    .filter(item => item.supplierId === 'supplier' && item.signupDocumentStandard)
    .map(({id,version}) => ({id,version})).sort((a,b) => a.id.localeCompare(b.id));
  assert.deepEqual({ ...row, reviewVersion: undefined }, { shopId: 'supplier', shopName: 'Fixture shop', signupAt: AT, finishedAt: finish.signup.steps.finish.at,
    area: 'Pickup', approvalStatus: 'pending', listingCount: 5, listingsWaiting: 4, standardListingsWaiting: 4, listingsNeedingRevision: 0,
    documentPricesSet: true, printLayoutsSet: true, mapPinSet: true, pendingStandardListings:expectedScope, blockingReason: null, reviewVersion: undefined });
  const input = inputFor(row);
  assert.equal((await api('ops','POST',path,input)).status,403);
  assert.equal((await api('ops','POST',base+'/approve',{shops:[input]})).status,403);
  assert.equal((await api('admin','POST',path,{ ...input, photosUnbranded: false })).body.error, 'photo_review_required');
  const [unattested] = ok(await api('admin','POST',base+'/approve',{shops:[{shopId:row.shopId,reviewVersion:row.reviewVersion}]})).results;
  assert.equal(unattested.error,'photo_review_required');
  assert.equal((await api('admin','POST',path,{ ...input, reviewVersion:'0'.repeat(64) })).body.error, 'waiting_shop_stale');
  assert.equal(ok(await api('client','GET',map)).shops.some(shop => shop.supplierId === 'supplier'), false);
  assert.ok(!ok(await api('client','GET',locations)).shops.some(shop => shop.supplierId === 'supplier' && shop.availability === 'open'));
  const result = ok(await api('admin','POST',path,input));
  assert.equal(ok(await api('client','GET',locations)).shops.find(shop => shop.supplierId === 'supplier')?.availability, 'open');
  assert.equal(result.outcome,'approved');
  assert.equal(result.approvedListingIds.length,4);
  const visible = ok(await api('client','GET',map)).shops.find(shop => shop.supplierId === 'supplier');
  assert.ok(visible?.selectable);
  assert.deepEqual(visible.catalogItemIds.sort(), result.approvedListingIds);
  assert.deepEqual(ok(await api('admin','GET',base)).shops, []);
  assert.equal(ok(await api('admin','POST',path,input)).outcome, 'already_approved');
  const saved = await loadStore(db);
  assert.equal(saved.approvalCases.find(c => c.id === 'case_supplier').status, 'approved');
  assert.equal(saved.approvalCaseEvents.filter(e => e.approvalCaseId === 'case_supplier' && e.toStatus === 'approved').length, 1);
  const reviews = saved.auditLog.filter(e => e.action === 'catalog_item.review');
  assert.equal(reviews.length, 4);
  assert.ok(reviews.every(e => e.actorId === 'admin' && e.detail.photosUnbranded && e.detail.reviewedVersion === 1));
  assert.equal(saved.auditLog.filter(e => e.action === 'approval_case.approve').length, 1);
  assert.equal(saved.notifications.filter(n => n.type === 'catalog_review_decided' && n.userId === 'supplier').length, 4);
});

for (const reason of ['no_document_prices','no_print_layouts','no_map_pin','listing_incomplete','supplier_profile_incomplete','service_not_live','manual_listing_review_required','item_inactive']) {
  test('bulk approval isolates ' + reason + ' and preserves nonstandard review and map visibility', { skip }, async t => {
    const { db, api } = await setup(t, store => {
      const docs = store.catalogItems.filter(i => i.supplierId === 'supplier' && i.signupDocumentStandard);
      if (reason === 'no_document_prices') for (const item of docs) {
        Object.assign(item, { reviewStatus:'approved', expressPricing:null, basePriceMinor:0 });
      }
      if (reason === 'no_print_layouts' || reason === 'manual_listing_review_required') {
        for (const item of docs) item.printLayouts = [];
      }
      if (reason === 'manual_listing_review_required') {
        // This draft supplies a saved price and layout, but only Listing reviews can approve it.
        Object.assign(store.catalogItems.find(i => i.id === 'item_supplier'), {
          reviewStatus:'pending', supplierServiceId:docs[0].supplierServiceId, subcategoryCode:'document_printing',
          pricingUnit:'per_page', express:true, printLayouts:['fit_to_paper'],
        });
      }
      if (reason === 'item_inactive') for (const item of docs) item.active = false;
      if (reason === 'service_not_live') {
        Object.assign(store.supplierServices.find(service => service.id === docs[0].supplierServiceId),
          {state:'suspended', suspendedAt:AT, suspendedBy:'ops', suspendReason:'Document service on hold'});
      }
      if (reason === 'no_map_pin') store.supplierProfiles = store.supplierProfiles.filter(p => p.userId !== 'supplier');
      if (reason === 'listing_incomplete') store.catalogOptionGroups.filter(g => g.catalogItemId === docs.at(-1).id).forEach(g => { g.required = false; });
      if (reason === 'supplier_profile_incomplete') store.supplierProfiles.find(p => p.userId === 'supplier').shopName = 'Temporary';
      store.catalogItems.find(i => i.id === 'item_replacement').reviewStatus = 'pending';
      store.supplierProfiles.find(p => p.userId === 'replacement').mapVisibility = {clients:false, shops:true, riders:true, version:1};
    });
    const shops = ok(await api('ops','GET',base)).shops;
    const blocked = shops.find(s => s.shopId === 'supplier'), ready = shops.find(s => s.shopId === 'replacement');
    assert.equal(blocked.blockingReason,reason);
    if (['service_not_live', 'manual_listing_review_required', 'item_inactive'].includes(reason)) {
      assert.equal(blocked.documentPricesSet,true);
      assert.equal(blocked.printLayoutsSet,true);
    }
    assert.equal(ready.listingsWaiting,5);
    assert.equal(ready.standardListingsWaiting,4);
    const refusal = await api('admin','POST',base+'/supplier/approve',inputFor(blocked));
    assert.equal(refusal.status,409);
    assert.equal(refusal.body.error,reason);
    const bulk = { shops:[inputFor(blocked), inputFor(ready), {shopId:'unknown'}] };
    const {results} = ok(await api('admin','POST',base+'/approve',bulk));
    assert.deepEqual(results.map(r => r.error || r.outcome), [reason, 'approved', 'waiting_shop_not_found']);
    assert.equal(results[0].status,409);
    assert.equal(results[2].status,404);
    assert.equal(ok(await api('admin','POST',base+'/approve',bulk)).results[1].outcome,'already_approved');
    assert.equal(ok(await api('client','GET',map)).shops.some(s => s.supplierId === 'replacement'),false);
    const saved = await loadStore(db);
    assert.equal(saved.approvalCases.find(c => c.userId === 'supplier').status,'pending');
    if (reason === 'service_not_live') {
      const service = saved.supplierServices.find(s => s.supplierId === 'supplier' && s.categoryCode === 'document_publication');
      assert.equal(service.state,'suspended');
      assert.equal(service.suspendReason,'Document service on hold');
      assert.equal(ok(await api('client','GET',map)).shops.some(s => s.supplierId === 'supplier'),false);
    }
    const originalStatus = reason === 'no_document_prices' ? 'approved' : 'pending';
    assert.ok(saved.catalogItems.filter(i => i.supplierId === 'supplier' && i.signupDocumentStandard).every(i => i.reviewStatus === originalStatus));
    assert.equal(saved.catalogItems.find(i => i.id === 'item_replacement').reviewStatus,'pending');
    assert.deepEqual(saved.auditLog.filter(e => e.action === 'approval_case.approve').map(e => e.entityId),['case_replacement']);
    assert.equal(saved.auditLog.filter(e => e.action === 'catalog_item.review').length,4);
    assert.equal(ok(await api('ops','GET',base)).shops.find(s => s.shopId === 'replacement').blockingReason,'manual_listing_review_required');
  });
}

function completeLegacySignup(store) {
  const shopId = 'supplier';
  const signup = store.supplierSignups.find(s => s.supplierId === shopId);
  delete signup.steps.finish;
  store.shopTeamSettings.push({shopId, jobsHandledBy:'just_me', showRankingToStaff:false, updatedAt:AT});
  const photo = store.files.find(f => f.fileId === 'photo_supplier');
  store.files.push({...photo, fileId:'legacy_payout', objectKey:'private/legacy_payout', purpose:'supplier_payout_qr'});
  store.supplierPayoutAccounts.push({ supplierId:shopId, provider:'other', accountName:'Shop', qrFileId:'legacy_payout', updatedAt:AT });
  store.supplierPayoutPolicies.push({ supplierId:shopId, holder:'business', consent:{accepted:true,wording:'Saved consent',at:AT}, updatedAt:AT });
  for (const item of store.catalogItems.filter(i => i.supplierId === shopId && i.express)) {
    const fileId = 'photo_' + item.id;
    store.files.push({ ...photo, fileId, objectKey:'private/' + fileId });
    store.catalogItemPhotos.push({ catalogItemId:item.id, fileId, sortOrder:0, createdAt:AT });
  }
}

test('a completed legacy shop with a reviewed per-page document price can be approved and seen on the map', { skip }, async t => {
  const { db, api } = await setup(t, store => {
    completeLegacySignup(store);
    for (const item of store.catalogItems.filter(i => i.supplierId === 'supplier' && i.express)) item.reviewStatus = 'approved';
    store.catalogItemPhotos = store.catalogItemPhotos.filter(photo => photo.catalogItemId !== 'item_supplier');
  }, 'supplier');
  // A flyer outside the document graph still counts toward the legacy checklist.
  assert.ok(!ok(await api('ops','GET',base)).shops.some(shop => shop.shopId === 'supplier'));
  await db.query(`INSERT INTO supplier_catalog_item_photos (catalog_item_id,file_id,sort_order,created_at)
    VALUES ('item_supplier','photo_supplier',0,$1)`, [AT]);
  const row = ok(await api('ops','GET',base)).shops.find(s => s.shopId === 'supplier');
  assert.equal(row.finishedAt,null);
  assert.equal(row.standardListingsWaiting,0);
  assert.equal(row.documentPricesSet,true);
  assert.equal(row.printLayoutsSet,true);
  assert.equal(row.blockingReason,null);
  assert.equal(ok(await api('admin','POST',base+'/supplier/approve',inputFor(row))).outcome,'approved');
  assert.equal(ok(await api('client','GET',locations)).shops.find(s => s.supplierId === 'supplier')?.availability,'open');
});

test('clearing inherited formats blocks a reviewed legacy shop until its document service accepts files again', { skip }, async t => {
  let serviceId;
  const { db, api } = await setup(t, store => {
    completeLegacySignup(store);
    const documents = store.catalogItems.filter(i => i.supplierId === 'supplier' && i.express);
    serviceId = documents[0].supplierServiceId;
    for (const item of documents) item.reviewStatus = 'approved';
  }, 'supplier');
  const formats = '/me/supplier-services/' + serviceId + '/file-formats';
  const cleared = ok(await api('supplier','PUT',formats,{expectedVersion:1,formatCodes:[]}));
  const row = ok(await api('ops','GET',base)).shops.find(s => s.shopId === 'supplier');
  assert.equal(row.listingsWaiting,0);
  assert.equal(row.blockingReason,'listing_incomplete');
  const refusal = await api('admin','POST',base+'/supplier/approve',inputFor(row));
  assert.equal(refusal.status,409);
  assert.equal(refusal.body.error,row.blockingReason);
  assert.deepEqual(refusal.body.blockers,['accepted_file_formats']);
  const [result] = ok(await api('admin','POST',base+'/approve',{shops:[inputFor(row)]})).results;
  assert.deepEqual(result,{shopId:'supplier',status:409,error:row.blockingReason,blockers:['accepted_file_formats']});
  const state = await loadStore(db);
  assert.equal(state.approvalCases.find(c => c.userId === 'supplier').status,'pending');
  assert.ok(!state.auditLog.some(e => ['approval_case.approve','catalog_item.review'].includes(e.action)));
  ok(await api('supplier','PUT',formats,{expectedVersion:cleared.service.version,formatCodes:['pdf']}));
  assert.equal(ok(await api('ops','GET',base)).shops.find(s => s.shopId === 'supplier').blockingReason,null);
  assert.equal(ok(await api('admin','POST',base+'/supplier/approve',inputFor(row))).outcome,'approved');
  assert.equal(ok(await api('client','GET',locations)).shops.find(s => s.supplierId === 'supplier')?.availability,'open');
});

test('a reviewed shop with prices and layouts on different variants needs a layout on a priced variant', { skip }, async t => {
  const { db, api } = await setup(t, store => {
    completeLegacySignup(store);
    for (const item of store.catalogItems.filter(i => i.supplierId === 'supplier' && i.express)) {
      item.reviewStatus = 'approved';
      if (item.name.startsWith('A4')) item.printLayouts = [];
      else item.basePriceMinor = 0;
    }
  }, 'supplier');
  const row = ok(await api('ops','GET',base)).shops.find(s => s.shopId === 'supplier');
  assert.equal(row.listingsWaiting,0);
  assert.equal(row.documentPricesSet,true);
  assert.equal(row.printLayoutsSet,true);
  assert.equal(row.blockingReason,'no_print_layouts');
  const refusal = await api('admin','POST',base+'/supplier/approve',inputFor(row));
  assert.equal(refusal.status,409);
  assert.equal(refusal.body.error,row.blockingReason);
  assert.equal((await loadStore(db)).approvalCases.find(c => c.userId === 'supplier').status,'pending');
});

for (const review of ['initial review', 'revision review']) {
  test('saved legacy prices and layouts awaiting '+review+' are reported on an approved shop', { skip }, async t => {
    const { db, api } = await setup(t, store => {
      completeLegacySignup(store);
      if (review === 'revision review') {
        for (const item of store.catalogItems.filter(i => i.supplierId === 'supplier' && i.express)) {
          const {basePriceMinor, printLayouts} = item;
          Object.assign(item, {reviewStatus:'approved', basePriceMinor:0, printLayouts:[]});
          startListingReview(store,item);
          Object.assign(item, {basePriceMinor, printLayouts});
        }
      }
      Object.assign(store.approvalCases.find(c => c.userId === 'supplier'), {status:'approved', decidedAt:AT});
      store.users.find(u => u.id === 'supplier').verificationStatus = 'approved';
      store.supplierServices.find(s => s.supplierId === 'supplier' && s.categoryCode === 'document_publication').state = 'live';
    }, 'supplier');
    const row = ok(await api('ops','GET',base)).shops.find(s => s.shopId === 'supplier');
    assert.equal(row.finishedAt,null);
    assert.equal(row.listingsWaiting,4);
    assert.equal(row.standardListingsWaiting,0);
    assert.equal(row.documentPricesSet,true);
    assert.equal(row.printLayoutsSet,true);
    assert.equal(row.blockingReason,'manual_listing_review_required');
    const refusal = await api('admin','POST',base+'/supplier/approve',inputFor(row));
    assert.equal(refusal.status,409);
    assert.equal(refusal.body.error,row.blockingReason);
    const state = await loadStore(db);
    const documents = state.catalogItems.filter(i => i.supplierId === 'supplier' && i.express);
    assert.ok(documents.every(i => i.reviewStatus === 'pending'));
    assert.ok(!state.auditLog.some(e => ['approval_case.approve','catalog_item.review'].includes(e.action)));
    assert.ok(!ok(await api('client','GET',locations)).shops.some(s => s.supplierId === 'supplier' && s.availability === 'open'));
    const item = documents.find(i => i.name === 'A4 B&W documents');
    ok(await api('ops','POST','/ops/catalog-reviews/'+item.id+'/decision',{expectedVersion:item.version,status:'approved',photosUnbranded:true}));
    assert.equal(ok(await api('client','GET',locations)).shops.find(s => s.supplierId === 'supplier')?.availability,'open');
  });
}

test('a suspended service leaves other publishable document variants available on the map', { skip }, async t => {
  let heldId;
  const { api } = await setup(t, store => {
    const item = store.catalogItems.find(i => i.supplierId === 'supplier' && i.signupDocumentStandard);
    const service = store.supplierServices.find(s => s.id === item.supplierServiceId);
    store.supplierServices.push({...service,id:'held-documents',state:'suspended',suspendedAt:AT,suspendedBy:'ops',suspendReason:'Manual hold'});
    store.supplierServiceFileFormats.push({supplierServiceId:'held-documents',formatCode:'pdf'});
    item.supplierServiceId = 'held-documents';
    heldId = item.id;
  });
  const row = ok(await api('ops','GET',base)).shops.find(s => s.shopId === 'supplier');
  assert.equal(row.blockingReason,null);
  const approved = ok(await api('admin','POST',base+'/supplier/approve',inputFor(row)));
  const visible = ok(await api('client','GET',map)).shops.find(s => s.supplierId === 'supplier');
  assert.deepEqual(visible.catalogItemIds.sort(), approved.approvedListingIds.filter(id => id !== heldId));
});

test('one pending variant missing layouts does not hide other approved variants from Express', { skip }, async t => {
  let missingLayoutId;
  const { api } = await setup(t, store => {
    const variant = store.catalogItems.find(i => i.supplierId === 'supplier' && i.signupDocumentStandard);
    missingLayoutId = variant.id;
    variant.printLayouts = [];
  });
  const row = ok(await api('admin','GET',base)).shops.find(s => s.shopId === 'supplier');
  assert.equal(row.printLayoutsSet,true);
  assert.equal(row.blockingReason,null);
  const result = ok(await api('admin','POST',base+'/supplier/approve',inputFor(row)));
  assert.ok(result.approvedListingIds.includes(missingLayoutId));
  assert.equal(result.approvedListingIds.length,4);
  const visible = ok(await api('client','GET',map)).shops.find(s => s.supplierId === 'supplier');
  assert.deepEqual(visible.catalogItemIds.sort(), result.approvedListingIds.filter(id => id !== missingLayoutId));
  assert.equal(ok(await api('client','GET',locations)).shops.find(s => s.supplierId === 'supplier')?.availability,'open');
});

test('approved shops can clear pending listings while returned revisions stay with the shop', { skip }, async t => {
  const { db, api } = await setup(t, store => {
    const approval = store.approvalCases.find(c => c.userId === 'supplier');
    Object.assign(approval, { status: 'approved', decidedAt: AT });
    store.users.find(u => u.id === 'supplier').verificationStatus = 'approved';
    const generated = store.catalogItems.filter(i => i.supplierId === 'supplier' && i.signupDocumentStandard);
    Object.assign(generated[0], {reviewStatus:'needs_revision', reviewReason:'Clarify the listed size', reviewedBy:'admin', reviewedAt:AT});
    store.supplierServices.find(s => s.id === generated[0].supplierServiceId).state = 'live';
  });
  const row = ok(await api('ops','GET',base)).shops.find(s => s.shopId === 'supplier');
  assert.equal(row.listingsNeedingRevision,1);
  assert.equal(row.standardListingsWaiting,3);
  const attempt = () => api('admin','POST',base+'/supplier/approve',inputFor(row));
  const results = (await Promise.all([attempt(),attempt()])).map(ok);
  assert.deepEqual(results.map(r => r.outcome).sort(), ['already_approved','approved']);
  const after = ok(await api('admin','GET',base)).shops.find(s => s.shopId === 'supplier');
  assert.equal(after.listingsNeedingRevision,1);
  assert.equal(after.blockingReason,'manual_listing_review_required');
  const audit = (await loadStore(db)).auditLog;
  assert.equal(audit.filter(e => e.action === 'approval_case.approve').length,0);
  assert.equal(audit.filter(e => e.action === 'catalog_item.review').length,3);
});

test('single and bulk confirmation bind exact standard listing IDs and versions and leave custom document reviews pending', { skip }, async t => {
  const selections = new Map(), customIds = [];
  const { db, api } = await setup(t, store => {
    for (const shopId of ['supplier','replacement']) {
      const [standard, custom, ...approved] = store.catalogItems.filter(i => i.supplierId === shopId && i.signupDocumentStandard);
      custom.signupDocumentStandard = false;
      customIds.push(custom.id);
      for (const item of approved) item.reviewStatus = 'approved';
      selections.set(shopId,[{id:standard.id,version:standard.version}]);
    }
  });
  const shops = ok(await api('ops','GET',base)).shops;
  const confirmation = row => ({shopId:row.shopId,reviewVersion:row.reviewVersion,expectedStandardListings:row.pendingStandardListings});
  for (const row of shops) {
    assert.equal(row.listingsWaiting,2);
    assert.deepEqual(row.pendingStandardListings,selections.get(row.shopId));
  }
  const supplier = shops.find(s => s.shopId === 'supplier'), replacement = shops.find(s => s.shopId === 'replacement');
  const path = base+'/supplier/approve';
  const [item] = supplier.pendingStandardListings;
  for (const mismatch of [[],[{id:customIds[0],version:item.version}],[{id:item.id,version:item.version+1}],[item,item]]) {
    const refused = await api('admin','POST',path,{...confirmation(supplier),expectedStandardListings:mismatch});
    assert.equal(refused.status,409);
    assert.equal(refused.body.error,'waiting_shop_stale');
  }
  const bulk = ok(await api('admin','POST',base+'/approve',{shops:[
    {...confirmation(supplier),expectedStandardListings:replacement.pendingStandardListings},{...confirmation(replacement),photosUnbranded:false},
  ]})).results;
  assert.deepEqual([bulk[0].status,bulk[0].error],[409,'waiting_shop_stale']);
  assert.deepEqual(bulk[1].approvedListingIds,[replacement.pendingStandardListings[0].id]);
  assert.deepEqual(ok(await api('admin','POST',path,confirmation(supplier))).approvedListingIds,[item.id]);
  assert.equal((await api('admin','POST',path,confirmation(supplier))).status,409);
  assert.equal(ok(await api('admin','POST',path,inputFor(supplier))).outcome,'already_approved');
  const saved = await loadStore(db);
  assert.ok(customIds.every(id => saved.catalogItems.find(i => i.id === id).reviewStatus === 'pending'));
  assert.equal(saved.auditLog.filter(e => e.action === 'catalog_item.review').length,2);
  assert.ok(saved.auditLog.filter(e => e.action === 'catalog_item.review').every(e => e.detail.photosUnbranded === false && !e.detail.photoFileIds.length));
});

test('approved legacy shops without a signup appear only while their Express document setup needs work', { skip }, async t => {
  const { db, api } = await setup(t, store => {
    completeLegacySignup(store);
    store.supplierSignups = [];
    const approval = store.approvalCases.find(c => c.userId === 'supplier');
    Object.assign(approval, {status:'approved', decidedAt:AT});
    store.users.find(u => u.id === 'supplier').verificationStatus = 'approved';
    for (const item of store.catalogItems.filter(i => i.supplierId === 'supplier' && i.express)) item.reviewStatus = 'approved';
    store.supplierServices.find(s => s.supplierId === 'supplier' && s.categoryCode === 'document_publication').state = 'live';
  }, 'supplier');
  const rows = async () => ok(await api('ops','GET',base)).shops;
  assert.deepEqual(await rows(),[]);
  assert.equal(ok(await api('client','GET',locations)).shops.find(s => s.supplierId === 'supplier')?.availability,'open');
  await db.query("UPDATE supplier_profiles SET express_enabled=false WHERE user_id='supplier'");
  assert.equal((await rows())[0].blockingReason,'express_off');
  await db.query("UPDATE supplier_profiles SET express_enabled=true WHERE user_id='supplier'");
  await db.query("UPDATE supplier_catalog_items SET express=false WHERE supplier_id='supplier'");
  let row = (await rows())[0];
  assert.deepEqual([row.blockingReason,row.documentPricesSet,row.printLayoutsSet],['express_off',true,true]);
  await db.query("UPDATE supplier_catalog_items SET express=true, print_layouts='{}' WHERE supplier_id='supplier' AND subcategory_code='document_printing'");
  assert.equal((await rows())[0].blockingReason,'no_print_layouts');
  await db.query("UPDATE supplier_catalog_items SET base_price_minor=0 WHERE supplier_id='supplier' AND express");
  assert.equal((await rows())[0].blockingReason,'no_document_prices');
  await db.query("DELETE FROM supplier_catalog_items WHERE supplier_id='supplier' AND express");
  row = (await rows())[0];
  assert.equal(row.blockingReason,'no_document_listing');
  assert.equal(row.listingCount,1);
  await db.query("DELETE FROM supplier_catalog_items WHERE supplier_id='supplier'");
  row = (await rows())[0];
  assert.deepEqual([row.shopId,row.approvalStatus,row.listingCount,row.listingsWaiting,row.standardListingsWaiting,
    row.documentPricesSet,row.printLayoutsSet,row.mapPinSet,row.finishedAt,row.blockingReason],
    ['supplier','approved',0,0,0,false,false,true,null,'no_listings']);
  assert.deepEqual(ok(await api('admin','GET',base)).shops,[row]);
  assert.deepEqual(row.pendingStandardListings,[]);
  assert.equal((await api('admin','POST',base+'/supplier/approve',inputFor(row))).body.error,'waiting_shop_not_found');
  const bulk = ok(await api('admin','POST',base+'/approve',{shops:[inputFor(row)]}));
  assert.equal(bulk.results[0].error,'waiting_shop_not_found');
  assert.ok(!(await loadStore(db)).auditLog.some(e => ['approval_case.approve','catalog_item.review'].includes(e.action)));
  await db.query(`UPDATE users SET account_status='removed',account_status_at=now(),
    account_status_by='admin',account_status_reason='Closed account' WHERE id='supplier'`);
  assert.deepEqual(await rows(),[]);
});

test('settings switch visibility requires the selected role and a current Super Admin membership', {skip}, async t => {
  const { db, api } = await setup(t);
  await db.query("INSERT INTO user_role_memberships(user_id,role,created_at) VALUES ('admin','ops_admin',now())");
  const read = async role => ok(await api('admin','GET','/settings',undefined,
    {headers:role ? {'x-gridgo-role':role} : {}})).settings;
  assert.deepEqual((await read('super_admin')).supplierOnboarding,{autoApproveDocuments:false,unverifiedShopsEnabled:false});
  assert.equal(Object.hasOwn(await read('ops_admin'),'supplierOnboarding'),false);
  await db.query("DELETE FROM user_role_memberships WHERE user_id='admin' AND role='super_admin'");
  assert.equal((await db.query("SELECT role FROM users WHERE id='admin'")).rows[0].role,'super_admin');
  assert.equal(Object.hasOwn(await read(),'supplierOnboarding'),false);
});

test('adding an A3 option through the catalogue excludes a signup standard listing from the confirmed approval', {skip}, async t => {
  let editedId, groupId;
  const {db,api} = await setup(t,store => {
    const item = store.catalogItems.find(i => i.supplierId === 'supplier' && i.signupDocumentStandard);
    editedId = item.id;
    groupId = store.catalogOptionGroups.find(g => g.catalogItemId === editedId && g.name === 'Paper size').id;
    const capability = store.supplierServices.find(s => s.id === item.supplierServiceId).documentCapabilities;
    capability.papers.push('a3');
    capability.pricesMinor.a3 = {bw:600,light:800,full:1000};
  });
  const row = async () => ok(await api('admin','GET',base)).shops.find(s => s.shopId === 'supplier');
  const before = await row();
  assert.ok(before.pendingStandardListings.some(i => i.id === editedId));
  const added = await api('supplier','POST','/me/catalog-option-groups/'+groupId+'/options',
    {expectedVersion:1,label:'A3',sortOrder:1,priceModifierMinor:500});
  assert.equal(added.status,201,JSON.stringify(added.body));
  const after = await row();
  assert.deepEqual(after.pendingStandardListings,before.pendingStandardListings.filter(i => i.id !== editedId));
  assert.equal(after.listingsWaiting,4);
  const bulk = ok(await api('admin','POST',base+'/approve',{shops:[
    {...inputFor(after),expectedStandardListings:before.pendingStandardListings},
    {...inputFor(after),expectedStandardListings:after.pendingStandardListings},
  ]})).results;
  assert.deepEqual([bulk[0].status,bulk[0].error],[409,'waiting_shop_stale']);
  assert.deepEqual(bulk[1].approvedListingIds,after.pendingStandardListings.map(i => i.id));
  const revised = (await loadStore(db)).catalogItems.find(i => i.id === editedId);
  assert.equal(revised.signupDocumentStandard,true);
  assert.equal(revised.reviewStatus,'pending');
});

test('completed approved shops retain Express diagnostics alongside unrelated catalogue reviews', {skip}, async t => {
  const {db,api} = await setup(t,store => {
    Object.assign(store.approvalCases.find(c => c.userId === 'supplier'),{status:'approved',decidedAt:AT});
    store.catalogItems.find(i => i.id === 'item_supplier').reviewStatus = 'pending';
    for (const item of store.catalogItems.filter(i => i.supplierId === 'supplier' && i.express)) {
      Object.assign(item,{reviewStatus:'approved',express:false});
    }
  });
  const row = async () => ok(await api('ops','GET',base)).shops.find(s => s.shopId === 'supplier');
  const disabled = await row();
  assert.deepEqual([disabled.listingsWaiting,disabled.documentPricesSet,disabled.printLayoutsSet,disabled.blockingReason],
    [1,true,true,'express_off']);
  await db.query("DELETE FROM supplier_catalog_items WHERE supplier_id='supplier' AND subcategory_code='document_printing'");
  await db.query("UPDATE supplier_catalog_items SET review_status='needs_revision',review_reason='Revise',reviewed_by='admin',reviewed_at=now() WHERE id='item_supplier'");
  const missing = await row();
  assert.deepEqual([missing.listingsNeedingRevision,missing.listingCount,missing.documentPricesSet,missing.printLayoutsSet,missing.blockingReason],
    [1,1,false,false,'no_document_listing']);
});

test('an explicit empty listing selection rejects a stale shop-only approval on both routes', {skip}, async t => {
  const {api,db} = await setup(t,store => {
    for (const i of store.catalogItems.filter(i => i.supplierId === 'supplier')) i.reviewStatus = 'approved';
  });
  const row = ok(await api('ops','GET',base)).shops.find(s => s.shopId === 'supplier');
  assert.deepEqual(row.pendingStandardListings,[]);
  const input = {...inputFor(row),expectedStandardListings:[]};
  const path = base+'/supplier/approve';
  assert.equal(ok(await api('admin','POST',path,input)).outcome,'approved');
  const single = await api('admin','POST',path,input);
  assert.deepEqual([single.status,single.body.error],[409,'waiting_shop_stale']);
  const [bulk] = ok(await api('admin','POST',base+'/approve',{shops:[input]})).results;
  assert.deepEqual([bulk.status,bulk.error],[409,'waiting_shop_stale']);
  assert.equal(ok(await api('admin','POST',path,inputFor(row))).outcome,'already_approved');
  assert.equal((await loadStore(db)).auditLog.filter(e => e.action === 'approval_case.approve').length,1);
});

test('waiting-shop read volume stays flat as unrelated catalogue boards grow', {skip}, async t => {
  const { db } = await setup(t, store => {
    Object.assign(store.approvalCases.find(c => c.userId === 'replacement'),{status:'approved',decidedAt:AT});
    for (const item of store.catalogItems.filter(i => i.supplierId === 'replacement')) item.reviewStatus = 'approved';
    for (const service of store.supplierServices.filter(s => s.supplierId === 'replacement')) service.state = 'live';
  });
  const project = async store => (await routeWaitingShops({req:{method:'GET'},url:new URL(base,'http://localhost'),canRead:true,store})).body.shops;
  async function measure() {
    const trace = instrument(db);
    const start = performance.now();
    const store = await loadHotReadStore(trace.db,'clerk_ops',base);
    const shops = await project(store);
    const elapsed = performance.now()-start;
    assert.deepEqual(shops, await project(await loadStore(db)));
    assert.deepEqual(shops.map(r => r.shopId),['supplier']);
    return {rows:trace.queries.reduce((total,q) => total+q.rows,0),queries:trace.queries.length,elapsed};
  }
  const initial = await measure();
  let previous = 0;
  for (const size of [100,1000]) {
    await db.query(`INSERT INTO supplier_catalog_items(id,supplier_id,supplier_service_id,subcategory_code,name,base_price_minor,sort_order,review_status,created_at,updated_at)
      SELECT 'board_'||n, supplier_id,supplier_service_id,subcategory_code,'Board '||n,base_price_minor,n,'approved',now(),now()
      FROM supplier_catalog_items CROSS JOIN generate_series($1::int,$2::int) n WHERE id='item_replacement'`,[previous+1,size]);
    await db.query(`INSERT INTO supplier_catalog_option_groups(id,catalog_item_id,name,sort_order,created_at,updated_at)
      SELECT 'group_'||n,'board_'||n,'Stock',0,now(),now() FROM generate_series($1::int,$2::int) n`,[previous+1,size]);
    await db.query(`INSERT INTO supplier_catalog_options(id,option_group_id,label,sort_order,created_at,updated_at)
      SELECT 'option_'||n,'group_'||n,'Plain',0,now(),now() FROM generate_series($1::int,$2::int) n`,[previous+1,size]);
    const measured = await measure();
    assert.equal(measured.rows,initial.rows);
    assert.equal(measured.queries,initial.queries);
    t.diagnostic(size+' additional listings with options: '+measured.rows+' SQL rows, '+measured.queries+' queries, '+measured.elapsed.toFixed(1)+' ms');
    previous = size;
  }
});

test('supplier onboarding audit filters actual changes before limiting and retains both booleans', { skip }, async t => {
  const { api } = await setup(t, store => {
    store.auditLog.push({ id:id('aud'), at:AT, actorId:'admin', actorRole:'super_admin', action:'settings.operational_update',
      entityType:'settings', entityId:'operational', reason:'Historical switch', before:{supplierOnboarding:{unverifiedShopsEnabled:true}},
      after:{supplierOnboarding:{unverifiedShopsEnabled:false}} });
  });
  assert.equal((await api('ops','GET',history)).status,403);
  const [legacy] = ok(await api('admin','GET',history)).audit;
  assert.equal(legacy.reason,'Historical switch');
  assert.deepEqual(legacy.before.supplierOnboarding,{unverifiedShopsEnabled:true});
  let {version} = ok(await api('admin','GET','/settings'));
  async function patch(data, reason) {
    ({version} = ok(await api('admin','PATCH','/settings',{expectedVersion:version,reason,...data})));
  }
  for (let i=1;i<=11;i++) await patch({supplierOnboarding:{autoApproveDocuments:i%2===1,unverifiedShopsEnabled:i===11}}, 'Switch '+i);
  await patch({supplierOnboarding:{autoApproveDocuments:true, unverifiedShopsEnabled:true}}, 'No change');
  assert.deepEqual(ok(await api('admin','GET','/settings')).settings.supplierOnboarding,
    {autoApproveDocuments:true,unverifiedShopsEnabled:true});
  for (const actor of ['ops','supplier','client','rider']) {
    assert.equal(Object.hasOwn(ok(await api(actor,'GET','/settings')).settings,'supplierOnboarding'),false,actor);
  }
  await patch({handoverOtpEnabled:true}, 'Other section');
  const [other] = ok(await api('admin','GET','/audit?action=settings.operational_update&limit=1')).audit;
  assert.equal(other.before.handoverOtpEnabled,false);
  assert.equal(other.after.handoverOtpEnabled,true);
  assert.deepEqual(other.after.artworkGuidance.subcategories.document_printing,{minimumDpi:300,acceptsRgb:false});
  const {audit} = ok(await api('admin','GET',history));
  assert.deepEqual(audit.map(e=>e.reason),Array.from({length:10},(_,i)=>'Switch '+(11-i)));
  assert.ok(audit.every(e=>e.actorId==='admin' && e.actorName && e.at));
  assert.deepEqual(audit[0].before.supplierOnboarding,{autoApproveDocuments:false,unverifiedShopsEnabled:false});
  assert.deepEqual(audit[0].after.supplierOnboarding,{autoApproveDocuments:true,unverifiedShopsEnabled:true});
});
