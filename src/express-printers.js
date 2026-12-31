import { nearestTopShopOrder } from './shop-leaderboard-months.js';
import { homeDistance } from './home-printers.js';
import { expressFail, expressShopList } from './express-orders.js';
import { expressFilterData } from './express-shop-facts.js';
import { expressPriceSettings } from './express.js';
import { expressDeliveryMinimumMinor } from './express-display-settings.js';

export const EXPRESS_PRINTER_SORTS=['nearby','nearest','all_davao','fastest','ready_soonest','top_rated','lowest_price','cheapest','fewest_jobs'];

/**
 * One printer order for the list and, later, for the next shop after a
 * decline: selectable first, then the client's sort, then nearest.
 */
export function expressPrinterOrder(store,location,sort) {
 const profilesById=new Map((store.supplierProfiles||[]).map(p=>[p.userId,p]));
 const distance=row=>homeDistance(location,profilesById.get(row.supplierId)?.shop);
 return (a,b)=>Number(b.selectable)-Number(a.selectable)
  ||(['cheapest','lowest_price'].includes(sort) ? Number(a.cheapestEligible===false)-Number(b.cheapestEligible===false) : 0)
  ||(sort==='nearby'?nearestTopShopOrder(sort,a,b):0)
  ||(sort==='fastest'||sort==='ready_soonest'?Date.parse(a.readyAt||'9999-01-01')-Date.parse(b.readyAt||'9999-01-01')
   :sort==='top_rated'?(b.rating?.average||0)-(a.rating?.average||0)
   :sort==='lowest_price'?(a.quote?.clientItemSubtotalMinor??Infinity)-(b.quote?.clientItemSubtotalMinor??Infinity)
   :sort==='cheapest'?(a.price?.totalMinor??Infinity)-(b.price?.totalMinor??Infinity)
   :sort==='fewest_jobs'?a.jobsAhead-b.jobsAhead:0)
  ||distance(a)-distance(b)||a.supplierId.localeCompare(b.supplierId);
}

/** Filter/expand after capability and exact-file quotes, so closed or incapable
 * printers never satisfy the minimum three open choices. */
export function expressPrinterChoices(store,user,options,at,quotedRows=null) {
 const {location,fulfillmentMode='pickup',sort='nearest',shopsOnly=false,verifiedOnly=false}=options;
 if(!EXPRESS_PRINTER_SORTS.includes(sort))expressFail(400,'invalid_express_sort');
 for(const value of [shopsOnly,verifiedOnly])if(typeof value!=='boolean')expressFail(400,'invalid_express_filter');
 if(!expressPriceSettings(options.productType||undefined))expressFail(400,'invalid_express_product_type');
 if(sort==='cheapest'&&!quotedRows)expressFail(400,'express_shop_pricing_required');
 const all=quotedRows||expressShopList(store,user,{location,fulfillmentMode,includeClosed:true,productType:options.productType,forMap:true,acceptFirst:options.acceptFirst===true},at);
 let rows=all.filter(row=>(!shopsOnly||row.printerType==='shop')&&(!verifiedOnly||row.verified));
 const expandedZones=[];let zones=null;
 if(sort==='nearby') {
  zones=['A'];
  for(const code of ['B','C']) {
   if(rows.filter(row=>row.selectable&&zones.includes(row.zone.code)).length>=3)break;
   zones.push(code);expandedZones.push(code);
  }
  rows=rows.filter(row=>zones.includes(row.zone.code));
 }
 if(sort==='lowest_price'&&!options.files?.some(file=>file.paper==='a3'||file.productType==='plans')&&options.productType!=='plans')expressFail(400,'express_shop_pricing_required');
 rows.sort(expressPrinterOrder(store,location,sort));
 return {shops:rows,sort,expandedZones,expanded:expandedZones.length>0,
  expressDeliveryMinimumMinor:expressDeliveryMinimumMinor(store.settings),
  awayShopCount:all.filter(row=>row.selectable&&['B','C'].includes(row.zone?.code)&&(!shopsOnly||row.printerType==='shop')&&(!verifiedOnly||row.verified)).length,
  expansionReason:expandedZones.length?'fewer_than_three_open_printers':null,
  // Same zones as the list, before the type/verified filters, so the Filters panel can count every choice.
  filterData:expressFilterData(zones?all.filter(row=>zones.includes(row.zone.code)):all),
  fareBands:structuredClone(store.settings.deliveryFeeBands),walkingEstimateSource:'straight_line_80m_per_minute'};
}

export function fastestPermittedPrinter(choices,fareLimit) {
 if(!['nearby','up_to_149','any'].includes(fareLimit))expressFail(400,'invalid_express_fare_limit');
 const rows=choices.shops.filter(shop=>shop.selectable
  &&(fareLimit==='any'||fareLimit==='nearby'&&shop.zone.code==='A'
   ||fareLimit==='up_to_149'&&shop.deliveryFareMinor<=14900));
 rows.sort((a,b)=>Date.parse(a.readyAt)-Date.parse(b.readyAt)||a.distanceMeters-b.distanceMeters||a.supplierId.localeCompare(b.supplierId));
 if(!rows.length)expressFail(409,choices.shops.some(shop=>shop.unavailabilityReason==='express_delivery_minimum_not_met')?'express_delivery_minimum_not_met':'express_shop_unavailable');
 return rows[0];
}
