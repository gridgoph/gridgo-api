import {expressCatalogOptions,expressFail} from './express-orders.js';
import {selectedCatalogPrice,publicCatalogItem} from './supplier-catalog.js';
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
export function expressV2Selection(store,item,input,productType,file,at,{unpriced=false,allowPendingOutput=false,allowUnseenStage2Failure=false,previewState=null}={}) {
 const {request,key,analysis,output,ready}=previewState ?? expressPreviewState(store,file,input,productType,{allowPendingOutput,allowUnseenStage2Failure});
 const print=request.express;
 const fallbackColour=productType==='plans'?print.ink:print.colourMode==='all_bw'?'bw':'colour';
 const pages=ready?analysis.pages:null;
 const requiresColour=pages?.some(p=>p.printColour==='colour')??fallbackColour==='colour';
 const colour=productType==='plans'?print.colour:requiresColour?'colour':'bw';
 const choice={...input,productType,printVersion:2,colour};
 // An Add products table needs a box for every tier the prepared pages print in, and no other.
 const table=expressTableListing(store.settings,item)&&productType==='documents';
 const tiers=table&&ready?[...new Set(priceExpressPages(pages,{...print,copies:1},{bw:0,light:0,full:0},print.lightMaxBps).pages.map(p=>p.tier))]:null;
 const standard=expressCatalogOptions(store,item,choice,{unpriced,tiers});
 let prices,rateMinor;
 if(unpriced){
  rateMinor=0;prices={bw:0,light:0,full:0};
 }else if(productType==='plans'){
  rateMinor=expressPricingOf(store.settings,item)?.plans?.[print.planType]?.[print.paper]?.[print.ink];
  if(!Number.isSafeInteger(rateMinor)||rateMinor<=0)expressFail(409,'express_listing_configuration_required');
 }else{
  prices=expressPricingOf(store.settings,item)?.[print.paper];
  // A paper an Add products table leaves empty is not offered; no fallback.
  if(!prices&&expressTableListing(store.settings,item))expressFail(409,'express_listing_configuration_required');
  if(!prices){
   const priceFor=mode=>{
    // Older listings may share tiers as before; an Add products table never lends its rows.
    const candidates=[item,...store.catalogItems.filter(row=>row.id!==item.id&&!expressTableListing(store.settings,row)&&row.supplierId===item.supplierId&&row.supplierServiceId===item.supplierServiceId&&expressFlag(store.settings,row)&&row.subcategoryCode==='document_printing')];
    for(const candidate of candidates)try{
     if(!publicCatalogItem(store,candidate,{at,express:true})||!candidate.printLayouts?.includes(input.layout))continue;
     const options=expressCatalogOptions(store,candidate,{...choice,colour:mode});
     if(options.paperStock!==standard.paperStock)continue;
     return selectedCatalogPrice(store,candidate,options.optionIds).effectiveUnitPriceMinor;
    }catch(error){if(!error.status)throw error;}
    return null;
   };
   const bw=priceFor('bw'),full=priceFor('colour');prices={bw,light:full,full};
  }
  rateMinor=table?standard.rateMinor:prices[colour==='bw'?'bw':'full'];
  if(!Number.isSafeInteger(rateMinor)||rateMinor<=0)expressFail(409,'express_listing_configuration_required');
 }
 let pagePricing=null;
 if(ready&&productType==='documents') {
  if(pages.some(p=>!Number.isSafeInteger(prices[p.printColour==='bw'?'bw':p.strongColourBps<=print.lightMaxBps?'light':'full'])))expressFail(409,'express_listing_configuration_required');
  pagePricing=priceExpressPages(pages,{...print,copies:input.copies},prices,print.lightMaxBps);
  if(pagePricing.pages.some((p,i)=>p.printColour!==pages[i].printColour))expressFail(409,'express_preview_required');
 }
 return {...standard,rateMinor,print:{...print,printVersion:2,colour,analysisKey:key,
  renderStatus:ready?'ready':'fallback',outputFileId:ready?output.fileId:null,
  ...(pagePricing?{pagePricing}:{}),
  ...(ready?{}:{fallback:{reason:analysis.error||'colour_render_failed',colour:fallbackColour,originalFile:true,
   message:analysis.error==='accepted_original_fallback'?'This request keeps the accepted original-file colour mode.':'Print preparation failed. The original file uses one colour mode; review it before sending.'}})}};
}
export function publicExpressPrint(print,role='client') {
 if(!print)return null;
 const result=structuredClone(print);
 if(!['ops_admin','super_admin'].includes(role))delete result.sourceFileId;
 if(role==='client'){
  delete result.rateMinor;
  if(result.pagePricing){delete result.pagePricing.subtotalMinor;for(const page of result.pagePricing.pages)delete page.priceMinor;}
 }
 return result;
}
