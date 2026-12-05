import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import { saveParityApi, setupSaveParity } from './fixtures/save-parity.js';

const MiB = 1024 * 1024;
const largeFileCap = 99_000_000;
const boundary = 'gridgo-upload-test';
const uploadSpool = new URL('../.tmp/uploads/', import.meta.url);
const chunk = Buffer.alloc(256 * 1024);
const png = Buffer.from('89504e470d0a1a0a', 'hex');

function multipart(purpose, filename = 'sample.png', type = 'image/png', fileFirst = false) {
  const purposePart = `--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\n${purpose}\r\n`;
  const fileHeader = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`;
  return {
    prefix: fileFirst ? fileHeader : purposePart + fileHeader,
    suffix: `\r\n${fileFirst ? purposePart : ''}--${boundary}--\r\n`,
  };
}

function sendUpload(api, actor, { purpose = 'fulfilment_proof', size = 0, filename, type, signature = png,
  fileFirst = false, headerOnly = false, prefixOnly = false, expectContinue = headerOnly,
  chunked = false, key, slow = false, interrupt } = {}) {
  const { prefix, suffix } = multipart(purpose, filename, type, fileFirst);
  return api(actor, 'POST', '/files', null, {
    sendRequest: (origin, authorization) => new Promise((resolve, reject) => {
      const req = http.request(origin + '/files', {
        method: 'POST',
        headers: {
          ...authorization,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          ...(!chunked && { 'Content-Length': size + Buffer.byteLength(prefix + suffix) }),
          ...(expectContinue && { Expect: '100-continue' }),
          ...(key && { 'Idempotency-Key': key }),
        },
      }, async res => {
        try {
          const chunks = [];
          for await (const data of res) chunks.push(data);
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)), headers: res.headers });
        } catch (error) { reject(error); }
      });
      req.once('error', error => interrupt && error.code === 'ECONNRESET' ? resolve(null) : reject(error));
      req.setTimeout(headerOnly || prefixOnly ? 8_000 : 20_000, () => req.destroy(new Error('upload response timed out')));
      if (headerOnly) {
        req.once('continue', () => req.destroy(new Error('server asked for an oversized upload body')));
        req.flushHeaders();
        return;
      }

      const write = bytes => new Promise((done, fail) => req.write(bytes, error => error ? fail(error) : done()));
      async function sendBody() {
        await write(prefix);
        if (prefixOnly) return;
        if (size) await write(signature.subarray(0, size));
        if (interrupt) {
          await interrupt();
          req.destroy();
          return;
        }
        for (let sent = Math.min(size, signature.length); sent < size;) {
          const data = chunk.subarray(0, size - sent);
          await write(data);
          sent += data.length;
          if (slow) await delay(8);
        }
        req.end(suffix);
      }
      const send = () => void sendBody().catch(error => req.destroy(error));
      if (expectContinue) {
        req.once('continue', send);
        req.flushHeaders();
      } else send();
    }),
  });
}

function recordStorage(writes) {
  return (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://minio.test');
    if (req.method === 'HEAD') return res.writeHead(200).end();
    if (req.method === 'GET' && searchParams.has('uploads')) {
      return res.end('<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>');
    }
    if (req.method === 'POST' && searchParams.has('uploads')) {
      return res.end('<InitiateMultipartUploadResult><UploadId>fixture-upload</UploadId></InitiateMultipartUploadResult>');
    }
    if (req.method === 'POST' && searchParams.has('uploadId')) {
      req.resume();
      req.on('end', () => res.end('<CompleteMultipartUploadResult><Location>http://minio.test/object</Location><Bucket>reschedule-test</Bucket><Key>object</Key><ETag>"fixture"</ETag></CompleteMultipartUploadResult>'));
      return;
    }
    if (req.method === 'PUT') {
      let bytes = 0;
      req.on('data', data => { bytes += data.length; });
      req.on('end', () => {
        writes.set(pathname, (writes.get(pathname) || 0) + bytes);
        res.writeHead(200, { ETag: '"fixture"' }).end();
      });
      return;
    }
    res.writeHead(404).end();
  };
}

function assertTooLarge(result, maxBytes, purpose) {
  assert.equal(result.status, 413, JSON.stringify(result.body));
  assert.equal(result.body.error, 'file_too_large');
  assert.equal(result.body.maxBytes, maxBytes);
  assert.equal(result.body.maxMiB, maxBytes / MiB);
  assert.equal(result.body.purpose, purpose);
}

async function spoolFiles() {
  return new Set((await readdir(uploadSpool)).filter(name => name.endsWith('.part')));
}

async function waitUntil(check) {
  for (let n = 0; n < 100; n++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail('upload spool did not reach the expected state');
}

test('streamed upload limits, concurrent intake, and retries over HTTP', { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  const writes = new Map();
  let output = '';
  const api = await saveParityApi(t, false, {
    disableColour: true,
    storageHandler: recordStorage(writes),
    onOutput: chunk => { output += chunk; },
  });

  function assertReady(response) {
    assert.equal(response.status, 201, `${JSON.stringify(response.body)}\n${output}`);
  }

  await t.test('refuses a declared oversized HTTP envelope before asking for bytes', async () => {
    const { prefix, suffix } = multipart('fulfilment_proof');
    const size = 100_000_001 - Buffer.byteLength(prefix + suffix);
    const result = await sendUpload(api, 'supplier', { size, headerOnly: true });
    assertTooLarge(result, largeFileCap, undefined);
    assert.match(result.body.message, /100 MB/);
    assert.equal(result.headers.connection, 'close');
    assert.equal(writes.size, 0);
  });

  await t.test('refuses an oversized announced body when purpose and filename arrive first', async () => {
    for (const upload of [
      { actor: 'rider', purpose: 'delivery_photo', size: 30 * MiB, limit: 20 * MiB },
      { actor: 'client', purpose: 'artwork', filename: 'document.docx', size: 30 * MiB, limit: 16 * MiB },
    ]) {
      const result = await sendUpload(api, upload.actor, { ...upload, prefixOnly: true });
      assertTooLarge(result, upload.limit, upload.purpose);
      assert.equal(result.headers.connection, 'keep-alive');
      assert.equal(Number(result.headers['content-length']), Buffer.byteLength(JSON.stringify(result.body)));
    }
    assert.equal(writes.size, 0);
  });

  await t.test('accepts the exact file cap and returns JSON for one byte over in a chunked upload', async () => {
    writes.clear();
    const ready = await sendUpload(api, 'supplier', { size: largeFileCap });
    assertReady(ready);
    assert.equal(ready.body.file.size, largeFileCap);
    assert.deepEqual([...writes.values()], [largeFileCap]);
    const oversized = await sendUpload(api, 'supplier', { size: largeFileCap + 1, chunked: true });
    assertTooLarge(oversized, largeFileCap, 'fulfilment_proof');
    assert.match(oversized.body.message, /100 MB/);
    assert.deepEqual([...writes.values()], [largeFileCap]);
  });

  await t.test('accepts file-first native multipart and rejects empty and mismatched files', async () => {
    writes.clear();
    const ready = await sendUpload(api, 'rider', { purpose: 'delivery_photo', size: 20 * MiB, fileFirst: true, expectContinue: true });
    assertReady(ready);
    const over = await sendUpload(api, 'rider', { purpose: 'delivery_photo', size: 20 * MiB + 1, fileFirst: true });
    assertTooLarge(over, 20 * MiB, 'delivery_photo');
    const empty = await sendUpload(api, 'supplier', {});
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error, 'file_empty');
    const mismatch = await sendUpload(api, 'supplier', { size: 32, signature: Buffer.from('%PDF-') });
    assert.equal(mismatch.status, 415);
    assert.equal(mismatch.body.error, 'invalid_file_type');
    assert.deepEqual([...writes.values()], [20 * MiB]);
  });

  await t.test('cleans an interrupted spool and accepts a slow upload alongside another transfer', async () => {
    writes.clear();
    const before = await spoolFiles();
    const rowsBefore = (await db.query('SELECT count(*) FROM files')).rows[0].count;
    await sendUpload(api, 'supplier', { size: 35 * MiB,
      interrupt: () => waitUntil(async () => (await spoolFiles()).size > before.size),
    });
    await waitUntil(async () => (await spoolFiles()).size === before.size);
    assert.equal((await db.query('SELECT count(*) FROM files')).rows[0].count, rowsBefore);

    const [slow, fast] = await Promise.all([
      sendUpload(api, 'supplier', { size: 30 * MiB, slow: true, key: 'slow-upload-retry' }),
      sendUpload(api, 'supplier', { size: 35 * MiB }),
    ]);
    assertReady(slow);
    assertReady(fast);
    assert.notEqual(slow.body.file.fileId, fast.body.file.fileId);
    assert.deepEqual([...writes.values()].sort((a, b) => a - b), [30 * MiB, 35 * MiB]);
    const replay = await sendUpload(api, 'supplier', { size: 30 * MiB, key: 'slow-upload-retry' });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.file.fileId, slow.body.file.fileId);
    assert.deepEqual([...writes.values()].sort((a, b) => a - b), [30 * MiB, 35 * MiB]);
  });
});
