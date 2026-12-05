import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { startListingReview } from '../src/catalog-review-state.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { createSignupDocuments } from '../src/document-capabilities.js';
import { fixture, AT, id } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';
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
  assert.deepEqual({ ...row, reviewVersion: undefined }, { shopId: 'supplier', shopName: 'Fixture shop', signupAt: AT, finishedAt: finish.signup.steps.finish.at,
    area: 'Pickup', approvalStatus: 'pending', listingsWaiting: 4, standardListingsWaiting: 4, listingsNeedingRevision: 0,
    documentPricesSet: true, printLayoutsSet: true, mapPinSet: true, blockingReason: null, reviewVersion: undefined });
  const input = inputFor(row);
  assert.equal((await api('ops','POST',path,input)).status,403);
  assert.equal((await api('ops','POST',base+'/approve',{shops:[input]})).status,403);
  assert.equal((await api('admin','POST',path,{ ...input, photosUnbranded: false })).body.error, 'photo_review_required');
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
  const { api } = await setup(t, store => {
    completeLegacySignup(store);
    for (const item of store.catalogItems.filter(i => i.supplierId === 'supplier' && i.express)) item.reviewStatus = 'approved';
  }, 'supplier');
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
  await patch({riderOfferTimeoutSeconds:60}, 'Other section');
  const {audit} = ok(await api('admin','GET',history));
  assert.deepEqual(audit.map(e=>e.reason),Array.from({length:10},(_,i)=>'Switch '+(11-i)));
  assert.ok(audit.every(e=>e.actorId==='admin' && e.actorName && e.at));
  assert.deepEqual(audit[0].before.supplierOnboarding,{autoApproveDocuments:false,unverifiedShopsEnabled:false});
  assert.deepEqual(audit[0].after.supplierOnboarding,{autoApproveDocuments:true,unverifiedShopsEnabled:true});
});
