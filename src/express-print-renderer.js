import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {deflateSync} from 'node:zlib';
import {runColourCommand as run,readPpm,COLOUR_MAX_SOURCE,COLOUR_MAX_PAGES} from './colour-renderer.js';
import {measurePrintedColour,printedPlacement} from './colour-pricing.js';
import {selectedPageNumbers,expressDocumentTier,EXPRESS_PLAN_SIZES} from './express-print.js';
import {parsePaperSize} from './print-layout.js';

const MAX_RASTER=100*1024*1024,MAX_PDF=64*1024*1024;
const PRINT_DPI=300, MAX_RASTER_SIDE=10000, PLAN_STRIP_BYTES=48*1024*1024;
const PLAN_STRIP_LOSSLESS_BYTES=6*1024*1024;
const fail=code=>{throw Object.assign(new Error(code),{code,status:422});};
const pt=milli=>Number((milli*72/25400).toFixed(5));
const pixelsAtDpi=(milli,dpi)=>Math.ceil(milli*dpi/25400);
// The largest Express plan sheet on each side: A0's long side, 36x42's short side.
const planSheets=EXPRESS_PLAN_SIZES.map(size=>parsePaperSize(size));
const MAX_PLAN_SHORT_SIDE=pixelsAtDpi(Math.max(...planSheets.map(s=>Math.min(s.widthMilli,s.heightMilli))),PRINT_DPI);
const MAX_PLAN_LONG_SIDE=pixelsAtDpi(Math.max(...planSheets.map(s=>Math.max(s.widthMilli,s.heightMilli))),PRINT_DPI);

/** Fixed PDF objects only: uploaded bytes are decoded to RGB, never copied as PDF code.
 * PDF rasterization preserves 300 dpi at final placement. Large plans use bounded strips. */
