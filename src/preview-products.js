import { isDeepStrictEqual } from 'node:util';
import { bigOrderPreview } from './big-order-preview.js';
import { productDecision } from './big-orders.js';
import { designPreview, previewShopEligible, previewShopSql } from './design-preview.js';
import { identityHasMembership } from './authorization-context.js';
import { productForm, productError, label, object, configuredProduct, displayProduct, priceStep, priceSummary } from './preview-product-pricing.js';
import { editorOptions, editorServices, paperDestination } from './preview-product-options.js';
import { isUploadableFileCode } from './file-formats.js';
import { shopProductionDayMinutes } from './production-days.js';
import { productionTimeFields } from './production-time.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { productAskSubmission, productRequest } from './quote-requests.js';
import { feeSchedule, serviceFeeMoney } from './service-fee.js';

const pathPattern = /^\/(me\/preview-products|ops\/preview-products|preview\/products)(?:\/([^/]+)(?:\/([^/]+))?)?$/;
const missing = () => productError('id', 'not_found', 404);
const conflict = () => productError('expectedVersion', 'product_stale', 409);
const columns = `id, supplier_id AS "supplierId", version, status, reason, paused,
  draft, approved, approved_version AS "approvedVersion"`;

function photos(store, supplierId, form) {
  return form.photoFileIds.map(fileId => {
    const file = store.files.find(f => f.fileId === fileId);
    if (!file || file.ownerId !== supplierId || file.purpose !== 'catalog_item_photo' || file.state !== 'ready'
        || !file.objectKey || file.deleteRequestedAt || file.deletedAt) productError('photoFileIds', 'file_not_ready', 409);
    return {fileId};
  });
}

function retainPhotos(store, row, remove) {
  const ids = new Set(remove ? [] : [...row.draft.photoFileIds, ...(row.approved?.photoFileIds ?? [])]);
  for (const file of store.files) {
    const index = file.references?.findIndex(ref => ref.type === 'preview_product' && ref.id === row.id) ?? -1;
    if (ids.has(file.fileId)) {
      if (index < 0) (file.references ||= []).push({type: 'preview_product', id: row.id, field: 'photos'});
    } else if (index >= 0) file.references.splice(index, 1);
  }
}

// The same line and category are rechecked on submit, approval and client use.
// A custom name never seeds a taxonomy entry or brings a service online.
function publishable(store, supplierId, draft, approving) {
  const d = productForm(draft, true);
  const taxonomy = store.taxonomy;
  const sub = taxonomy.subcategories.find(s => s.code === d.subcategoryCode && s.active !== false);
  if (!sub && (d.subcategoryCode || !d.custom || approving)) productError('subcategoryCode');
  if (sub && d.categoryCode && sub.categoryCode !== d.categoryCode) productError('categoryCode');
  d.categoryCode ??= sub?.categoryCode;
  if (!taxonomy.categories.some(c => c.code === d.categoryCode && c.active !== false)) productError('categoryCode');
  const services = editorServices(store, supplierId).filter(s => s.usable && s.categoryCode === d.categoryCode
    && (!d.supplierServiceId || s.id === d.supplierServiceId));
  if (services.length !== 1) productError('supplierServiceId');
  d.supplierServiceId = services[0].id;
  if (approving && services[0].state !== 'live') productError('supplierServiceId', 'service_not_live', 409);
  if (sub?.code === 'tarpaulins_outdoor_banners' && !d.pricing.printerMaxWidthFeet) productError('printerMaxWidthFeet');
  const formats = d.formatCodes.map(code => store.acceptedFileFormats.find(f => f.code === code && f.active !== false));
  if (formats.some(f => !f)) productError('formatCodes');
  if (!formats.some(f => f.inputKind === 'url') && formats.some(f => !isUploadableFileCode(f.code))) {
    productError('formatCodes');
  }
  photos(store, supplierId, d);
  const day = shopProductionDayMinutes(store, supplierId);
  const standard = productionTimeFields(d.productionTime, day);
  if (d.rush && productionTimeFields(d.rush.productionTime, day).turnaroundMinutes >= standard.minimumTurnaroundMinutes) productError('rush');
  return d;
}

