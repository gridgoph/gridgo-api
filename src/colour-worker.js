import { artworkFileIdsFor } from './artwork-attachments.js';
import { lockCartFeeSchedules } from './order-match-routes.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DOMAIN_MUTATION_LOCK } from './database.js';
import { renderExpressPrintInWorker } from './express-print-worker.js';
import { renderColourAnalysis, COLOUR_MAX_SOURCE } from './colour-renderer.js';
import { colourPriceChecks } from './colour-analysis.js';
import { privilegedAdminMemberships, queueInvalidate } from './notifications.js';

/** Jobs one drain call may run back to back; the lifecycle tick resumes the rest. */
export const COLOUR_DRAIN_MAX_JOBS = 50;
/** Express preparations run in a row before a waiting upload-time analysis. */
export const COLOUR_EXPRESS_STREAK = 3;

// One bounded job at a time across replicas; renderer lock is independent of
// the domain lock, so uploads, orders and payments proceed during conversion.
// A drain keeps taking jobs until none is pending, and a wake-up that arrives
// while it runs is kept, never dropped: a client's Express preparation queued
// during another file's conversion is the next job, not the next lifecycle
// tick's. Interactive Express preparations run before upload-time source
// analyses, at most COLOUR_EXPRESS_STREAK in a row: then the oldest waiting
// analysis runs, so a stream of previews cannot starve them. Pending records
// survive crashes and are picked up at startup/tick.
export function createColourWorker({database,load,loadSource,loadForSave,save,storage,render=renderColourAnalysis,renderExpress=renderExpressPrintInWorker,now=()=>new Date().toISOString(),id=()=>crypto.randomUUID(),maxJobs=COLOUR_DRAIN_MAX_JOBS}) {
  let running = null, wake = false, expressStreak = 0;
  /** Runs the next pending job; true when one ran, even if a changed file discarded its result. */
  async function drainOne() {
    let done = false;
    const expressFirst = expressStreak < COLOUR_EXPRESS_STREAK;
    await database.transaction(async () => {
      if (!(await database.query("SELECT pg_try_advisory_xact_lock(hashtext('gridgo-colour-renderer')) AS locked")).rows[0].locked) return;
      const candidate = await database.query(`SELECT file_id FROM files
        WHERE state = 'ready' AND COALESCE(data->>'deleteRequestedAt', '') = ''
          AND data @? '$.colourAnalyses[*] ? (@.status == "pending")'
        ORDER BY (data @? '$.colourAnalyses[*] ? (@.status == "pending" && ${expressFirst ? '' : '!'}(exists(@.request.express)))') DESC, position LIMIT 1`);
      if (!candidate.rowCount) return;
      const fileId = candidate.rows[0].file_id;
      const store = await (loadSource ? loadSource(fileId) : load());
      const file = store.files.find(file => file.fileId === fileId && file.state === 'ready' && !file.deleteRequestedAt && file.colourAnalyses?.some(job => job.status === 'pending'));
      const job = file?.colourAnalyses.find(job => job.status === 'pending' && Boolean(job.request?.express) === expressFirst)
        ?? file?.colourAnalyses.find(job => job.status === 'pending');
      if (!job) return;
      const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(),'gridgo-colour-source-'));
      let pages, errorCode, production;
      try {
        if (file.size > COLOUR_MAX_SOURCE) throw Object.assign(new Error(),{code:'colour_source_too_large'});
        if ((await storage.statObject(file.objectKey)).size !== file.size) throw Object.assign(new Error(),{code:'colour_source_mismatch'});
        const input = path.join(directory,'source');
        let size = 0;
        const limit = new Transform({transform(chunk,encoding,callback) {size+=chunk.length;callback(size > file.size || size > COLOUR_MAX_SOURCE ? new Error('source_limit') : null,chunk);}});
        await pipeline(await storage.getObject(file.objectKey),limit,fs.createWriteStream(input,{mode:0o600}),{signal:AbortSignal.timeout(30000)});
        if (size !== file.size) throw Object.assign(new Error(),{code:'colour_source_mismatch'});
        if (job.request.express) { production = await renderExpress(input,file,job.request); pages = production.pages; }
        else pages = await render(input,file,job.request);
      } catch (error) {errorCode = /^colour_[a-z_]+$/.test(error.code || '') ? error.code : 'colour_detection_failed';}
      finally {await fs.promises.rm(directory,{recursive:true,force:true});}
      done = true;
      expressStreak = job.request.express ? expressStreak + 1 : 0;
      await database.query('SELECT pg_advisory_xact_lock(hashtext($1))',[DOMAIN_MUTATION_LOCK]);
      const latest = await (loadForSave ? loadForSave(file) : load());
      const current = latest.files.find(row => row.fileId === file.fileId && row.state === 'ready' && !row.deleteRequestedAt && row.objectKey === file.objectKey);
      const pending = current?.colourAnalyses.find(row => row.key === job.key && row.status === 'pending');
      if (!pending) return;
      if (production && !errorCode) {
        const outputFileId=id('file'), objectKey=`artwork/express/${outputFileId}.pdf`;
        try {
          await storage.putObject({key:objectKey,body:production.bytes,size:production.bytes.length,contentType:'application/pdf',privateFinancial:true});
          latest.files.push({fileId:outputFileId,objectKey,ownerId:current.ownerId,purpose:'artwork',originalFilename:'print-ready.pdf',
            declaredContentType:'application/pdf',detectedContentType:'application/pdf',state:'ready',size:production.bytes.length,
            detected:{pageCount:pages.length},artworkCheck:{status:'passed',checkedAt:now()},createdAt:now(),readyAt:now(),references:[],
            expressRendering:{key:job.key,request:structuredClone(job.request),sourceFileId:current.fileId}});
          pending.outputFileId=outputFileId;
        } catch {errorCode='colour_print_storage_failed';}
      }
      Object.assign(pending,{status:errorCode?'failed':'ready',completedAt:now(),...(errorCode?{error:errorCode}:{pages})});
      if (!errorCode && current.detected && job.request.layout === 'source') current.detected.pageCount = pages.length;
      const checks = colourPriceChecks(latest).filter(check => check.colourPricing.pages.some(page => page.fileId === current.fileId && page.analysisKey === job.key));
      if (checks.length && !pending.opsNoticeQueuedAt) {
        pending.opsNoticeQueuedAt = now();
        for (const recipient of privilegedAdminMemberships(latest)) {
          latest.notifications.push({id:id('ntf'),userId:recipient.userId,appRole:recipient.role,type:'colour_price_check',title:'Artwork needs a shop price',body:'A document page has no shop-set colour tier price. Review the colour price check queue.',read:false,at:now()});
          queueInvalidate(latest,{resource:'notifications',userIds:[recipient.userId]});
        }
      }
      for (const cart of latest.carts.filter(cart => cart.state === 'draft' && latest.cartLines.some(line => line.cartId === cart.id && artworkFileIdsFor(line).includes(current.fileId)))) {
        lockCartFeeSchedules(latest,cart,now());
        queueInvalidate(latest,{resource:'carts',id:cart.id,clientId:cart.clientId});
      }
      await save(latest);
    },{lockKey:'gridgo-colour-drain'});
    return done;
  }
  // tests/fixtures/save-parity.js switches the worker off at this declaration.
  return async function drain() {
    if (running) { wake = true; return; }
    running = (async () => {
      try {
        let jobs = 0;
        do {
          wake = false;
          while (jobs < maxJobs && await drainOne()) jobs++;
        } while (wake && jobs < maxJobs);
      } finally { running = null; }
    })();
    return running;
  };
}