export async function renderExpressPrint(source,file,request) {
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'gridgo-express-print-')),started=Date.now();
 try {
  const stat=await fs.stat(source);if(!stat.size||stat.size>COLOUR_MAX_SOURCE)fail('colour_source_too_large');
  const input=path.join(directory,'input');await fs.copyFile(source,input);
  await fs.writeFile(path.join(directory,'policy.xml'),'<policymap><policy domain="delegate" rights="none" pattern="*"/><policy domain="path" rights="none" pattern="@*"/><policy domain="coder" rights="none" pattern="*"/><policy domain="coder" rights="read" pattern="{PNG,WEBP}"/><policy domain="coder" rights="read|write" pattern="{PPM,JPEG}"/></policymap>',{mode:0o600});
  const pdf=file.detectedContentType==='application/pdf';let total=1,info='';
  if(pdf){const summary=await run('pdfinfo',[input],directory,{capture:true});total=Number(/^Pages:\s+(\d+)/m.exec(summary)?.[1]);
   if(!Number.isSafeInteger(total)||total<1||total>COLOUR_MAX_PAGES)fail('colour_page_limit');
   if(/^Encrypted:\s+yes/m.test(summary))fail('colour_protected_document');
   info=await run('pdfinfo',['-f','1','-l',String(total),'-box',input],directory,{capture:true});}
  const numbers=selectedPageNumbers(total,request.express.pageRange),colourPages=new Set(request.express.colourMode==='choose'&&request.express.colourPages?selectedPageNumbers(total,request.express.colourPages):[]);
  if([...colourPages].some(page=>!numbers.includes(page)))fail('colour_page_selection_invalid');
  const objects=[null,null],pageIds=[],pages=[];let outputBytes=0;
  const add=value=>{const bytes=Buffer.isBuffer(value)?value:Buffer.from(value);outputBytes+=bytes.length;if(outputBytes>MAX_PDF)fail('colour_output_too_large');objects.push(bytes);return objects.length;};
  const checkTime=()=>{if(Date.now()-started>90000)fail('colour_render_timeout');};
  const output=path.join(directory,'page.ppm');
  let stripBuffer;
  const readRaster=async (maxBytes,buffer)=>{
   const handle=await fs.open(output,'r');
   try {
    const {size}=await handle.stat();
    if(size>maxBytes)fail('colour_raster_invalid');
    if(!buffer)return readPpm(await handle.readFile(),MAX_RASTER_SIDE);
    // Reuse the decoded-strip allocation for the next strip and page.
    let offset=0;
    while(offset<size) {
     const {bytesRead}=await handle.read(buffer,offset,size-offset,offset);
     if(bytesRead===0)fail('colour_raster_invalid');
     offset+=bytesRead;
    }
    // A plan strip spans the sheet's short side, up to 36x42's at 300 dpi.
    return readPpm(buffer.subarray(0,size),Math.max(MAX_RASTER_SIDE,MAX_PLAN_SHORT_SIDE));
   }finally{await handle.close();}
  };
  const isPlan=request.express.productType==='plans';
  for(const page of numbers) {
   checkTime();
   let widthMilli,heightMilli,planCanvas;
   const renderPdf=async (options,buffer)=>{
    checkTime();
    const maxOutput=buffer?.length??MAX_RASTER;
    await run('pdftoppm',['-f',String(page),'-l',String(page),'-singlefile','-cropbox',...options,input,path.join(directory,'page')],directory,{maxOutput});
    return readRaster(maxOutput,buffer);
   };
   let raster;
   if(pdf){const box=new RegExp(`^Page\\s+${page}\\s+CropBox:\\s+([-\\d.]+)\\s+([-\\d.]+)\\s+([-\\d.]+)\\s+([-\\d.]+)`,'m').exec(info);if(!box)fail('colour_page_size_unknown');
    widthMilli=Math.round((Number(box[3])-Number(box[1]))*25400/72);heightMilli=Math.round((Number(box[4])-Number(box[2]))*25400/72);
    if(Math.abs(Number(new RegExp(`^Page\\s+${page}\\s+rot:\\s+(-?\\d+)`,'m').exec(info)?.[1]||0))%180===90)[widthMilli,heightMilli]=[heightMilli,widthMilli];
    if(!(widthMilli>0&&heightMilli>0))fail('colour_page_size_unknown');
    const placement=printedPlacement({widthMilli,heightMilli},request.paper,request.layout,request.orientation);
    const dpi=PRINT_DPI*(isPlan?placement.scale:Math.max(1,placement.scale));
    const width=pixelsAtDpi(widthMilli,dpi),height=pixelsAtDpi(heightMilli,dpi);
    if(Math.max(width,height)>MAX_RASTER_SIDE||width*height*3+64>MAX_RASTER) {
     if(!isPlan)fail('colour_print_resolution_limit');
     if(Math.max(width,height)>MAX_PLAN_LONG_SIDE||Math.min(width,height)>MAX_PLAN_SHORT_SIDE)fail('colour_plan_resolution_limit');
     planCanvas={width,height};
     // Colour coverage uses the bounded sampling grid. The production images are rendered separately.
     raster=await renderPdf(['-scale-to','1200']);
    }else raster=await renderPdf(['-r',String(dpi)]);
   }else{const coder={'image/png':'png','image/jpeg':'jpeg','image/webp':'webp'}[file.detectedContentType];if(!coder)fail('colour_file_unsupported');
    await run('convert',['-limit','memory','128MiB','-limit','map','128MiB','-limit','disk','0','-limit','thread','1',`${coder}:${input}[0]`,'-auto-orient','-background','white','-alpha','remove','-alpha','off','-depth','8',`ppm:${output}`],directory,{maxOutput:MAX_RASTER});
    widthMilli=file.detected?.widthMilli;heightMilli=file.detected?.heightMilli;
    raster=await readRaster(MAX_RASTER);}
   if(!pdf&&widthMilli&&heightMilli&&(raster.width>raster.height)!==(widthMilli>heightMilli))[widthMilli,heightMilli]=[heightMilli,widthMilli];
   const sourcePage={...raster,widthMilli,heightMilli},geometry=printedPlacement(sourcePage,request.paper,request.layout,request.orientation);
   const measured=measurePrintedColour(sourcePage,request.paper,request.layout,request.thresholds,request.orientation);
   const tier=expressDocumentTier(measured.strongColourBps,request.express.lightMaxBps);
   const printColour=isPlan?request.express.ink:
    request.express.colourMode==='all_bw'||request.express.colourMode==='choose'&&!colourPages.has(page)||tier==='bw'?'bw':'colour';
   const {sourceW,sourceH,targetW,targetH,scale,offsetX,offsetY}=geometry;
   // Physical blue paper is simulated by the viewer, never painted as background ink.
   const background=request.express.paperColour==='blue'?'':`1 1 1 rg 0 0 ${pt(targetW)} ${pt(targetH)} re f\n`;
   const pageWidth=pt(sourceW*scale),pageHeight=pt(sourceH*scale);
   const images=[],draw=[];
   let scaleX=pageWidth,scaleY=pageHeight;
   if(planCanvas) {
    const {width,height}=planCanvas;
    scaleX=Number((pageWidth/width).toFixed(10));scaleY=Number((pageHeight/height).toFixed(10));
    const landscape=width>height,long=Math.max(width,height),short=Math.min(width,height);
    // A full strip spans the short side. Adjacent strips use a common pixel grid.
    const span=Math.min(MAX_RASTER_SIDE,Math.floor((PLAN_STRIP_BYTES-64)/(short*3)));
    stripBuffer??=Buffer.allocUnsafe(PLAN_STRIP_BYTES);
    for(let at=0;at<long;at+=span) {
     const length=Math.min(span,long-at);
     const x=landscape?at:0,y=landscape?0:at;
     const w=landscape?length:width,h=landscape?height:length;
     const strip=await renderPdf(['-scale-dimension-before-rotation','-scale-to-x',String(width),'-scale-to-y',String(height),
      '-x',String(x),'-y',String(y),'-W',String(w),'-H',String(h)],stripBuffer);
     if(strip.width!==w||strip.height!==h)fail('colour_raster_invalid');
     const name=`Im${images.length}`;
     const imageId=await addPlanStrip(add,strip,printColour,directory,output);
     images.push(`/${name} ${imageId} 0 R`);
     draw.push(`q ${w} 0 0 ${h} ${x} ${height-y-h} cm /${name} Do Q`);
    }
   }else{
    images.push(`/Im ${addPrintImage(add,raster,printColour)} 0 R`);
    draw.push('/Im Do');
   }
   const commands=`q\n${background}0 0 ${pt(targetW)} ${pt(targetH)} re W n\n${scaleX} 0 0 ${scaleY} ${pt(offsetX)} ${pt(targetH-offsetY-sourceH*scale)} cm\n${draw.join('\n')}\nQ\n`;
   const contentId=add(`<< /Length ${Buffer.byteLength(commands)} >>\nstream\n${commands}endstream`);
   pageIds.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pt(targetW)} ${pt(targetH)}] /Resources << /XObject << ${images.join(' ')} >> >> /Contents ${contentId} 0 R >>`));
   pages.push({page,widthMilli:widthMilli||null,heightMilli:heightMilli||null,...measured,printColour,outputPage:pages.length+1});
  }
  objects[0]=Buffer.from('<< /Type /Catalog /Pages 2 0 R >>');objects[1]=Buffer.from(`<< /Type /Pages /Kids [${pageIds.map(id=>`${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  const chunks=[Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n','latin1')],offsets=[0];let length=chunks[0].length;
  for(let i=0;i<objects.length;i++){
   offsets.push(length);
   const header=Buffer.from(`${i+1} 0 obj\n`),footer=Buffer.from('\nendobj\n');
   chunks.push(header,objects[i],footer);length+=header.length+objects[i].length+footer.length;
  }
  const xref=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.slice(1).map(offset=>`${String(offset).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  const size=length+Buffer.byteLength(xref);
  if(size>MAX_PDF)fail('colour_output_too_large');
  // Allocate a dedicated backing buffer for transfer out of the renderer thread.
  const bytes=Buffer.allocUnsafeSlow(size);
  let offset=0;
  for(const chunk of chunks)offset+=chunk.copy(bytes,offset);
  bytes.write(xref,offset);
  return {pages,bytes};
 }finally{await fs.rm(directory,{recursive:true,force:true});}
}

async function addPlanStrip(add,raster,printColour,directory,ppm) {
 if (printColour==='blue') return addPrintImage(add,raster,printColour);
 try {
  return addPrintImage(add,raster,printColour,{level:1,maxOutputLength:PLAN_STRIP_LOSSLESS_BYTES});
 } catch(error) {
  if(error.code!=='ERR_BUFFER_TOO_LARGE')throw error;
 }
 // High-entropy whiteprint strips can exceed the PDF byte cap when stored losslessly.
 // Encode the generated pixels at the same dimensions with full chroma resolution.
 const jpg=path.join(directory,'strip.jpg'),gray=printColour==='bw';
 const colourOptions=gray?['-grayscale','Rec601Luma','-type','Grayscale']:['-type','TrueColor'];
 // ImageMagick Q16-HDRI can expand a 48 MiB RGB strip to a 256 MiB pixel cache.
 await run('convert',['-limit','memory','256MiB','-limit','map','128MiB','-limit','disk','0','-limit','thread','1',
  `ppm:${ppm}`,...colourOptions,'-sampling-factor','4:4:4','-quality','94',`jpeg:${jpg}`],directory,{maxOutput:MAX_PDF});
 const compressed=await fs.readFile(jpg);
 await fs.unlink(jpg);
 return addImageStream(add,raster,compressed,gray?'/DeviceGray':'/DeviceRGB',{filter:'DCTDecode'});
}

function addImageStream(add,{width,height},compressed,space,{filter='FlateDecode',maskId}={}) {
 return add(Buffer.concat([
  Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${space} /BitsPerComponent 8 ${maskId?`/SMask ${maskId} 0 R `:''}/Filter /${filter} /Length ${compressed.length} >>\nstream\n`),
  compressed,Buffer.from('\nendstream'),
 ]));
}

function addPrintImage(add,raster,printColour,compression) {
 const {width,height}=raster;
 const blue=printColour==='blue',gray=printColour==='bw',count=width*height;
 const pixels=gray||blue?Buffer.alloc(count):raster.pixels,alpha=blue?Buffer.alloc(count):null;
 if(gray||blue)for(let i=0;i<count;i++){
  const value=Math.round((299*raster.pixels[i*3]+587*raster.pixels[i*3+1]+114*raster.pixels[i*3+2])/1000);
  if(gray)pixels[i]=value;else alpha[i]=255-value;
 }
 const maskId=blue?addImageStream(add,raster,deflateSync(alpha),'/DeviceGray'):null;
 const space=blue?'[/Indexed /DeviceRGB 0 <144187>]':`/${gray?'DeviceGray':'DeviceRGB'}`;
 return addImageStream(add,raster,deflateSync(pixels,compression),space,{maskId});
}
