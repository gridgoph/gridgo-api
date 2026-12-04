import test from "node:test";
import http from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import assert from "node:assert/strict";

import {
  StorageObjectMissingError,
  StorageUnavailableError,
  createObjectStorage,
} from "../src/object-storage.js";

const env = {
  MINIO_ENDPOINT: "http://127.0.0.1:19000",
  MINIO_PUBLIC_URL: "http://192.168.1.50:19000",
  MINIO_ACCESS_KEY: "gridgo-api",
  MINIO_SECRET_KEY: "gridgo-api-dev-only",
  MINIO_BUCKET: "gridgo-test",
  MINIO_REGION: "us-east-1",
  MINIO_DOWNLOAD_URL_TTL_SECONDS: "300",
};

function clients(overrides = {}) {
  return {
    internalClient: {
      bucketExists: async () => true,
      putObject: async () => ({ etag: "abc123" }),
      statObject: async () => ({ size: 3, etag: "abc123", metaData: { "content-type": "application/pdf" } }),
      removeObject: async () => {},
      ...overrides.internalClient,
    },
    publicClient: {
      presignedGetObject: async () => "http://192.168.1.50:19000/gridgo-test/key?X-Amz-Signature=signed",
      ...overrides.publicClient,
    },
  };
}

test("reports available only when the init-created bucket exists", async () => {
  const storage = createObjectStorage(env, clients());
  await storage.ensureBucket();
  assert.equal(storage.health().status, "available");
  assert.equal(storage.health().bucket, "gridgo-test");
});

test("normalizes connection or missing-bucket failures without leaking the SDK exception", async () => {
  const storage = createObjectStorage(
    env,
    clients({ internalClient: { bucketExists: async () => { throw new Error("ECONNREFUSED secret host"); } } }),
  );
  await assert.rejects(storage.ensureBucket(), (error) => {
    assert.equal(error instanceof StorageUnavailableError, true);
    assert.equal(error.code, "minio_unavailable");
    assert.doesNotMatch(error.message, /secret host/);
    return true;
  });
});

test("streams a stored object for unauthenticated announcement picture fetches", async () => {
  const stream = { pipe() {} };
  const storage = createObjectStorage(
    env,
    clients({ internalClient: { getObject: async (bucket, key) => {
      assert.equal(bucket, "gridgo-test");
      assert.equal(key, "announcement_image/pic.jpg");
      return stream;
    } } }),
  );
  assert.equal(await storage.getObject("announcement_image/pic.jpg"), stream);

  const missing = createObjectStorage(
    env,
    clients({ internalClient: { getObject: async () => { const error = new Error("missing"); error.code = "NoSuchKey"; throw error; } } }),
  );
  await assert.rejects(missing.getObject("missing"), StorageObjectMissingError);
});

test("streams puts, stats objects, and maps missing objects specifically", async () => {
  const storage = createObjectStorage(env, clients());
  assert.deepEqual(
    await storage.putObject({ key: "key", body: Buffer.from("pdf"), contentType: "application/pdf", size: 3 }),
    { key: "key", etag: "abc123" },
  );
  assert.deepEqual(await storage.statObject("key"), {
    size: 3,
    etag: "abc123",
    contentType: "application/pdf",
  });

  const missing = createObjectStorage(
    env,
    clients({ internalClient: { statObject: async () => { const error = new Error("missing"); error.code = "NoSuchKey"; throw error; } } }),
  );
  await assert.rejects(missing.statObject("key"), StorageObjectMissingError);
});

test("presigns against the configured phone-visible client and never rewrites the URL", async () => {
  const calls = [];
  const storage = createObjectStorage(
    env,
    clients({ publicClient: { presignedGetObject: async (...args) => { calls.push(args); return "http://192.168.1.50:19000/exact?signed=yes"; } } }),
  );
  const result = await storage.presignGet("artwork/key.pdf");
  assert.equal(result.url, "http://192.168.1.50:19000/exact?signed=yes");
  assert.equal(result.expiresInSeconds, 300);
  assert.deepEqual(calls, [["gridgo-test", "artwork/key.pdf", 300]]);
});

test("deletes through the internal endpoint client", async () => {
  const removed = [];
  const storage = createObjectStorage(
    env,
    clients({ internalClient: { removeObject: async (...args) => removed.push(args) } }),
  );
  await storage.deleteObject("service_image/key.jpg");
  assert.deepEqual(removed, [["gridgo-test", "service_image/key.jpg"]]);
});

test("rejects unsafe presign TTL configuration", () => {
  assert.throws(
    () => createObjectStorage({ ...env, MINIO_DOWNLOAD_URL_TTL_SECONDS: "3600" }, clients()),
    /30 through 900/,
  );
});

test("refund bytes and signed downloads forbid private financial caching", async () => {
  const calls = [];
  const storage = createObjectStorage(env, clients({
    internalClient: { putObject: async (...args) => { calls.push(args); return { etag: 'test' }; } },
    publicClient: { presignedGetObject: async (...args) => { calls.push(args); return 'http://signed.invalid/private'; } },
  }));
  await storage.putObject({ key: 'refund/plate', body: Buffer.from('png'), size: 3, contentType: 'image/png', privateFinancial: true });
  await storage.presignGet('refund/plate', { privateFinancial: true });
  assert.equal(calls[0][4]['Cache-Control'], 'private, no-store, max-age=0');
  assert.equal(calls[1][3]['response-cache-control'], 'private, no-store, max-age=0');
});

test("a large checked upload reaches storage before spool EOF, with the original checksum and private headers", async t => {
  const bytes = Buffer.alloc(1024 * 1024, 23);
  const checksum = createHash("sha256").update(bytes).digest();
  let firstChunk, received, headers;
  const started = new Promise(resolve => { firstChunk = resolve; });
  const server = http.createServer(async (request, response) => {
    headers = request.headers;
    const chunks = [];
    for await (const chunk of request) { chunks.push(chunk); firstChunk(); }
    received = Buffer.concat(chunks);
    response.writeHead(headers["x-amz-checksum-sha256"] === checksum.toString("base64") ? 200 : 400, { etag: '"stored"' }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const storage = createObjectStorage({ ...env, MINIO_ENDPOINT: `http://127.0.0.1:${server.address().port}` });
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("storage never received the first chunk")), 5000); });
  t.after(() => clearTimeout(timer));
  const input = Readable.from((async function* () {
    yield bytes.subarray(0, 65536);
    await Promise.race([started, timeout]);
    yield bytes.subarray(65536);
  })());
  const options = { key: "private/test.pdf", contentType: "application/pdf", size: bytes.length, privateFinancial: true };
  assert.deepEqual(await storage.putObject({ ...options, body: input, sha256: checksum.toString("hex") }), { key: options.key, etag: "stored" });
  assert.equal(headers["cache-control"], "private, no-store, max-age=0");
  assert.equal(headers["content-length"], String(bytes.length));
  assert.equal(headers["content-type"], options.contentType);
  assert.deepEqual(received, bytes);
  await assert.rejects(storage.putObject({ ...options, body: Readable.from(bytes), sha256: "0".repeat(64) }), StorageUnavailableError);
});