function reviewedFields({name, prep, productionTime, rush, ...review}) {
  return {...review, feeMinor: rush?.feeMinor};
}

function submission(store, row) {
  const draft = publishable(store, row.supplierId, row.draft, false);
  const immediate = row.approved && isDeepStrictEqual(reviewedFields(row.approved), reviewedFields(draft));
  return {draft, action: immediate ? 'immediate' : 'review'};
}

function approve(store, row) {
  // Automatic and staff approvals require the same live service. Private
  // edits advance version even when the published selection stays valid.
  row.draft = publishable(store, row.supplierId, row.draft, true);
  row.status = 'approved';
  if (!isDeepStrictEqual(row.approved, row.draft)) {
    row.approved = structuredClone(row.draft);
    row.approvedVersion = row.version;
  }
}

async function writeProduct(ctx, row, action, body) {
  const {store, user, database, at, audit, id} = ctx;
  const create = action === 'create' || action === 'copy';
  if (row && row.version !== body.expectedVersion) conflict();
  if (create) {
    const draft = productForm(action === 'copy' ? {...row.draft, name: label(body.name, 'name')} : body.draft);
    if (action === 'copy') {
      const taken = await database.query(`SELECT 1 FROM preview_products WHERE supplier_id=$1
        AND (lower(draft->>'name')=lower($2) OR lower(approved->>'name')=lower($2)) LIMIT 1`, [user.id, draft.name]);
      if (taken.rowCount) productError('name', 'product_name_taken', 409);
    }
    row = {id: id('prod'), supplierId: user.id, draft, status: 'draft', reason: null,
      approved: null, approvedVersion: null, paused: false, version: 1};
  } else {
    row.version++;
    if (action === 'save') {
      row.draft = productForm(body.draft);
      if (row.status !== 'needs_revision') {
        row.status = 'draft';
        row.reason = null;
      }
    } else if (action === 'submit') {
      if (!['draft','needs_revision'].includes(row.status)) conflict();
      const next = submission(store, row);
      row.draft = next.draft;
      row.status = 'pending';
      row.reason = null;
      if (next.action === 'immediate') approve(store, row);
    } else if (action === 'visibility') {
      if (!row.approved || typeof body.paused !== 'boolean') productError('paused');
      if (!body.paused && paperDestination(row.approved.subcategoryCode)) productError('subcategoryCode', 'paper_prices_required', 409);
      row.paused = body.paused;
    } else if (action === 'decision') {
      if (row.status !== 'pending') conflict();
      if (body.status === 'needs_revision') {
        row.reason = label(body.reason, 'reason', 2000);
        row.status = body.status;
      } else if (body.status === 'approved') {
        if (body.photosUnbranded !== true) productError('photosUnbranded');
        if (body.subcategoryCode && row.draft.custom && !row.draft.subcategoryCode) row.draft.subcategoryCode = body.subcategoryCode;
        approve(store, row);
      } else productError('status');
    }
  }
  const remove = action === 'delete';
  if (!remove && ['create','copy','save'].includes(action)) photos(store, row.supplierId, row.draft);
  retainPhotos(store, row, remove);
  if (remove) {
    await database.query('DELETE FROM preview_products WHERE id=$1', [row.id]);
  } else {
    await database.query(`INSERT INTO preview_products
      (id,supplier_id,version,status,reason,paused,draft,approved,approved_version,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (id) DO UPDATE SET version=$3,status=$4,reason=$5,paused=$6,draft=$7,approved=$8,approved_version=$9,updated_at=$10`,
    [row.id,row.supplierId,row.version,row.status,row.reason,row.paused,row.draft,row.approved,row.approvedVersion,at]);
  }
  audit(store, {actor: user, action: 'preview_product.' + action, entityType: 'preview_product', entityId: row.id,
    detail: {version: row.version, status: row.status, paused: row.paused, approvedVersion: row.approvedVersion}});
  return {status: create ? 201 : 200, body: remove ? {ok: true} : {item: privateItem(store, row)}, mutated: true};
}

