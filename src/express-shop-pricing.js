import {expressCatalogOptions,expressFail} from './express-orders.js';
import {approvedCatalogView} from './catalog-review-state.js';
import {publicCatalogItem,selectedCatalogPrice} from './supplier-catalog.js';
import {expressFlag,expressPricingOf,expressTableListing} from './add-products-express.js';
import {priceExpressPages,resolveExpressPrintRequest,validateExpressPageSelection} from './express-print.js';

// Internal capability: JSON requests cannot force a successful preparation to fall back.
export const EXPRESS_ACCEPTED_ORIGINAL = Symbol('expressAcceptedOriginal');
export const isExpressPrintV2=input=>input.printVersion===2||input.colourMode!=null||input.orientation!=null||input.planType!=null||input.colour==null;
export function expressPreviewState(store,file,input,productType,{allowPendingOutput=false,allowUnseenStage2Failure=false}={}) {
 if(input[EXPRESS_ACCEPTED_ORIGINAL]===true) {
  const {request,key}=resolveExpressPrintRequest(store.settings,file,{...input,previewKey:undefined},productType);
  validateExpressPageSelection(file,request.express);
  return {request,key,analysis:{status:'failed',error:'accepted_original_fallback'},output:null,ready:false};
 }
 const {request,key}=resolveExpressPrintRequest(store.settings,file,input,productType);
 validateExpressPageSelection(file,request.express);
 const analysis=file.colourAnalyses?.find(row=>row.key===key) || (file.colourAnalyses?.length>=32?{status:'failed',error:'colour_analysis_limit'}:null);
 if(!analysis||analysis.status==='pending')expressFail(409,'express_preview_pending');
 if(!allowPendingOutput&&!allowUnseenStage2Failure&&analysis.status==='failed'&&analysis.stage2FailureUnseen) {
  expressFail(409,'express_preview_required','Print preparation changed. Refresh the preview and review the fallback before sending.');
 }
 const output=store.files.find(f=>f.fileId===analysis.outputFileId&&(f.state==='ready'||allowPendingOutput&&f.state==='pending_upload')&&!f.deleteRequestedAt&&!f.deletedAt);
 const ready=analysis.status==='ready'&&output?.expressRendering?.key===key;
 if(analysis.status==='ready'&&!ready)expressFail(409,'express_preview_required');
 return {request,key,analysis,output,ready};
}
export function expressV2Selection(store,item,input,productType,file,at,{unpriced=false,allowPendingOutput=false,allowUnseenStage2Failure=false,previewState=null,paperPreview=false,marketLookup=false}={}) {
 const {request,key,analysis,output,ready}=previewState ?? expressPreviewState(store,file,input,productType,{allowPendingOutput,allowUnseenStage2Failure});
 const print=request.express;
 const fallbackColour=productType==='plans'?print.ink:print.colourMode==='all_bw'?'bw':'colour';
 const pages=ready?analysis.pages:null;
 const requiresColour=pages?.some(p=>p.printColour==='colour')??fallbackColour==='colour';
 const colour=productType==='plans'?print.colour:requiresColour?'colour':'bw';
 const choice={...input,productType,printVersion:2,colour};
 // Only the trial broadens applied-tier pricing to sparse legacy matrices.
 const table=productType==='documents'&&expressTableListing(store.settings,item);
 const matrix=expressPricingOf(store.settings,item);
 let tiers=null;
 if(productType==='documents' && (paperPreview || (table&&ready))) {
  tiers=ready
   ? [...new Set(priceExpressPages(pages,{...print,copies:1},{bw:0,light:0,full:0},print.lightMaxBps).pages.map(p=>p.tier))]
   : [colour==='bw'?'bw':'full'];
 }
 const standard=expressCatalogOptions(store,item,choice,{unpriced,tiers,marketLookup,ownPrice:paperPreview&&productType==='documents'});
 let prices,rateMinor;
 if(unpriced){
  rateMinor=0;prices={bw:0,light:0,full:0};
 }else if(productType==='plans'){
  rateMinor=matrix?.plans?.[print.planType]?.[print.paper]?.[print.ink];
  if(!Number.isSafeInteger(rateMinor)||rateMinor<=0)expressFail(409,'express_listing_configuration_required');
 }else{
  prices=matrix?.[print.paper];
  rateMinor=standard.rateMinor;
  if(!prices){
   if(expressTableListing(store.settings,item))expressFail(409,'express_listing_configuration_required');
   if(paperPreview) {
    prices={bw:rateMinor,light:rateMinor,full:rateMinor};
    if(colour==='colour'&&tiers.includes('bw'))prices.bw=legacyBwRate(store,item,choice,standard.paperStock,at,marketLookup);
   } else {
    const rate=mode=>legacyOptionRate(store,item,{...choice,colour:mode},standard.paperStock,at,false);
    const full=rate('colour');
    prices={bw:rate('bw'),light:full,full};
   }
  }
  if(!paperPreview&&!table)rateMinor=prices[colour==='bw'?'bw':'full'];
  if(!Number.isSafeInteger(rateMinor)||rateMinor<=0)expressFail(409,'express_listing_configuration_required');
 }
 let pagePricing=null;
 if(ready&&productType==='documents') {
  const missing=paperPreview
   ? tiers.some(tier=>!Number.isSafeInteger(prices[tier])||(!unpriced&&prices[tier]<=0))
   : pages.some(p=>!Number.isSafeInteger(prices[p.printColour==='bw'?'bw':p.strongColourBps<=print.lightMaxBps?'light':'full']));
  if(missing)expressFail(409,'express_listing_configuration_required');
  pagePricing=priceExpressPages(pages,{...print,copies:input.copies},prices,print.lightMaxBps);
  if(pagePricing.pages.some((p,i)=>p.printColour!==pages[i].printColour))expressFail(409,'express_preview_required');
 }
 return {...standard,rateMinor,print:{...print,printVersion:2,colour,analysisKey:key,
  renderStatus:ready?'ready':'fallback',outputFileId:ready?output.fileId:null,
  ...(pagePricing?{pagePricing}:{}),
  ...(ready?{}:{fallback:{reason:analysis.error||'colour_render_failed',colour:fallbackColour,originalFile:true,
   message:analysis.error==='accepted_original_fallback'?'This request keeps the accepted original-file colour mode.':'Print preparation failed. The original file uses one colour mode; review it before sending.'}})}};
}

