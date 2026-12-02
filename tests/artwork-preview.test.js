import test from 'node:test';
import assert from 'node:assert/strict';
import { DOCX_CONTENT_TYPE } from '../src/docx.js';
import { createArtworkPreviews, isPreviewDocument } from '../src/artwork-preview.js';
import { publicFile } from '../src/attachments.js';

test('prepared Express metadata exposes every output page without private object keys', () => {
  const file = { fileId:'prepared', purpose:'artwork', state:'ready', detectedContentType:'application/pdf',
    detected:{pageCount:3}, expressRendering:{key:'private-key'}, objectKey:'private/prepared.pdf' };
  assert.deepEqual(publicFile(file).preview.pages.map(p => p.downloadUrlPath), [1,2,3].map(page => `/files/prepared/preview-url?page=${page}`));
  assert.doesNotMatch(JSON.stringify(publicFile(file)), /private\//);
});

test('page previews cache independently, authorize each read, and reject invalid page selections before storage', async () => {
  const file = { fileId:'prepared', purpose:'artwork', state:'ready', detectedContentType:'application/pdf',
    detected:{pageCount:3}, expressRendering:{key:'key'}, objectKey:'private/prepared.pdf', size:3 };
  const objects = new Map([[file.objectKey,Buffer.from('pdf')]]);
  let renders=0, authorized=0;
  const {Readable} = await import('node:stream');
  const previews = createArtworkPreviews({ database:{transaction:fn=>fn(),query:async()=>({rows:[{locked:true}]})},
    readFile:async()=>file, savePage:async()=>{},
    storage:{statObject:async key=>({size:objects.get(key).length}),getObject:async key=>Readable.from(objects.get(key)),
      putObject:async({key,body})=>objects.set(key,body),presignGet:async key=>({url:`signed:${key}`})},
    render:async(_source,_type,options)=>{renders++;return Buffer.from(`png-${options.page}`);},
  });
  const authorize=()=>{authorized++;};
  const loadRead = async () => ({ files: [file] });
  for(const page of [1,2,3,2])assert.equal((await previews.resolve(file.fileId,{authorize,loadRead,page})).page,page);
  assert.equal(renders,3);assert.equal(objects.size,4);assert.ok(authorized>=4);
  assert.equal(file.preview.status,'ready');assert.equal(file.previewPages[2].status,'ready');
  for(const page of [0,4,-1,1.5,'2',Number.MAX_SAFE_INTEGER])await assert.rejects(previews.resolve(file.fileId,{authorize,loadRead,page}),{code:'invalid_preview_page',status:400});
  await assert.rejects(previews.resolve(file.fileId,{page:2,loadRead,authorize:()=>{throw Object.assign(new Error(),{code:'forbidden'});}}),{code:'forbidden'});
  assert.equal(renders,3);
});

test('a later-page failure and retry leave the first page usable and throttle only the failing page',async()=>{
 const file={fileId:'prepared',purpose:'artwork',state:'ready',detectedContentType:'application/pdf',detected:{pageCount:2},
  expressRendering:{key:'key'},objectKey:'private/output.pdf',size:3,preview:{status:'ready',size:3,version:1}};
 let at=Date.parse('2026-11-30T00:00:00Z'),renders=0;
 const previews=createArtworkPreviews({database:{transaction:fn=>fn(),query:async()=>({rows:[{locked:true}]})},
  readFile:async()=>file,savePage:async()=>{},now:()=>new Date(at).toISOString(),
  storage:{statObject:async()=>({size:3}),putObject:async()=>{},presignGet:async()=>({url:'signed'})},
  render:async()=>{if(++renders===1)throw Object.assign(new Error(),{code:'preview_rasterization_failed',status:503});return Buffer.from('png');}});
 const options={loadRead:async()=>({files:[file]}),authorize:()=>{},sourcePath:'/unused-input',page:2};
 await assert.rejects(previews.resolve('prepared',options),{code:'preview_rasterization_failed'});
 assert.equal(file.preview.status,'ready');assert.equal(file.previewPages[2].status,'failed');
 assert.equal((await previews.resolve('prepared',{loadRead:options.loadRead,authorize:()=>{}})).page,1);
 await assert.rejects(previews.resolve('prepared',{...options,retry:true}),{status:429});
 assert.equal(renders,1);at+=30001;
 assert.equal((await previews.resolve('prepared',{...options,retry:true})).page,2);
 assert.equal(file.previewPages[2].status,'ready');assert.equal(renders,2);
});

test('artwork metadata exposes a private preview resolver for legacy PDF files', () => {
  const file = { fileId: 'file_pdf', purpose: 'artwork', state: 'ready', detectedContentType: 'application/pdf', objectKey: 'private/original.pdf' };
  assert.deepEqual(publicFile(file).preview, {
    status: 'pending', downloadUrlPath: '/files/file_pdf/preview-url', retryPath: '/files/file_pdf/preview',
  });
  assert.ok(!JSON.stringify(publicFile(file)).includes('private/'));
});

test('Word metadata overrides legacy preview states and never triggers upload rendering', () => {
  for (const preview of [undefined, { status: 'ready', size: 100 }, { status: 'failed', error: 'preview_conversion_failed' }]) {
    const file = { fileId: 'word', purpose: 'artwork', state: 'ready', detectedContentType: DOCX_CONTENT_TYPE, preview };
    assert.equal(isPreviewDocument(file), false);
    assert.deepEqual(publicFile(file).preview, {
      status: 'unsupported', error: 'preview_word_not_available',
      downloadUrlPath: '/files/word/preview-url', retryPath: '/files/word/preview',
    });
  }
});

test('Word preview reads and Retry authorize first and never read, render or sign cached bytes', async () => {
  const file = { fileId: 'word', purpose: 'artwork', state: 'ready', detectedContentType: DOCX_CONTENT_TYPE, preview: { status: 'ready', size: 100 } };
  let authorized = 0;
  const unexpected = () => assert.fail('Word must not access storage, renderer, locks or save');
  const previews = createArtworkPreviews({
    database: { transaction: fn => fn(), query: unexpected }, readFile: unexpected, savePage: unexpected,
    storage: { statObject: unexpected, getObject: unexpected, putObject: unexpected, presignGet: unexpected }, render: unexpected,
  });
  for (const retry of [false, true]) {
    await assert.rejects(previews.resolve('word', { retry, loadRead: async () => ({ files: [file] }), authorize: () => { authorized++; } }), { code: 'preview_word_not_available', status: 422 });
    await assert.rejects(previews.resolve('word', { retry, loadRead: async () => ({ files: [file] }), authorize: () => { throw Object.assign(new Error('Denied'), { code: 'forbidden' }); } }), { code: 'forbidden' });
  }
  assert.equal(authorized, 2);
});

test('cached previews use a read graph without entering the full writer', async () => {
  const file = { fileId:'cached', purpose:'artwork', state:'ready', size:100,
    detectedContentType:'application/pdf', objectKey:'private/cached', preview:{status:'ready',size:100} };
  const unexpected = () => assert.fail('cached preview must not load or save the complete domain');
  const previews = createArtworkPreviews({ database:{transaction:fn=>fn(),query:unexpected}, readFile:unexpected, savePage:unexpected,
    storage:{statObject:async()=>({size:100}),presignGet:async()=>({url:'signed'})} });
  assert.equal((await previews.resolve('cached', { loadRead:async()=>({files:[file]}), authorize:()=>{} })).fileId,'cached');
});

for (const failure of [false, true]) {
  test(`preview ${failure ? 'failure' : 'render'} changes only its locked file page`, async () => {
    const file = { fileId: 'pending', purpose: 'artwork', state: 'ready', size: 100,
      detectedContentType: 'application/pdf', objectKey: 'private/pending' };
    let current = structuredClone(file);
    const previews = createArtworkPreviews({
      database: { transaction: fn => fn(), query: async (sql) => {
        assert.match(sql, /pg_try_advisory_xact_lock.*gridgo-preview-renderer/);
        return { rows: [{ locked: true }] };
      } },
      readFile: async (fileId, options) => {
        assert.equal(fileId, file.fileId);
        assert.equal(options.forUpdate, true);
        return current;
      },
      savePage: async (locked, page, state) => {
        assert.equal(locked, current);
        assert.equal(page, 1);
        current = { ...current, preview: state };
      },
      render: async () => {
        if (failure) throw Object.assign(new Error(), { code: 'preview_rasterization_failed', status: 503 });
        return Buffer.alloc(100);
      },
      storage: { putObject: async () => {}, statObject: async () => ({ size: 100 }), presignGet: async () => ({ url: 'signed' }) },
    });
    const resolving = previews.resolve('pending', { loadRead: async () => ({ files: [file] }),
      sourcePath: '/unused-source', authorize: () => {} });
    if (failure) await assert.rejects(resolving, { code: 'preview_rasterization_failed' });
    else assert.equal((await resolving).fileId, 'pending');
    assert.equal(current.preview.status, failure ? 'failed' : 'ready');
    assert.equal(file.preview, undefined);
  });
}