function privateItem(store, row) {
  let submitAction = null;
  if (['draft','needs_revision'].includes(row.status)) {
    try {
      const next = submission(store, row);
      if (next.action === 'immediate') publishable(store, row.supplierId, next.draft, true);
      submitAction = next.action;
    } catch (error) {
      if (error.status !== 400 && error.status !== 409) throw error;
      submitAction = error.status === 400 ? 'incomplete' : 'unavailable';
    }
  }
  return {...row, submitAction, paperDestination: paperDestination(row.draft.subcategoryCode),
    priceComparison: {approved: priceSummary(row.approved), draft: priceSummary(row.draft)},
    photos: row.draft.photoFileIds.map(fileId => ({fileId}))};
}

// The cart reports the gross printing amount and applies any account,
// voucher and membership discounts separately on the complete delivery.
function clientAmounts(store, at) {
  const schedule = feeSchedule(store.settings, at);
  return amount => {
    const total = amount + serviceFeeMoney(amount, schedule).grossServiceFeeMinor;
    if (!Number.isSafeInteger(total)) productError('priceMinor');
    return total;
  };
}

function clientQuote(configured, money) {
  const ask = configured.priceMinor == null;
  return {status: ask ? 'ask' : 'priced', productionTime: configured.productionTime,
    clientItemSubtotalMinor: ask ? null : money(configured.priceMinor),
    ...(ask ? {clientExtrasMinor: money(configured.extrasMinor)} : {})};
}

// Every approved product this client can order now, by product or by shop.
async function orderable({database, store, at}, user, {productId = null, supplierId = null}) {
  const {rows} = await database.query(`SELECT id, supplier_id AS "supplierId", approved, approved_version AS version
    FROM preview_products WHERE approved IS NOT NULL AND NOT paused
    AND ${previewShopSql('preview_products.supplier_id', '$2')}
    AND ${productId ? 'id' : 'supplier_id'}=$1 ORDER BY updated_at DESC, id`, [productId ?? supplierId, user.reviewData === true]);
  const blockers = supplierMatchBlockersFor(store, at);
  return rows.filter(row => {
    const profile = store.supplierProfiles.find(p => p.userId === row.supplierId);
    if (!profile || profile.homePrinter
        || !shopVisibleTo(profile, user) || blockers(row.supplierId, profile).length) return false;
    try { publishable(store, row.supplierId, row.approved, true); return true; }
    catch (error) { if (error.status === 400 || error.status === 409) return false; throw error; }
  });
}

/** One approved product as this client sees it on the board, or null. */
export async function orderableProduct(ctx, user, productId) {
  return (await orderable(ctx, user, {productId}))[0] ?? null;
}

async function clientProducts(ctx, productId, action) {
  const {store, user, url, req, readBody, at} = ctx;
  const supplierId = productId ? null : label(url.searchParams.get('supplierId'), 'supplierId', 120);
  const visible = await orderable(ctx, user, {productId, supplierId});
  if (productId && !visible.length) missing();
  const money = clientAmounts(store, at);
  if (req.method === 'GET' && !action) {
    const items = visible.map(row => ({id: row.id, supplierId: row.supplierId, version: row.version,
      ...displayProduct(row.approved, money), photos: photos(store, row.supplierId, row.approved)}));
    return {status: 200, body: productId ? {item: items[0]} : {items}};
  }
  if (req.method !== 'POST' || !['quote','request','cart'].includes(action)) missing();
  const row = visible[0];
  const body = object(await readBody(req));
  const {askIntent, replay} = action === 'request' ? await productAskSubmission(ctx, row, body) : {};
  if (replay) return replay;
  if (body.expectedVersion !== row.version) conflict();
  const configured = configuredProduct(row.approved, body);
  const ask = configured.priceMinor == null;
  const quote = clientQuote(configured, money);
  if (action === 'quote') return {status: 200, body: {quote}};
  const {clientItemSubtotalMinor} = quote;
  if (ask !== (action === 'request')) productError('mode');
  if (!ask && body.expectedClientItemSubtotalMinor !== clientItemSubtotalMinor) productError('expectedClientItemSubtotalMinor','checkout_total_changed',409);
  // The limit that counts for an Ask job is the one on the day it was sent.
  const policy = ask ? await bigOrderPreview(ctx.database, user) : null;
  const bigOrderDecision = policy ? productDecision(policy, row.approved.subcategoryCode, configured.selection, at) : null;
  return productRequest(ctx, row, configured, body, clientItemSubtotalMinor, {askIntent, bigOrderDecision});
}