export function legacyBwRate(store,item,choice,paperStock,at,marketLookup=false) {
 return legacyOptionRate(store,item,{...choice,paperStock,colour:'bw'},paperStock,at,true,marketLookup);
}

function legacyOptionRate(store,item,choice,paperStock,at,previewBw,marketLookup=false) {
 const view=previewBw?approvedCatalogView(store):store;
 const siblings=view.catalogItems.filter(row=>row.id!==item.id&&row.supplierId===item.supplierId&&
  row.supplierServiceId===item.supplierServiceId&&row.subcategoryCode==='document_printing'&&
  expressFlag(view.settings,row)&&!expressTableListing(view.settings,row));
 for(const candidate of [item,...siblings]) {
  if(!candidate.printLayouts?.includes(choice.layout))continue;
  try{
   if(previewBw&&candidate.id!==item.id&&candidate.expressPricing&&!candidate.expressPricing[choice.paper]?.bw)continue;
   if(!publicCatalogItem(view,candidate,{at,express:true}))continue;
   const options=expressCatalogOptions(view,candidate,choice,previewBw?{ownPrice:true,tiers:['bw'],marketLookup}:{});
   if(options.paperStock!==paperStock)continue;
   // Released orders borrow the catalogue option, even on a sibling with a matrix.
   return previewBw?options.rateMinor:selectedCatalogPrice(view,candidate,options.optionIds).effectiveUnitPriceMinor;
  }catch(error){if(!error.status)throw error;}
 }
 return null;
}
export function publicExpressPrint(print,role='client') {
 if(!print)return null;
 const result=structuredClone(print);
 delete result.marketResolved;
 if(!['ops_admin','super_admin'].includes(role))delete result.sourceFileId;
 if(role==='client'){
  delete result.rateMinor;
  if(result.pagePricing){delete result.pagePricing.subtotalMinor;for(const page of result.pagePricing.pages)delete page.priceMinor;}
 }
 return result;
}