export async function routePreviewProducts(ctx) {
  const {req, url, user, database, readBody} = ctx;
  const match = pathPattern.exec(url.pathname);
  if (!match) return null;
  if (!user) productError('user','unauthorized',401);
  if (!await designPreview(database, {id: user.actorUserId ?? user.id, actorPinStaffId: user.actorPinStaffId}, user.role)) missing();
  const [,scope,productId,action] = match;
  const ops = scope === 'ops/preview-products';
  const role = ops ? ['ops_admin','super_admin'] : [scope === 'me/preview-products' ? 'supplier' : 'client'];
  if (!role.includes(user.role) || !identityHasMembership(user, user.role)) productError('role','forbidden',403);
  ctx.at = ctx.now();
  if (user.role === 'client') return clientProducts(ctx, productId, action);
  if (!ops && !await previewShopEligible(database, user.id, user)) missing();
  const method = req.method;
  if (!ops && !action && productId === 'options' && method === 'GET') {
    return {status: 200, body: editorOptions(ctx.store, user.id)};
  }
  if (!ops && !action && ['preview','price-preview'].includes(productId) && method === 'POST') {
    const body = object(await readBody(req));
    const pricingOnly = productId === 'price-preview';
    const form = pricingOnly ? priceStep(body.draft, body.selection != null) : publishable(ctx.store, user.id, body.draft, false);
    const money = clientAmounts(ctx.store, ctx.at);
    const item = displayProduct(form, money, {editor: true});
    if (!pricingOnly) item.photos = photos(ctx.store, user.id, form);
    const sample = body.selection == null ? undefined : configuredProduct(form, object(body.selection));
    const quote = sample && {...clientQuote(sample, money), priceMinor: sample.priceMinor};
    if (quote?.status === 'priced') quote.serviceFeeMinor = quote.clientItemSubtotalMinor - quote.priceMinor;
    if (quote?.status === 'ask') quote.extrasMinor = sample.extrasMinor;
    return {status: 200, body: {item, quote}};
  }
  if (!productId && method === 'POST' && !ops) return writeProduct(ctx, null, 'create', object(await readBody(req)));
  const status = url.searchParams.get('status') ?? 'pending';
  if (ops && !['pending','needs_revision','approved'].includes(status)) productError('status');
  // Scope both the queue and decisions before checking versions or signing photos.
  const where = ops ? `${productId ? 'id' : 'status'}=$1 AND ${previewShopSql('preview_products.supplier_id', '$2')}`
    : 'supplier_id=$1' + (productId ? ' AND id=$2' : '');
  const params = ops ? [productId ?? status, user.reviewData === true] : productId ? [user.id,productId] : [user.id];
  const {rows} = await database.query(`SELECT ${columns} FROM preview_products WHERE ${where} ORDER BY updated_at DESC,id`, params);
  if (productId && !rows.length) missing();
  if (method === 'GET' && !action && (!ops || !productId)) {
    return {status: 200, body: productId ? {item: privateItem(ctx.store, rows[0])} : {items: rows.map(row => privateItem(ctx.store, row))}};
  }
  if (!productId) missing();
  let operation;
  if (method === 'POST' && (ops ? action === 'decision' : ['copy','submit','visibility'].includes(action))) operation = action;
  if (!ops && !action && method === 'PUT') operation = 'save';
  if (!ops && !action && method === 'DELETE') operation = 'delete';
  if (!operation) missing();
  return writeProduct(ctx, rows[0], operation, object(await readBody(req)));
}
