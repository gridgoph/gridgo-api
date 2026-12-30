import { PAYOUT_QR_CONTENT_TYPES, PAYOUT_QR_MAX_BYTES } from './payout-qr.js';
import { designPreview, previewShopEligible } from './design-preview.js';
import { visibleQuoteIds } from './quote-request-store.js';
import { sameReviewData } from './review-data.js';
import { logoFor } from './member-perks.js';
import { RIDER_PAYOUT_QR_PURPOSE, starterWorkActive } from './rider-starter.js';
import { supplierCanWork } from "./supplier-verification.js";
import { teamPhotoReadable } from './shop-team-work.js';
import { activeAcknowledgementHandover } from './acknowledgement-receipts.js';
import { assignmentTime } from './rider-tracking.js';
import { assertStaffFile, isShopStaff, actorUserId } from './shop-team.js';
import { canReadApprovalProof } from './approval-proof.js';
import { deliveryPackagePhotoId } from './delivery-package-photos.js';
import { riderPackingFlow, currentInspection, inspectedPackingPhotos, claimBlocksHandover } from './shop-handover.js';
import { publicArtworkPreview } from './artwork-preview.js';
import { displayFilename } from './display-filename.js';
import { DOCX_CONTENT_TYPE, DOCX_MAX_BYTES, inspectDocx } from "./docx.js";
import { startListingReview, retainApprovedPhotos } from "./catalog-review-state.js";
import { canReadOrderArtwork } from "./order-file-access.js";
import { canViewThread } from "./support-chat.js";
import { canReadClientShopChatFile } from './client-shop-chat.js';
import { CLIENT_SHOP_CHAT_PURPOSE, CLIENT_SHOP_CHAT_MAX_BYTES, CLIENT_SHOP_CHAT_TYPES } from './chat-attachment-policy.js';
import { canReadPickupChatPhoto } from "./pickup-chat.js";
import { canReadDeliveryChatPhoto } from "./delivery-chat.js";
import { assertEarlyFileDeletion } from "./file-retention-policy.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { approvalCaseFor, authorizationContextFor, identityHasMembership } from "./authorization-context.js";
import { ARTWORK_UPLOAD_CONTENT_TYPES } from "./file-formats.js";
import { inspectArtwork, printSize } from "./artwork-inspection.js";
import { readArtworkColors } from "./artwork-colors.js";
import { payoutPlanFor, payoutStageFor } from "./payout-plan.js";
import { MAX_PROOFS_PER_MILESTONE, addStageProof, distinctProofIds, stageListsProof } from "./payout-proofs.js";
import { publicCatalogMediaFile, publicSupplierShop } from "./supplier-catalog.js";

// Leave 1 MB for multipart framing under the public edge's 100 MB body limit.
export const MAX_MULTIPART_SIZE = 100_000_000;
export const MAX_FILE_SIZE = 99_000_000;
const MAX_MULTIPART_OVERHEAD = 1024 * 1024;

const KINDS = new Set([
  "artwork",
  "fulfilment_proof",
  "production_photo",
  "finished_product_photo",
  "packing_photo",
  "delivery_photo",
  "delivery_package_photo",
  "handoff_signature",
  "acknowledgement_signature",
  "supplier_invoice",
  "service_image",
  "catalog_item_photo",
  "shop_team_photo",
  "supplier_shop_image",
  "announcement_image",
  "payment_qr",
  "supplier_payout_qr",
  RIDER_PAYOUT_QR_PURPOSE,
  "refund_qr", "refund_receipt", "refund_evidence",
  "payout_receipt",
  "verification_document",
  "rider_verification_document",
]);
const CONTENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
export const VERIFICATION_DOCUMENT_TYPES = Object.freeze(["business_permit", "valid_id", "id_selfie", "sample_work", "barangay_clearance", "tin"]);
const VERIFICATION_DOCUMENT_TYPE_SET = new Set(VERIFICATION_DOCUMENT_TYPES);
export const PURPOSE_POLICIES = Object.freeze({
  shop_payment_receipt: {roles:['supplier'],maxBytes:15*1024*1024,contentTypes:['image/jpeg','image/png','image/webp']},
  supplier_price_list: {roles:['supplier'],maxBytes:15*1024*1024,contentTypes:['image/jpeg','image/png','image/webp','application/pdf']},
  product_setup: { roles: ['supplier'], maxBytes: 20 * 1024 * 1024, contentTypes: [...CONTENT_TYPES, 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav'] },
  cash_topup_proof: { roles: ['rider'], maxBytes: 15*1024*1024, contentTypes: ['image/jpeg','image/png','image/webp'] },
  cash_shop_receipt: { roles: ['rider'], maxBytes: 15*1024*1024, contentTypes: ['image/jpeg','image/png','image/webp'] },
  cash_no_show_photo: { roles: ['rider'], maxBytes: 15*1024*1024, contentTypes: ['image/jpeg','image/png','image/webp'] },
  cash_return_photo: { roles: ['ops_admin','super_admin'], maxBytes: 15*1024*1024, contentTypes: ['image/jpeg','image/png','image/webp'] },
  cash_remedy_receipt: { roles: ['ops_admin','super_admin'], maxBytes: 15*1024*1024, contentTypes: ['image/jpeg','image/png','image/webp'] },
  cash_reprint_receipt: { roles: ['ops_admin','super_admin'], maxBytes: 15*1024*1024, contentTypes: ['image/jpeg','image/png','image/webp'] },
  cash_remedy_qr: { roles: ['client'], maxBytes: 5*1024*1024, contentTypes: ['image/jpeg','image/png','image/webp'] },
  cash_repayment_proof: { roles: ['client'], maxBytes: 15*1024*1024, contentTypes: ['image/jpeg','image/png','image/webp'] },
  cash_incident_photo: { roles: ['rider','ops_admin','super_admin'], maxBytes: 15*1024*1024, contentTypes: ['image/jpeg','image/png','image/webp'] },
  cash_shop_return: { roles: ['rider'], maxBytes: 15*1024*1024, contentTypes: ['image/jpeg','image/png','image/webp'] },
  acknowledgement_signature: { roles: ['rider'], maxBytes: 2 * 1024 * 1024, contentTypes: ['image/png'] },
  approval_signature: { roles: ["client"], maxBytes: 2 * 1024 * 1024, contentTypes: ["image/png"] },
  approval_sample_photo: { roles: ["client"], maxBytes: 20 * 1024 * 1024, contentTypes: ["image/jpeg", "image/png", "image/webp"] },
  legal_document: { roles: ["super_admin"], maxBytes: 20 * 1024 * 1024, contentTypes: ["application/pdf"] },
  artwork: { roles: ["client"], maxBytes: MAX_FILE_SIZE, contentTypes: [...ARTWORK_UPLOAD_CONTENT_TYPES] },
  mockup: {
    roles: ["client"],
    maxBytes: 20 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp", "application/pdf"],
  },
  payment_proof: {
    roles: ["client"],
    maxBytes: 15 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  supplier_invoice: { roles: ["supplier"], maxBytes: 15 * 1024 * 1024, contentTypes: [...CONTENT_TYPES] },
  packing_photo: { roles: ["supplier", "rider"], maxBytes: MAX_FILE_SIZE, contentTypes: ["image/jpeg", "image/png", "image/webp"] },
  finished_product_photo: { roles: ["supplier"], maxBytes: MAX_FILE_SIZE, contentTypes: ["image/jpeg", "image/png", "image/webp"] },
  production_photo: { roles: ["supplier"], maxBytes: MAX_FILE_SIZE, contentTypes: ["image/jpeg", "image/png", "image/webp"] },
  fulfilment_proof: { roles: ["supplier", "rider"], maxBytes: MAX_FILE_SIZE, contentTypes: [...CONTENT_TYPES] },
  delivery_photo: {
    roles: ["rider"],
    maxBytes: 20 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  delivery_package_photo: {
    roles: ["rider"], maxBytes: 20 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  // The supplier's signature, drawn on the rider's phone at the counter once
  // all six pickup checks have passed. A rasterised pad, so PNG only and
  // small: a 2 MiB signature is a photograph wearing the wrong purpose.
  handoff_signature: {
    roles: ["rider"],
    maxBytes: 2 * 1024 * 1024,
    contentTypes: ["image/png"],
  },
  service_image: {
    roles: ["supplier"],
    maxBytes: 20 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  shop_team_photo: {roles:['supplier'],maxBytes:5*1024*1024,contentTypes:['image/jpeg','image/png','image/webp']},
  catalog_item_photo: {
    roles: ["supplier"],
    maxBytes: 15 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  shop_photo: {
    roles: ["supplier"],
    maxBytes: 15 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  supplier_shop_image: {
    roles: ["supplier"],
    maxBytes: 15 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  organization_logo: { roles: ['client'], maxBytes: 5 * 1024 * 1024, contentTypes: ['image/jpeg', 'image/png', 'image/webp'] },
  promotion_logo: { roles: ['ops_admin', 'super_admin'], maxBytes: 5 * 1024 * 1024, contentTypes: ['image/jpeg', 'image/png', 'image/webp'] },
  promotion_card_image: { roles: ['ops_admin', 'super_admin'], maxBytes: 15 * 1024 * 1024, contentTypes: ['image/jpeg', 'image/png', 'image/webp'] },
  promotion_image: { roles: ['ops_admin', 'super_admin'], maxBytes: 15 * 1024 * 1024, contentTypes: ['image/jpeg', 'image/png', 'image/webp'] },
  announcement_image: {
    roles: ["ops_admin", "super_admin"],
    maxBytes: 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  payment_qr: {
    roles: ["ops_admin", "super_admin"],
    maxBytes: 5 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  // A shop's own receiving plate, bound through PATCH /me/payout-account.
  refund_qr: { roles: ["client"], maxBytes: 5 * 1024 * 1024, contentTypes: ["image/jpeg", "image/png", "image/webp"] },
  refund_receipt: { roles: ["ops_admin", "super_admin"], maxBytes: 15 * 1024 * 1024, contentTypes: ["image/jpeg", "image/png", "image/webp"] },
  refund_evidence: { roles: ["client", "ops_admin", "super_admin"], maxBytes: 15 * 1024 * 1024, contentTypes: ["image/jpeg", "image/png", "image/webp"] },
  supplier_payout_qr: { roles: ['supplier'], maxBytes: PAYOUT_QR_MAX_BYTES, contentTypes: PAYOUT_QR_CONTENT_TYPES },
  [RIDER_PAYOUT_QR_PURPOSE]: { roles: ['rider'], maxBytes: PAYOUT_QR_MAX_BYTES, contentTypes: PAYOUT_QR_CONTENT_TYPES },
  // The wallet receipt Operations keeps after paying a shop, bound at release.
  payout_receipt: {
    roles: ["ops_admin", "super_admin"],
    maxBytes: 15 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  verification_document: {
    roles: ["supplier"],
    maxBytes: 20 * 1024 * 1024,
    contentTypes: [...CONTENT_TYPES],
  },
  client_verification_document: {
    roles: ["client"], maxBytes: 20 * 1024 * 1024, contentTypes: [...CONTENT_TYPES],
  },
  rider_verification_document: {
    roles: ["rider"],
    maxBytes: 20 * 1024 * 1024,
    contentTypes: [...CONTENT_TYPES],
  },
  // Evidence a Super Admin attaches to a tracker decision. Super Admin only,
  // uploaded and read; bound by POST /admin/tracker/:repo/:number/decisions.
  tracker_decision: {
    roles: ["super_admin"],
    maxBytes: 10 * 1024 * 1024,
    contentTypes: [...CONTENT_TYPES],
  },
  // Order evidence: sanitized images or PDF, bound when a message is posted.
  client_shop_chat_attachment: {
    roles: ['client', 'supplier', 'ops_admin', 'super_admin'], maxBytes: CLIENT_SHOP_CHAT_MAX_BYTES, contentTypes: CLIENT_SHOP_CHAT_TYPES,
  },
  // A picture on an Operations conversation.
  support_chat_image: {
    roles: ["client", "supplier", "rider", "ops_admin", "super_admin"],
    maxBytes: 15 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  // A picture in a client-rider delivery conversation. Bound when the message
  // is posted; deleted with the conversation one day after delivery.
  delivery_chat_image: {
    roles: ["client", "rider"],
    maxBytes: 15 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
  // Private shop-rider photos are bound by the pick-up chat message route.
  pickup_chat_image: {
    roles: ["supplier", "rider"],
    maxBytes: 15 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"],
  },
});
export const RIDER_DOCUMENT_TYPES = Object.freeze(["drivers_license", "drivers_license_back", "plate_photo", "or_cr", "selfie", "motorcycle_photo", "resume"]);
const RIDER_DOCUMENT_TYPE_SET = new Set(RIDER_DOCUMENT_TYPES);
const GENERIC_CONTENT_TYPES = new Set(["", "application/octet-stream"]);
const EXTENSION_CONTENT_TYPES = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".pdf", "application/pdf"],
  [".docx", DOCX_CONTENT_TYPE],
  [".psd", "image/vnd.adobe.photoshop"],
]);
const HEIC_EXTENSIONS = new Set([".heic", ".heif"]);
const DELIVERY_PHOTO_STATES = new Set([
  "rider_assigned",
  "picked_up",
  "out_for_delivery",
  "delivered",
  "issue_window_open",
]);
// A handoff signature can only be taken before the package moves: the
// pickup checklist that records it is itself refused after `rider_assigned`.
const HANDOFF_SIGNATURE_STATES = new Set(["rider_assigned"]);

export class AttachmentError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = "AttachmentError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function fail(status, code, message, details) {
  throw new AttachmentError(status, code, message, details);
}

function rejectOversizeFile(maxBytes, purpose) {
  const maxMiB = maxBytes / 1024 / 1024;
  const label = maxBytes === MAX_FILE_SIZE ? "100 MB" : `${maxMiB} MiB`;
  fail(413, "file_too_large", `This file exceeds the ${label} limit. Choose a smaller file and try again.`, {
    maxBytes,
    maxMiB,
    ...(purpose && { purpose }),
  });
}

function parseDisposition(value) {
  const result = {};
  for (const match of value.matchAll(/(?:^|;)\s*([^=;]+)="((?:\\.|[^"])*)"/g)) {
    result[match[1].trim().toLowerCase()] = match[2].replace(/\\(["\\])/g, "$1");
  }
  return result;
}

function multipartBoundary(contentType) {
  const typeMatch = /^multipart\/form-data\s*;(.*)$/i.exec(String(contentType || ""));
  if (!typeMatch) {
    fail(
      415,
      "multipart_required",
      "Choose an image or PDF and upload it as multipart/form-data using the `file` form field.",
    );
  }
  const boundaryMatch = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(`;${typeMatch[1]}`);
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary || boundary.length > 200) {
    fail(400, "invalid_multipart", "The upload boundary is missing or invalid. Re-select the file and try again.");
  }
  return boundary;
}

export async function parseMultipartStream(stream, contentType, options = {}) {
  const boundary = multipartBoundary(contentType);
  const tempDir = options.tempDir || path.join(process.cwd(), ".tmp", "uploads");
  const maxFileSize = options.maxFileSize ?? MAX_FILE_SIZE;
  const maxRequestSize = Math.min(MAX_MULTIPART_SIZE, maxFileSize + MAX_MULTIPART_OVERHEAD);
  if (options.contentLength > maxRequestSize) rejectOversizeFile(maxFileSize);
  const firstDelimiter = Buffer.from(`--${boundary}`);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const headerSeparator = Buffer.from("\r\n\r\n");
  const fields = {};
  let file = null;
  let fileHandle = null;
  let tempPath = null;
  let current = null;
  let buffer = Buffer.alloc(0);
  let state = "start";
  let complete = false;
  let requestSize = 0;
  let partCount = 0;

  await fs.mkdir(tempDir, { recursive: true });
  options.onReady?.();

  async function cleanup() {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      fileHandle = null;
    }
    const candidate = file?.tempPath || tempPath;
    if (candidate) await fs.unlink(candidate).catch(() => {});
  }

  async function startPart(headerBytes) {
    partCount += 1;
    if (partCount > 3) {
      fail(400, "invalid_multipart", "Upload one `purpose`, one `file` and optional `saveToMyFiles`.");
    }
    const headers = {};
    for (const line of headerBytes.toString("latin1").split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    const disposition = parseDisposition(headers["content-disposition"] || "");
    if (!disposition.name) {
      fail(400, "invalid_multipart", "A form field has no name. Re-select the file and try again.");
    }
    if (disposition.filename != null) {
      if (disposition.name !== "file" || file || fileHandle) {
        fail(400, "file_required", "Upload one file at a time using the `file` form field.");
      }
      const { purpose } = fields;
      const policy = Object.hasOwn(PURPOSE_POLICIES, purpose) ? PURPOSE_POLICIES[purpose] : null;
      if (purpose !== undefined) await options.authorizePurpose?.(purpose);
      const isArtworkDocx = purpose === "artwork" && path.extname(disposition.filename).toLowerCase() === ".docx";
      const limit = Math.min(maxFileSize, policy?.maxBytes ?? maxFileSize, isArtworkDocx ? DOCX_MAX_BYTES : maxFileSize);
      // The request length includes framing and optional trailing fields.
      if (options.contentLength > limit + MAX_MULTIPART_OVERHEAD) rejectOversizeFile(limit, policy ? purpose : undefined);
      tempPath = path.join(
        tempDir,
        `upload-${Date.now()}-${crypto.randomBytes(8).toString("hex")}.part`,
      );
      fileHandle = await fs.open(tempPath, "wx", 0o600);
      current = {
        type: "file",
        originalFilename: disposition.filename,
        declaredContentType: String(headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase(),
        maxBytes: limit,
        purpose: policy ? purpose : undefined,
        size: 0,
        sniffBytes: Buffer.alloc(0),
        // Hashed while it streams, so finding the same picture uploaded twice
        // never has to read the file back.
        hash: crypto.createHash("sha256"),
      };
      return;
    }
    if (!['purpose', 'saveToMyFiles'].includes(disposition.name)) {
      fail(
        400,
        "unexpected_form_field",
        `Remove the unsupported upload form field: ${disposition.name}. Send only \`purpose\`, \`file\` and optional \`saveToMyFiles\`.`,
        { field: disposition.name },
      );
    }
    current = { type: "field", name: disposition.name, chunks: [], size: 0 };
  }

  async function writePart(bytes) {
    if (!bytes.length) return;
    if (current.type === "field") {
      current.size += bytes.length;
      if (current.size > 256) {
        fail(400, "invalid_multipart", "The upload purpose is too long. Send one supported purpose value.");
      }
      current.chunks.push(Buffer.from(bytes));
      return;
    }
    current.size += bytes.length;
    if (current.size > current.maxBytes) rejectOversizeFile(current.maxBytes, current.purpose);
    if (current.sniffBytes.length < 32) {
      const needed = 32 - current.sniffBytes.length;
      current.sniffBytes = Buffer.concat([current.sniffBytes, bytes.subarray(0, needed)]);
    }
    current.hash.update(bytes);
    await fileHandle.writeFile(bytes);
  }

  async function finishPart() {
    if (current.type === "field") {
      if (Object.hasOwn(fields, current.name)) {
        fail(400, "invalid_multipart", `The upload repeats the \`${current.name}\` form field. Send each field once.`);
      }
      fields[current.name] = Buffer.concat(current.chunks).toString("utf8");
    } else {
      await fileHandle.close();
      fileHandle = null;
      file = {
        originalFilename: current.originalFilename,
        declaredContentType: current.declaredContentType,
        size: current.size,
        sniffBytes: current.sniffBytes,
        sha256: current.hash.digest("hex"),
        tempPath,
      };
    }
    current = null;
  }

  async function processBuffer() {
    while (true) {
      if (state === "start") {
        if (buffer.length < firstDelimiter.length + 2) return;
        if (!buffer.subarray(0, firstDelimiter.length).equals(firstDelimiter)) {
          fail(400, "invalid_multipart", "The upload body is incomplete. Re-select the file and try again.");
        }
        buffer = buffer.subarray(firstDelimiter.length);
        if (!buffer.subarray(0, 2).equals(Buffer.from("\r\n"))) {
          fail(400, "invalid_multipart", "The upload body is malformed. Re-select the file and try again.");
        }
        buffer = buffer.subarray(2);
        state = "headers";
      } else if (state === "headers") {
        const headerEnd = buffer.indexOf(headerSeparator);
        if (headerEnd < 0) {
          if (buffer.length > 16 * 1024) {
            fail(400, "invalid_multipart", "The upload headers are too large. Re-select the file and try again.");
          }
          return;
        }
        await startPart(buffer.subarray(0, headerEnd));
        buffer = buffer.subarray(headerEnd + headerSeparator.length);
        state = "body";
      } else if (state === "body") {
        const boundaryIndex = buffer.indexOf(delimiter);
        if (boundaryIndex < 0) {
          const retained = delimiter.length + 2;
          if (buffer.length <= retained) return;
          const flushLength = buffer.length - retained;
          await writePart(buffer.subarray(0, flushLength));
          buffer = buffer.subarray(flushLength);
          return;
        }
        await writePart(buffer.subarray(0, boundaryIndex));
        await finishPart();
        buffer = buffer.subarray(boundaryIndex + delimiter.length);
        state = "boundary";
      } else if (state === "boundary") {
        if (buffer.length < 2) return;
        if (buffer.subarray(0, 2).equals(Buffer.from("--"))) {
          buffer = buffer.subarray(2);
          complete = true;
          state = "done";
          return;
        }
        if (!buffer.subarray(0, 2).equals(Buffer.from("\r\n"))) {
          fail(400, "invalid_multipart", "The upload boundary is malformed. Re-select the file and try again.");
        }
        buffer = buffer.subarray(2);
        state = "headers";
      } else {
        return;
      }
    }
  }

  try {
    // Let HTTP send a JSON refusal before closing an unread request.
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      requestSize += chunk.length;
      if (requestSize > maxRequestSize) rejectOversizeFile(maxFileSize);
      if (complete) continue;
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      await processBuffer();
    }
    await processBuffer();
    if (!complete) {
      fail(400, "invalid_multipart", "The upload body ended early. Re-select the file and try again.");
    }
    if (!file) fail(400, "file_required", "Choose an image or PDF and upload it using the `file` form field.");
    return { fields, file };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** DOCX needs its bounded complete ZIP directory, beyond the multipart header. */
export async function validateUploadFromDisk(file, purpose = "artwork") {
  if (purpose !== "artwork" || path.extname(file?.originalFilename || "").toLowerCase() !== ".docx"
      || !file?.tempPath || file.size > DOCX_MAX_BYTES) return validateUpload(file, purpose);
  const handle = await fs.open(file.tempPath, "r");
  try {
    const size = (await handle.stat()).size;
    if (size !== file.size || size > DOCX_MAX_BYTES) {
      fail(415, "invalid_file_type", "The uploaded DOCX is incomplete.", { reason: "file_type_mismatch", purpose });
    }
    const bytes = Buffer.alloc(size);
    const { bytesRead } = await handle.read(bytes, 0, size, 0);
    return validateUpload({ ...file, sniffBytes: bytes.subarray(0, bytesRead) }, purpose);
  } finally { await handle.close(); }
}

export function validateUpload(file, purpose = "artwork") {
  const policy = PURPOSE_POLICIES[purpose];
  if (!policy) {
    fail(400, "invalid_file_purpose", "Choose a supported file purpose, including rider_verification_document for rider evidence.", {
      allowedPurposes: Object.keys(PURPOSE_POLICIES),
    });
  }
  if (!file || !Number.isFinite(file.size)) {
    fail(400, "file_required", "Choose an image or PDF and upload it using the `file` form field.");
  }
  if (file.size === 0) {
    fail(400, "file_empty", "The selected file is empty. Choose a file that contains an image or PDF and try again.");
  }
  if (file.size > policy.maxBytes) rejectOversizeFile(policy.maxBytes, purpose);
  const originalFilename = String(file.originalFilename || "").trim();
  if (!originalFilename) {
    fail(400, "filename_required", "The selected file has no filename. Rename it and try again.");
  }

  const extension = path.extname(originalFilename).toLowerCase();
  const sniffBytes = Buffer.from(file.sniffBytes || []);
  if (extension === ".docx" && file.size > DOCX_MAX_BYTES) {
    fail(413, "file_too_large", "DOCX artwork must be 16 MiB or smaller.", { purpose, maxBytes: DOCX_MAX_BYTES, maxMiB: 16 });
  }
  const sniffedContentType = purpose === 'product_setup' && ['.m4a', '.mp3', '.ogg', '.wav'].includes(extension)
    ? sniffSetupAudio(sniffBytes) : sniffContentType(sniffBytes);
  if (HEIC_EXTENSIONS.has(extension) || sniffedContentType === "image/heic") {
    fail(
      415,
      "invalid_file_type",
      "HEIC files are not supported. Export or capture the image as JPEG or PNG, then try again.",
      { reason: "heic_not_supported", purpose, allowedContentTypes: policy.contentTypes },
    );
  }

  let declaredContentType = String(file.declaredContentType || "").trim().toLowerCase();
  if (declaredContentType === "image/jpg") declaredContentType = "image/jpeg";
  const declaredAllowed = purpose === "artwork" ? new Set(ARTWORK_UPLOAD_CONTENT_TYPES) : purpose === "product_setup" ? new Set(policy.contentTypes) : CONTENT_TYPES;
  if (!GENERIC_CONTENT_TYPES.has(declaredContentType) && !declaredAllowed.has(declaredContentType)) {
    fail(
      415,
      "invalid_file_type",
      purpose === "artwork"
        ? "This file type is not supported. Choose a JPEG, PNG, WebP, PDF, DOCX, or Photoshop file and try again."
        : "This file type is not supported. Choose a JPEG, PNG, WebP, or PDF file and try again.",
      { reason: "content_type_not_allowed", purpose, allowedContentTypes: policy.contentTypes },
    );
  }

  const extensionContentType = purpose === 'product_setup' && ['.m4a','.mp3','.ogg','.wav'].includes(extension)
    ? ({'.m4a':'audio/mp4','.mp3':'audio/mpeg','.ogg':'audio/ogg','.wav':'audio/wav'})[extension] : EXTENSION_CONTENT_TYPES.get(extension);
  const explicitTypeMismatch =
    !GENERIC_CONTENT_TYPES.has(declaredContentType) && declaredContentType !== sniffedContentType;
  if (!extensionContentType || !sniffedContentType || extensionContentType !== sniffedContentType || explicitTypeMismatch) {
    fail(
      415,
      "invalid_file_type",
      purpose === "artwork"
        ? "The filename, file contents, and reported type do not agree. Export the file as JPEG, PNG, WebP, PDF, DOCX, or Photoshop and try again."
        : "The filename, file contents, and reported type do not agree. Export the file as JPEG, PNG, WebP, or PDF and try again.",
      {
        reason: "file_type_mismatch",
        purpose,
        allowedContentTypes: policy.contentTypes,
        extension,
        declaredContentType: declaredContentType || null,
        sniffedContentType,
      },
    );
  }
  if (!policy.contentTypes.includes(sniffedContentType)) {
    fail(
      415,
      "invalid_file_type",
      `${purpose} does not accept ${sniffedContentType}. Choose ${policy.contentTypes.join(", ")} and try again.`,
      { reason: "purpose_media_type_not_allowed", purpose, detectedContentType: sniffedContentType, allowedContentTypes: policy.contentTypes },
    );
  }
  return sniffedContentType;
}

function sniffSetupAudio(bytes) {
  if (bytes.length >= 12 && bytes.subarray(4,8).toString('ascii') === 'ftyp' && ['M4A ', 'M4B '].includes(bytes.subarray(8,12).toString('ascii'))) return 'audio/mp4';
  if (bytes.length >= 4 && (bytes.subarray(0,3).toString('ascii') === 'ID3' || bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (bytes.length >= 4 && bytes.subarray(0,4).toString('ascii') === 'OggS') return 'audio/ogg';
  if (bytes.length >= 12 && bytes.subarray(0,4).toString('ascii') === 'RIFF' && bytes.subarray(8,12).toString('ascii') === 'WAVE') return 'audio/wav';
  return null;
}

function sniffContentType(bytes) {
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) return inspectDocx(bytes) ? DOCX_CONTENT_TYPE : null;
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "8BPS") return "image/vnd.adobe.photoshop";
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = bytes.subarray(8, 12).toString("ascii").toLowerCase();
    if (["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(brand)) return "image/heic";
  }
  return null;
}

function forbidden() {
  fail(403, "forbidden", "This file belongs to another account or record. Open a file attached to one of your own records.");
}

function hasRole(user, role) {
  return identityHasMembership(user, role);
}

function manilaDate(value = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(value).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// File registry contract. Parent records contain only opaque file IDs; object keys never cross the API boundary.
export function authorizeFileUpload(user, purpose) {
  assertStaffFile(user, null, null, { upload: true, purpose });
  const organization = user?.role === 'client' && user.accountType === 'organization';
  if (!Object.hasOwn(PURPOSE_POLICIES, purpose)) {
    fail(400, "invalid_file_purpose", "Choose a supported file purpose, including rider_verification_document for rider evidence.", {
      allowedPurposes: Object.entries(PURPOSE_POLICIES)
        .filter(([name, candidate]) => name !== 'shop_photo' && (name !== 'organization_logo' || organization)
          && candidate.roles.some(role => hasRole(user, role)))
        .map(([name]) => name),
    });
  }
  if (purpose === 'organization_logo' && !organization) forbidden();
  const policy = PURPOSE_POLICIES[purpose];
  if (!user || !policy.roles.some((role) => hasRole(user, role))) forbidden();
}

/**
 * How much of an upload to read back when looking for its measurements.
 *
 * Sixteen mebibytes from the front. A document states its page tree and its
 * page box near the beginning; the rest of the file is ink. Reading a 100 MB
 * banner in full to learn it is 3x6 feet would spend the upload's whole budget
 * on a field the client can type in four keystrokes.
 */
const INSPECT_BYTES = 16 * 1024 * 1024;

/**
 * Read an artwork upload for the size and page count it already carries.
 *
 * Artwork only. A payment screenshot has a pixel size and no meaning, and a
 * verification document's dimensions are nobody's business.
 *
 * Never throws. Detection is a convenience that fills a field in for the
 * client, so a file it cannot read, or a temporary file that has already gone,
 * costs them one measurement rather than the upload.
 */
export async function readArtworkMeasurements(file, detectedContentType, purpose) {
  if (purpose !== "artwork" || !file?.tempPath) return null;
  let handle;
  try {
    handle = await fs.open(file.tempPath, "r");
    const bytes = Buffer.alloc(Math.min(file.size ?? INSPECT_BYTES, INSPECT_BYTES));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const read = bytes.subarray(0, bytesRead);
    const detected = inspectArtwork(read, detectedContentType);
    if (!detected) return null;
    // The colours the file uses, for comparing with the client's exact
    // colours. Unknown, with the reason, where the file does not say.
    return { ...detected, colors: await readArtworkColors(read, detectedContentType, { complete: bytesRead >= (file.size ?? bytesRead) }) };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function createPendingFile({ fileId, objectKey, user, purpose, file, detectedContentType, detected = null, at }) {
  authorizeFileUpload(user, purpose);
  return {
    fileId,
    objectKey,
    ownerId: user.id,
    purpose,
    originalFilename: file.originalFilename,
    declaredContentType: file.declaredContentType || null,
    detectedContentType,
    size: file.size,
    // Internal: the same picture under two uploads is one payout proof.
    contentSha256: file.sha256 || null,
    state: "pending_upload",
    // What the bytes said about themselves, when they said anything. Advisory:
    // the client may overrule every field of it.
    detected,
    createdAt: at,
    readyAt: null,
    deleteRequestedAt: null,
    deletedAt: null,
    references: [],
  };
}

export function markFileReady(file, at) {
  if (file?.state !== "pending_upload") {
    fail(409, "file_state_conflict", "This file is not waiting for storage. Refresh its status before trying again.");
  }
  file.state = "ready";
  file.readyAt = at;
  if (['artwork', 'mockup'].includes(file.purpose) && file.saveToMyFilesRequestedAt) {
    file.savedAt = file.saveToMyFilesRequestedAt;
    delete file.saveToMyFilesRequestedAt;
  }
  return file;
}

export function markFileDeletePending(file, user, at, { store = {}, reason } = {}) {
  try { assertEarlyFileDeletion(store, file, user, reason, at); }
  catch (error) { throw new AttachmentError(error.status, error.code, error.message); }
  if (file.state === "deleted" || file.state === "delete_pending") return file;
  if (file.state !== "ready") {
    fail(409, "file_state_conflict", "This file is not ready to delete.");
  }
  file.state = "delete_pending";
  file.deleteRequestedAt = at;
  return file;
}

// Deleting rider evidence must never leave a current rider_documents row
// pointing at absent bytes: the rows flip non-current in the same transaction,
// and a pending case whose only current licence evidence disappeared reverts
// to unsubmitted (null submitted_at) intake.
export function invalidateRiderDocumentsForFile(store, file, at) {
  if (file?.purpose !== "rider_verification_document") return [];
  const invalidated = (store.riderDocuments || []).filter(
    (document) => document.fileId === file.fileId && document.isCurrent !== false,
  );
  for (const document of invalidated) {
    document.isCurrent = false;
    document.replacedAt = at;
  }
  for (const riderId of new Set(invalidated.map((document) => document.riderId))) {
    const hasReadyLicense = (store.riderDocuments || []).some(
      (document) => document.riderId === riderId
        && document.kind === "drivers_license"
        && document.isCurrent !== false
        && (store.files || []).some(
          (candidate) => candidate.fileId === document.fileId && candidate.state === "ready",
        ),
    );
    if (hasReadyLicense && !invalidated.some(d => d.riderId === riderId && ['drivers_license_back', 'plate_photo', 'or_cr', 'motorcycle_photo', 'resume'].includes(d.kind))) continue;
    const approvalCase = (store.approvalCases || []).find(
      (candidate) => candidate.userId === riderId && candidate.kind === "rider",
    );
    if (approvalCase?.status === "pending" && approvalCase.submittedAt != null) {
      approvalCase.submittedAt = null;
      if (approvalCase.riderReview) approvalCase.riderReview.status = 'intake';
      approvalCase.updatedAt = at;
    }
  }
  return invalidated;
}

export function markFileDeleted(file, at) {
  if (file?.state !== "delete_pending" && file?.state !== "pending_upload") {
    fail(409, "file_state_conflict", "This file is not pending deletion. Refresh its status and try again.");
  }
  file.state = "deleted";
  file.deletedAt = at;
  file.objectKey = null;
  return file;
}

export function publicFile(file, user = null, settings = null) {
  if (!file) return null;
  if (file.purpose === 'organization_logo' || file.purpose === 'shop_photo') return { fileId: file.fileId, purpose: file.purpose, state: file.state,
    detectedContentType: file.detectedContentType, size: file.size, createdAt: file.createdAt, readyAt: file.readyAt };
  if (file.purpose === CLIENT_SHOP_CHAT_PURPOSE) return { fileId: file.fileId, purpose: file.purpose,
    originalFilename: file.detectedContentType === 'application/pdf' ? 'document.pdf' : 'image.png',
    detectedContentType: file.detectedContentType, size: file.size, state: file.state, createdAt: file.createdAt, readyAt: file.readyAt };
  return {
    fileId: file.fileId,
    ...(publicArtworkPreview(file) ? { preview: publicArtworkPreview(file) } : {}),
    purpose: file.purpose === "fulfilment_proof" && ["client", "rider"].includes(user?.role) ? "order_photo" : file.purpose,
    originalFilename: displayFilename(file.originalFilename),
    declaredContentType: file.declaredContentType,
    detectedContentType: file.detectedContentType,
    size: file.size,
    ownerId: file.ownerId,
    state: file.state,
    createdAt: file.createdAt,
    readyAt: file.readyAt,
    ...(user?.role === 'client' && user.id === file.ownerId && ['artwork', 'mockup'].includes(file.purpose)
      ? { savedAt: file.savedAt ?? null } : {}),
    deleteRequestedAt: file.deleteRequestedAt,
    deletedAt: file.deletedAt,
    references: (file.references || []).filter(ref => ref.type !== "preview_product").map((reference) =>
      ["client", "rider"].includes(user?.role)
        ? { type: reference.type, id: reference.id }
        : { ...reference }),
    // Only present when the file said something about itself, so a client can
    // tell "we read 210 x 297 mm" from "we could not tell".
    ...(file.artworkCheck ? { artworkCheck: { ...file.artworkCheck } } : {}),
    ...(file.purpose === 'artwork' && file.colourAnalyses?.length ? {colourAnalysis:(() => {
      const job = file.colourAnalyses.filter(row => row.request.layout === 'source').at(-1);
      return job ? {status:job.status,version:1,thresholds:job.request.thresholds,completedAt:job.completedAt ?? null,
        ...(job.pages ? {pages:structuredClone(job.pages)} : {}),...(job.error ? {error:job.error} : {})} : null;
    })()} : {}),
    ...(file.detected ? { detected: { ...file.detected,
      ...(file.purpose === 'artwork' && settings?.oneOrderFlow?.enabled ? { printSize: printSize(file.detected) } : {}) } } : {}),
    ...(file.verificationDocumentType ? { verificationDocumentType: file.verificationDocumentType } : {}),
  };
}

export function findFile(store, fileId) {
  return (store.files || []).find((file) => file.fileId === fileId) || null;
}

export function resolveFileTarget(store, purpose, body, user = null) {
  if (purpose.startsWith('cash_')) fail(409, 'cash_attachment_route_required', 'Bind this evidence through its cash route.');
  if (['promotion_logo', 'promotion_image', 'promotion_card_image'].includes(purpose)) fail(409, 'promotion_attachment_route_required', 'Set logo/image/cardImage on the Promotions route.');
  if (purpose === CLIENT_SHOP_CHAT_PURPOSE) fail(409, 'client_shop_chat_attachment_not_attachable', 'Send attachmentFileIds with the chat message.');
  if (["refund_qr", "refund_receipt", "refund_evidence"].includes(purpose)) {
    fail(409, "refund_file_not_attachable", "Bind this file through the refund request routes.");
  }
  if (purpose === "announcement_image") {
    fail(
      400,
      "announcement_image_not_attachable",
      "A broadcast picture is sent with the announcement. It is not attached to an order.",
    );
  }
  if (purpose === "payment_qr") {
    fail(
      400,
      "payment_qr_not_attachable",
      "The payment QR is the platform wallet plate. It is not attached to an order.",
    );
  }
  if(purpose==='supplier_price_list')fail(400,'supplier_price_list_not_attachable','Send price-list file IDs to POST /me/supplier-signup/setup-help.');
  if (purpose === RIDER_PAYOUT_QR_PURPOSE) {
    fail(400, 'rider_payout_qr_not_attachable', 'Save the QR through PATCH /me/rider/payout-account.');
  }
  if (purpose === "supplier_payout_qr") {
    fail(
      400,
      "supplier_payout_qr_not_attachable",
      "A payout QR is saved through PATCH /me/payout-account with its fileId. It is not attached to an order.",
    );
  }
  if (purpose === 'shop_payment_receipt') fail(409,'shop_payment_receipt_route_required','Submit the receipt from Money.');
  if (purpose === "payout_receipt") {
    fail(
      400,
      "payout_receipt_not_attachable",
      "A payout receipt is bound when the share is released: send its fileId as receiptFileId to POST /orders/:id/milestones/:code/release.",
    );
  }
  if (purpose === "tracker_decision") {
    fail(
      400,
      "tracker_decision_not_attachable",
      "A tracker attachment is bound when the decision is saved: send its fileId in attachmentIds to POST /admin/tracker/:repo/:number/decisions.",
    );
  }
  if (purpose === "support_chat_image") {
    fail(
      400,
      "support_chat_image_not_attachable",
      "A chat photo is bound when the message is sent: send its fileId in attachmentFileIds.",
    );
  }
  if (purpose === "delivery_chat_image") {
    fail(
      400,
      "delivery_chat_image_not_attachable",
      "A delivery chat photo is bound when the message is sent: send its fileId in attachmentFileIds to POST /orders/:id/delivery-chat/messages.",
    );
  }
  if (purpose === "pickup_chat_image") {
    fail(
      400,
      "pickup_chat_image_not_attachable",
      "A pick-up chat photo is bound when the message is sent: send its fileId in attachmentFileIds to POST /orders/:id/pickup-chat/messages.",
    );
  }
  if (purpose === 'product_setup') fail(400, 'product_setup_not_attachable', 'Send file IDs through the product setup request.');
  if (purpose === 'shop_photo') fail(400, 'shop_photo_not_attachable', 'Save through the shop photos editor.');
  if (purpose==='shop_team_photo') fail(400,'shop_team_photo_not_attachable','Save this photo through the shop team member route.');
  if (!KINDS.has(purpose)) {
    fail(400, "invalid_file_purpose", "Choose one supported file purpose and try again.");
  }
  const allowedFields = purpose === "rider_verification_document"
    ? ["riderDocumentType", "expiresOn", "description"]
    : purpose === "verification_document"
    ? ["documentType", "replaceFileId"]
    : purpose === "service_image"
    ? ["supplierServiceId"]
    : purpose === "catalog_item_photo"
    ? ["catalogItemId", "sortOrder", "altText", "expectedVersion"]
    : purpose === "supplier_shop_image"
    ? ["slot", "expectedVersion"]
    : purpose === "fulfilment_proof"
      ? ["orderId", "milestoneCode"]
      : ["orderId"];
  const unexpectedField = Object.keys(body || {}).find((field) => !allowedFields.includes(field));
  if (unexpectedField) {
    fail(
      400,
      "unexpected_target_field",
      `Remove \`${unexpectedField}\`. This file purpose accepts only: ${allowedFields.join(", ")}.`,
      { field: unexpectedField, allowedFields },
    );
  }
  if (purpose === "verification_document") {
    const documentType = String(body?.documentType || "");
    if (!VERIFICATION_DOCUMENT_TYPE_SET.has(documentType)) {
      fail(
        400,
        "invalid_verification_document_type",
        "Choose business_permit, valid_id, id_selfie, or sample_work for this verification document.",
        { allowed: VERIFICATION_DOCUMENT_TYPES },
      );
    }
    const record = (store.users || []).find((item) => item.id === user?.id);
    if (!record || !hasRole(record, "supplier")) forbidden();
    const attachedIds = Array.isArray(record.verificationDocumentFileIds)
      ? record.verificationDocumentFileIds
      : [];
    const currentFiles = attachedIds
      .map((fileId) => (store.files || []).find((item) => item.fileId === fileId))
      .filter(Boolean);
    const currentType = (candidate) =>
      candidate.verificationDocumentType ||
      (candidate.references || []).find(
        (reference) => reference.type === "user" && reference.id === record.id,
      )?.documentType;
    const replaceFileId = body?.replaceFileId == null ? null : String(body.replaceFileId);
    let replacedFiles = [];
    if (replaceFileId) {
      const replaced = currentFiles.find((candidate) => candidate.fileId === replaceFileId);
      if (!replaced || currentType(replaced) !== documentType) {
        fail(
          409,
          "verification_document_replacement_mismatch",
          "The selected document is not attached in this verification slot. Refresh the documents and choose the matching file.",
          { replaceFileId, documentType },
        );
      }
      replacedFiles = [replaced];
    } else if (documentType !== "sample_work") {
      replacedFiles = currentFiles.filter((candidate) => currentType(candidate) === documentType);
    }
    return { type: "user", record, documentType, replacedFiles };
  }
  if (purpose === "rider_verification_document") {
    const riderDocumentType = String(body?.riderDocumentType || "");
    if (!RIDER_DOCUMENT_TYPE_SET.has(riderDocumentType)) {
      fail(
        400,
        "invalid_rider_document_type",
        "Choose a supported rider document type.",
        { allowed: RIDER_DOCUMENT_TYPES },
      );
    }
    const record = (store.users || []).find((item) => item.id === user?.id);
    if (!record || !hasRole(record, "rider")) forbidden();
    const approvalCase = (store.approvalCases || []).find(c => c.userId === record.id && c.kind === 'rider');
    if (approvalCase?.status === 'pending' && approvalCase.submittedAt) {
      if (approvalCase.riderReview?.status !== 'needs_reupload'
        || !approvalCase.riderReview.requestedKinds?.includes(riderDocumentType)) {
        fail(409, 'approval_state_conflict', 'Only a document requested for re-upload can be replaced during review.');
      }
    }
    let description;
    if (riderDocumentType === 'motorcycle_photo') {
      if (typeof body.description !== 'string' || !body.description.trim() || body.description.trim().length > 500) {
        fail(400, 'invalid_application', 'Describe the motorcycle in 1 to 500 characters.');
      }
      description = body.description.trim();
    } else if (body.description != null) {
      fail(400, 'unexpected_target_field', 'Only a motorcycle photo accepts a description.');
    }
    const expiresOn = body?.expiresOn == null ? null : String(body.expiresOn);
    if (riderDocumentType === "drivers_license") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresOn || "")) {
        fail(
          400,
          "invalid_application",
          "Send the driver's licence expiry as YYYY-MM-DD.",
          { fields: { expiresOn: "is required in YYYY-MM-DD format" } },
        );
      }
      const parsed = new Date(`${expiresOn}T00:00:00.000Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== expiresOn) {
        fail(400, "invalid_application", "Send a real calendar date for the driver's licence expiry.", {
          fields: { expiresOn: "must be a real calendar date" },
        });
      }
      if (expiresOn <= manilaDate()) {
        fail(409, "document_expired", "Upload a driver's licence with a future expiry date.");
      }
    } else if (expiresOn != null) {
      fail(400, "unexpected_target_field", "Remove `expiresOn`; only a driver's licence accepts an expiry date.", {
        field: "expiresOn",
      });
    }
    const replacedDocuments = (store.riderDocuments || []).filter(
      (document) => document.riderId === record.id
        && document.kind === riderDocumentType
        && document.isCurrent !== false,
    );
    return {
      type: "rider_document",
      record,
      kind: riderDocumentType,
      ...(description ? { description } : {}),
      ...(expiresOn ? { expiresOn } : {}),
      replacedDocuments,
    };
  }
  if (purpose === "service_image") {
    if (!body?.supplierServiceId) {
      fail(400, "attachment_target_required", "Add `supplierServiceId` so GRIDGO knows which service receives this image.", {
        requiredField: "supplierServiceId",
      });
    }
    const record = (store.supplierServices || []).find((item) => item.id === body.supplierServiceId);
    if (!record) fail(404, "service_not_found", "That supplier service no longer exists. Refresh services and try again.");
    return { type: "supplier_service", record };
  }
  if (purpose === "catalog_item_photo") {
    if (!body?.catalogItemId) {
      fail(400, "attachment_target_required", "Add `catalogItemId` so GRIDGO knows which listing receives this sample photo.", {
        requiredField: "catalogItemId",
      });
    }
    const record = (store.catalogItems || []).find((item) => item.id === body.catalogItemId);
    if (!record) fail(404, "catalog_item_not_found", "That catalog item no longer exists. Refresh listings and try again.");
    const sortOrder = body.sortOrder == null ? (store.catalogItemPhotos || []).filter((photo) => photo.catalogItemId === record.id).length : Number(body.sortOrder);
    if (!Number.isSafeInteger(sortOrder) || sortOrder < 0 || sortOrder > 7) {
      fail(400, "invalid_catalog_item", "sortOrder must be an integer from 0 through 7.", { field: "sortOrder" });
    }
    const altText = body.altText == null ? null : String(body.altText);
    if (altText && altText.length > 240) fail(400, "invalid_catalog_item", "altText is too long.", { field: "altText" });
    return { type: "supplier_catalog_item", record, sortOrder, altText, expectedVersion: body.expectedVersion };
  }
  if (purpose === "supplier_shop_image") {
    const slot = String(body?.slot || "");
    if (!["logo", "cover"].includes(slot)) {
      fail(400, "attachment_target_required", "Add `slot` as logo or cover.", { requiredField: "slot" });
    }
    const record = (store.supplierProfiles || []).find((item) => item.userId === user?.id);
    if (!record) fail(404, "supplier_profile_not_found", "Complete supplier enrollment first.");
    return { type: "supplier_shop_media", record, slot, expectedVersion: body.expectedVersion };
  }
  if (!body?.orderId) {
    fail(400, "attachment_target_required", "Add `orderId` so GRIDGO knows which order receives this file.", {
      requiredField: "orderId",
    });
  }
  const record = (store.orders || []).find((item) => item.id === body.orderId);
  if (!record) fail(404, "order_not_found", "That order no longer exists. Refresh orders and try again.");
  if (purpose === "fulfilment_proof") {
    const milestoneCode = String(body?.milestoneCode || "");
    if (!milestoneCode) {
      fail(
        400,
        "attachment_target_required",
        "Add milestoneCode so GRIDGO knows which payout milestone receives this Proof of Fulfilment.",
        { requiredField: "milestoneCode" },
      );
    }
    // Only the stages somebody files a proof for, in the plan this order was
    // committed under. The last share waits on the window, not on a file.
    const milestone = (record.payoutMilestones || []).find((item) => item.code === milestoneCode);
    const allowed = payoutPlanFor(record).stages.filter((stage) => stage.proofBy).map((stage) => stage.code);
    if (!milestone || !allowed.includes(milestoneCode)) {
      fail(
        400,
        "invalid_milestone_code",
        `Choose ${allowed.length > 2
          ? `${allowed.slice(0, -1).join(", ")}, or ${allowed.at(-1)}`
          : allowed.join(" or ")} for this Proof of Fulfilment.`,
        { milestoneCode, allowed },
      );
    }
    return { type: "order", record, milestoneCode };
  }
  return { type: "order", record };
}

export function authorizeFileAttachOwner(user, file) {
  if (isShopStaff(user) && file && file.createdByUserId !== actorUserId(user)) forbidden();
  if (file) assertStaffFile(user, null, null, { upload: true, purpose: file.purpose });
  if (!file) fail(404, "file_not_found", "That file no longer exists. Refresh your uploads and try again.");
  if (!user || file.ownerId !== user.id) forbidden();
  if (['artwork', 'mockup'].includes(file.purpose) && file.savedFileDeletionRequestedAt) {
    fail(409, 'file_not_ready', 'This file is waiting for account-closure deletion. Upload a new copy to use it again.');
  }
  if (file.state !== "ready") {
    fail(409, "file_not_ready", "This upload is not ready to attach. Wait for a successful upload response and try again.", {
      state: file.state,
    });
  }
  if ((file.references || []).length) {
    fail(
      409,
      "file_already_attached",
      "This file is already attached to a GRIDGO record. Upload a new file for a different record.",
    );
  }
  const policy = PURPOSE_POLICIES[file.purpose];
  if (!policy || !policy.contentTypes.includes(file.detectedContentType) || !file.objectKey || file.size <= 0) {
    fail(409, "file_metadata_invalid", "This file record is incomplete or does not match its purpose. Upload the file again.");
  }
}

function hasApprovedWorkRole(user, role, store) {
  if (!hasRole(user, role)) return false;
  const approval = approvalCaseFor(authorizationContextFor(user), role);
  if (role === "rider" && starterWorkActive(store || {}, user.id)) return true;
  if(role === "supplier") {
    if(Array.isArray(store?.userRoleMemberships) && store.approvalCases?.some(c=>c.userId===user.id&&c.kind==='supplier')) return supplierCanWork(store,user.id);
    if(approval?.status==='pending')return (user.accountStatus??'active')==='active';
  }
  return approval ? approval.status === "approved" : user.role === role && user.verificationStatus === "approved";
}

export function authorizeFileAttach(user, file, target, store = null) {
  authorizeFileAttachOwner(user, file);
  const record = target?.record;
  if(record?.groupOrder&&user.role==='client'&&['artwork','mockup'].includes(file.purpose))fail(409,'group_locked','Group files are locked after checkout.');
  if (file.purpose === 'supplier_invoice') {
    const supplierId = store?.supplierInvoices?.find(row => row.orderId === record?.id)?.supplierId || record?.supplierId;
    if (target?.type !== 'order' || !hasApprovedWorkRole(user, 'supplier', store) || supplierId !== user.id) forbidden();
    return;
  }
  if (file.purpose === 'finished_product_photo') {
    if (target?.type !== 'order' || !hasApprovedWorkRole(user, 'supplier', store) || record.supplierId !== user.id) forbidden();
    if (!riderPackingFlow(record) || record.state !== 'production') fail(409, 'finished_product_photo_upload_not_allowed', 'Attach finished, unpacked product photos during production, before submitting them for review.');
    return;
  }
  if (file.purpose === "packing_photo") {
    if (riderPackingFlow(record)) {
      if (target?.type !== 'order' || !hasApprovedWorkRole(user, 'rider') || record.riderId !== user.id) forbidden();
      if (record.state !== 'rider_assigned' || !currentInspection(record)) fail(409, 'unpacked_inspection_required', 'Complete the unpacked item checks before photographing the packed job.');
      if (claimBlocksHandover(store || {}, record) || store?.escalations?.some(row => row.orderId === record.id && row.status === 'open')) fail(409, 'pickup_held', 'Resolve all holds and pickup escalations first.');
      return;
    }
    if (target?.type !== "order" || !hasApprovedWorkRole(user, "supplier", store) || record.supplierId !== user.id) forbidden();
    if (!["production", "supplier_self_qc"].includes(record.state)) {
      fail(409, "packing_photo_upload_not_allowed", "Add the packing photo before marking the package ready for dispatch.");
    }
    return;
  }
  if (file.purpose === "production_photo") {
    if (target?.type !== "order" || !hasApprovedWorkRole(user, "supplier", store) || record.supplierId !== user.id) forbidden();
    if (!["production", "supplier_self_qc"].includes(record.state)) {
      fail(409, "production_photo_upload_not_allowed", "Attach progress photos while the job is in production or being packed.");
    }
    return;
  }
  if (file.purpose === "artwork") {
    if (target?.type !== "order" || !hasRole(user, "client") || record.clientId !== user.id) forbidden();
    return;
  }
  if (file.purpose === "fulfilment_proof") {
    if (target?.type !== "order") forbidden();
    const requiredRole = payoutStageFor(record, target.milestoneCode)?.proofBy;
    if (!requiredRole || !hasApprovedWorkRole(user, requiredRole, store)) forbidden();
    if (requiredRole === "supplier" && record.supplierId !== user.id) forbidden();
    if (requiredRole === "rider" && record.riderId !== user.id) forbidden();
    // A picture the stage already lists never counts against the limit: the
    // retry of a filing whose answer was lost must still succeed.
    const milestone = (record.payoutMilestones || []).find((item) => item.code === target.milestoneCode);
    const files = store?.files || [file];
    if (milestone && !stageListsProof(milestone, file, files)
      && distinctProofIds(milestone.pofFileIds, files).length >= MAX_PROOFS_PER_MILESTONE) {
      fail(409, "proof_limit_reached",
        `This payout milestone already has ${MAX_PROOFS_PER_MILESTONE} proof photos. Ask GRIDGO Team if more evidence is needed.`,
        { milestoneCode: target.milestoneCode, maxProofs: MAX_PROOFS_PER_MILESTONE });
    }
    return;
  }
  if (file.purpose === 'delivery_package_photo') {
    if (target?.type !== 'order' || !hasApprovedWorkRole(user, 'rider') || record.riderId !== user.id) forbidden();
    if (record.fulfillmentMode !== 'delivery' || !['picked_up', 'out_for_delivery'].includes(record.state)
      || record.deliveryEvidence?.recordedAt) fail(409, 'package_photo_upload_not_allowed', 'Attach the package photo during the client delivery handover.');
    return;
  }
  if (file.purpose === "delivery_photo") {
    if (target?.type !== "order" || !hasApprovedWorkRole(user, "rider") || record.riderId !== user.id) forbidden();
    if (!DELIVERY_PHOTO_STATES.has(record.state)) {
      fail(
        409,
        "delivery_photo_upload_not_allowed",
        "Delivery photos can be attached only after a rider is assigned. Open the active delivery and try again.",
        { state: record.state, allowedStates: [...DELIVERY_PHOTO_STATES] },
      );
    }
    return;
  }
  if (file.purpose === 'acknowledgement_signature') {
    if (target?.type !== 'order' || !hasApprovedWorkRole(user, 'rider') || !activeAcknowledgementHandover(record, user)
        || record.acknowledgementSignature) forbidden();
    return;
  }
  if (file.purpose === "handoff_signature") {
    if (target?.type !== "order" || !hasApprovedWorkRole(user, "rider") || record.riderId !== user.id) forbidden();
    if (riderPackingFlow(record) && !currentInspection(record)) fail(409, 'unpacked_inspection_required', 'Complete the unpacked item checks before the shop signs.');
    if (riderPackingFlow(record) && !inspectedPackingPhotos(store, record).length) fail(409, 'packing_photo_required', 'Attach the rider packing photo after inspection before signing.');
    if (!HANDOFF_SIGNATURE_STATES.has(record.state)) {
      fail(
        409,
        "handoff_signature_upload_not_allowed",
        "A handoff signature can be attached only while the rider is at the shop, before the package moves. Refresh the delivery to see its current step.",
        { state: record.state, allowedStates: [...HANDOFF_SIGNATURE_STATES] },
      );
    }
    return;
  }
  if (file.purpose === "service_image") {
    if (target?.type !== "supplier_service" || !hasRole(user, "supplier") || record.supplierId !== user.id) forbidden();
    return;
  }
  if (file.purpose === "catalog_item_photo") {
    if (target?.type !== "supplier_catalog_item" || !hasRole(user, "supplier") || record.supplierId !== user.id) forbidden();
    return;
  }
  if (file.purpose === "supplier_shop_image") {
    if (target?.type !== "supplier_shop_media" || !hasRole(user, "supplier") || record.userId !== user.id) forbidden();
    return;
  }
  if (file.purpose === "verification_document") {
    if (target?.type !== "user" || !hasRole(user, "supplier") || target.record.id !== user.id) forbidden();
    if (!VERIFICATION_DOCUMENT_TYPE_SET.has(target.documentType)) {
      fail(409, "file_metadata_invalid", "This verification document has no valid document type. Upload the file again.");
    }
    return;
  }
  if (file.purpose === "rider_verification_document") {
    if (target?.type !== "rider_document" || !hasRole(user, "rider") || target.record.id !== user.id) forbidden();
    if (['drivers_license', 'drivers_license_back', 'plate_photo', 'motorcycle_photo'].includes(target.kind)
      && !['image/jpeg', 'image/png', 'image/webp'].includes(file.detectedContentType)) {
      fail(400, 'invalid_document_content_type', 'Upload an image for this document.');
    }
    if (!RIDER_DOCUMENT_TYPE_SET.has(target.kind)) {
      fail(409, "file_metadata_invalid", "This rider document has no valid document type. Upload the file again.");
    }
    return;
  }
  fail(409, "file_metadata_invalid", "This file purpose cannot be attached. Upload the file again.");
}

export function attachCatalogItemPhoto(store, file, target, { at }) {
  if (file.purpose !== "catalog_item_photo" || target?.type !== "supplier_catalog_item") {
    fail(409, "file_metadata_invalid", "This upload cannot be attached as a listing photo.");
  }
  if (!Array.isArray(store.catalogItemPhotos)) store.catalogItemPhotos = [];
  const photos = store.catalogItemPhotos.filter((photo) => photo.catalogItemId === target.record.id);
  const existingAtSlot = photos.find((photo) => photo.sortOrder === target.sortOrder);
  if (!existingAtSlot && photos.length >= 8) {
    fail(409, "catalog_photo_limit", "A listing can have at most eight sample photos.");
  }
  startListingReview(store, target.record);
  if (existingAtSlot) {
    const replaced = (store.files || []).find((candidate) => candidate.fileId === existingAtSlot.fileId);
    if (replaced) {
      replaced.references = (replaced.references || []).filter(
        (reference) => !(reference.type === "supplier_catalog_item" && reference.id === target.record.id),
      );
    }
    store.catalogItemPhotos = store.catalogItemPhotos.filter((photo) => photo !== existingAtSlot);
  }
  store.catalogItemPhotos.push({
    catalogItemId: target.record.id,
    fileId: file.fileId,
    sortOrder: target.sortOrder,
    altText: target.altText ?? null,
    createdAt: at,
  });
  if (!Array.isArray(file.references)) file.references = [];
  file.references.push({ type: "supplier_catalog_item", id: target.record.id, field: "photos" });
  target.record.version = (target.record.version || 1) + 1;
  target.record.updatedAt = at;
  retainApprovedPhotos(store, target.record);
  return { photo: store.catalogItemPhotos.find((photo) => photo.fileId === file.fileId), item: target.record };
}

export function attachSupplierShopImage(store, file, target, { at }) {
  if (file.purpose !== "supplier_shop_image" || target?.type !== "supplier_shop_media") {
    fail(409, "file_metadata_invalid", "This upload cannot be attached as a shop image.");
  }
  if (!Array.isArray(store.supplierShopMedia)) store.supplierShopMedia = [];
  const existing = store.supplierShopMedia.find((media) => media.supplierId === target.record.userId && media.slot === target.slot);
  if (existing) {
    const replaced = (store.files || []).find((candidate) => candidate.fileId === existing.fileId);
    if (replaced) {
      replaced.references = (replaced.references || []).filter(
        (reference) => !(reference.type === "supplier_shop_media" && reference.id === target.record.userId && reference.field === target.slot),
      );
    }
    store.supplierShopMedia = store.supplierShopMedia.filter((media) => media !== existing);
  }
  store.supplierShopMedia.push({
    supplierId: target.record.userId,
    slot: target.slot,
    fileId: file.fileId,
    updatedAt: at,
  });
  if (!Array.isArray(file.references)) file.references = [];
  file.references.push({ type: "supplier_shop_media", id: target.record.userId, field: target.slot });
  target.record.version = (target.record.version || 1) + 1;
  target.record.updatedAt = at;
  return { media: store.supplierShopMedia.find((media) => media.fileId === file.fileId), profile: target.record };
}

export function attachFileReference(file, target, store = null) {
  const map = {
    supplier_invoice: "supplierInvoiceFileIds",
    artwork: "artworkFileIds",
    fulfilment_proof: "fulfilmentProofFileIds",
    production_photo: "productionPhotoFileIds",
    finished_product_photo: "finishedProductPhotoFileIds",
    packing_photo: "packingPhotoFileIds",
    delivery_photo: "deliveryPhotoFileIds",
    delivery_package_photo: "deliveryPackagePhotoFileIds",
    handoff_signature: "handoffSignatureFileIds",
    acknowledgement_signature: "acknowledgementSignatureFileIds",
    service_image: "imageFileIds",
    verification_document: "verificationDocumentFileIds",
  };
  const field = map[file.purpose];
  if (!field) fail(409, "file_metadata_invalid", "This file purpose cannot be attached. Upload the file again.");
  if (!Array.isArray(target.record[field])) target.record[field] = [];
  if (file.purpose === "verification_document") {
    for (const replaced of target.replacedFiles || []) {
      target.record[field] = target.record[field].filter((fileId) => fileId !== replaced.fileId);
      replaced.references = (replaced.references || []).filter(
        (reference) => !(reference.type === "user" && reference.id === target.record.id && reference.field === field),
      );
    }
    file.verificationDocumentType = target.documentType;
  }
  const existingReference = (file.references || []).find(
    (reference) => reference.type === target.type && reference.id === target.record.id && reference.field === field,
  );
  if (!target.record[field].includes(file.fileId)) target.record[field].push(file.fileId);
  if (!Array.isArray(file.references)) file.references = [];
  if (!existingReference) {
    file.references.push({
      type: target.type,
      id: target.record.id,
      field,
      ...((['packing_photo', 'handoff_signature'].includes(file.purpose) && riderPackingFlow(target.record)) ? { inspectionId: target.record.pickupChecklist.inspectionId } : {}),
      ...(file.purpose === 'acknowledgement_signature' ? { riderId: file.ownerId, assignedAt: assignmentTime(target.record) } : {}),
      ...(target.milestoneCode ? { milestoneCode: target.milestoneCode } : {}),
      ...(target.documentType ? { documentType: target.documentType } : {}),
    });
  }
  if (file.purpose === "fulfilment_proof") {
    const milestone = (target.record.payoutMilestones || []).find((item) => item.code === target.milestoneCode);
    if (!milestone) fail(409, "milestone_not_found", "That payout milestone no longer exists. Refresh the order and try again.");
    // A second upload of a picture the stage already lists is still attached
    // to the order, but the stage keeps listing the picture once.
    const files = store?.files || [file];
    addStageProof(milestone, file.fileId, files);
    if (milestone.status === "pending_pof") milestone.status = "pof_attached";
    if (target.milestoneCode === "delivered") {
      const retention = (target.record.payoutMilestones || []).find((item) => item.code === "retention");
      if (retention) {
        addStageProof(retention, file.fileId, files);
        if (retention.status === "pending_pof") retention.status = "pof_attached";
      }
    }
  }
  return field;
}

export function attachRiderDocument(store, file, target, { documentId, at }) {
  if (file.purpose !== "rider_verification_document" || target?.type !== "rider_document") {
    fail(409, "file_metadata_invalid", "This upload cannot be attached as a rider document.");
  }
  if (!Array.isArray(store.riderDocuments)) store.riderDocuments = [];
  for (const replaced of target.replacedDocuments || []) {
    replaced.isCurrent = false;
    replaced.replacedAt = at;
  }
  const document = {
    id: documentId,
    riderId: target.record.id,
    kind: target.kind,
    fileId: file.fileId,
    ...(target.expiresOn ? { expiresOn: target.expiresOn } : {}),
    ...(target.description ? { description: target.description } : {}),
    isCurrent: true,
    uploadedAt: at,
  };
  store.riderDocuments.push(document);
  if (!Array.isArray(file.references)) file.references = [];
  file.references.push({ type: "rider_document", id: document.id, field: "fileId" });
  const approvalCase = (store.approvalCases || []).find(
    (candidate) => candidate.userId === target.record.id && candidate.kind === "rider",
  );
  if (approvalCase?.status === 'pending' && approvalCase.riderReview?.status === 'needs_reupload') {
    approvalCase.version += 1;
    approvalCase.updatedAt = at;
  }
  return { document, approvalCase: approvalCase || null };
}

function canReadReference(user, store, reference, file) {
  if (reference.type === "supplier_payout_account") {
    return hasRole(user, "supplier") && reference.id === user.id;
  }
  if (reference.type === "supplier_catalog_item") {
    const item = (store.catalogItems || []).find((candidate) => candidate.id === reference.id);
    if (!item) return false;
    if (hasRole(user, "supplier") && item.supplierId === user.id) return true;
    return Boolean(publicCatalogMediaFile(store, file.fileId));
  }
  if (reference.type === "supplier_shop_media") {
    if (hasRole(user, "supplier") && reference.id === user.id) return true;
    return !store.supplierProfiles?.some(p=>p.userId===reference.id&&p.homePrinter)&&Boolean(publicSupplierShop(store, reference.id));
  }
  if (reference.type === "supplier_service") {
    const service = (store.supplierServices || []).find((item) => item.id === reference.id);
    if (!service) return false;
    if (service.state === "live") return true;
    return user.role === "supplier" && service.supplierId === user.id;
  }
  const order = (store.orders || []).find((item) => item.id === reference.id);
  if (!order) return false;
  if(order.groupOrder&&user.role==='client'&&['artwork','mockup'].includes(file.purpose))return canReadOrderArtwork(user,store,order,file.fileId,file.purpose,file);
  const relatedJob = (store.orderJobs || []).some(
    (job) => job.orderId === order.id
      && ((user.role === "supplier" && job.supplierId === user.id)
        || (user.role === "rider" && job.riderId === user.id)),
  );
  return (
    (user.role === "client" && order.clientId === user.id) ||
    (user.role === "supplier" && order.supplierId === user.id) ||
    (user.role === "rider" && order.riderId === user.id) ||
    relatedJob
  );
}

// A known file ID must not bypass a private product or Ask queue. Ordinary
// listing photos and order artwork retain their independent access paths.
export async function authorizeDirectFileRead(database, user, store, file) {
  authorizeFileRead(user, store, file);
  const refs = file.references || [];
  const staff = ['ops_admin', 'super_admin'].includes(user.role);
  if (refs.some(ref => ref.type === 'preview_product')) {
    const shop = store.users.find(row => row.id === file.ownerId);
    if (!shop || !sameReviewData(shop, user)) forbidden();
    if (!refs.some(ref => ref.type === 'supplier_catalog_item')) {
      const own = user.role === 'supplier' && file.ownerId === user.id && !isShopStaff(user);
      if (!own && !staff) forbidden();
      const actor = {id: actorUserId(user), actorPinStaffId: user.actorPinStaffId};
      if (!await designPreview(database, actor, user.role)
          || !await previewShopEligible(database, file.ownerId, user)) forbidden();
    }
  }
  const visible = await fileWithVisibleQuoteReferences(database, user, file);
  if (staff && file.ownerId !== user.id && refs.some(ref => ref.type === 'quote_request')
      && !visible.references.some(ref => ref.type === 'quote_request' || ref.type === 'order')) forbidden();
  return visible;
}

// Reads and mutations authorize the file separately. Filter only the response
// copy, so saving an upload never drops the references used for retention.
export async function fileWithVisibleQuoteReferences(database, user, file) {
  const refs = file.references || [];
  const quotes = refs.filter(ref => ref.type === 'quote_request');
  if (!quotes.length) return file;
  const viewer = file.ownerId === user.id || ['ops_admin', 'super_admin'].includes(user.role);
  const allowed = viewer ? await visibleQuoteIds(database, user, quotes.map(ref => ref.id)) : new Set();
  return {...file, references: refs.filter(ref => ref.type !== 'quote_request' || allowed.has(ref.id))};
}

export function authorizeFileRead(user, store, file) {
  assertStaffFile(user, store, file);
  if (!file || file.state !== "ready") {
    fail(404, "file_not_found", "That ready file no longer exists. Refresh the record and try again.");
  }
  if (!user) forbidden();
  // These bytes require the current preview and album or review authorization.
  if (file.purpose === 'shop_photo') forbidden();
  const riderReceipt = file.purpose === 'payout_receipt'
    ? (file.references || []).find(ref => ref.type === 'rider_payout' && ref.field === 'receipt') : null;
  if (riderReceipt || file.purpose === RIDER_PAYOUT_QR_PURPOSE) {
    if (hasRole(user, 'rider') && user.id === (riderReceipt?.riderId ?? file.ownerId)) return;
    if (['ops_admin', 'super_admin'].includes(user.role) && hasRole(user, user.role)) return;
    forbidden();
  }
  if (file.purpose === 'product_setup') {
    if (file.ownerId === user.id || ['ops_admin', 'super_admin'].some(role => identityHasMembership(user, role))) return;
    forbidden();
  }
  if (file.purpose === 'organization_logo') {
    if (['ops_admin', 'super_admin'].some(role => hasRole(user, role)) || file.ownerId === user.id) return;
    if (logoFor(store, file.ownerId) === file.fileId
        && (file.references || []).some(ref => ref.field === 'organizationLogo' && ref.approved)
        && (hasRole(user, 'client') || hasRole(user, 'staff'))) return;
    forbidden();
  }
  if (file.purpose==='shop_team_photo') {
    if(user.role==='supplier' && teamPhotoReadable(store,file,user,user.id))return;
    forbidden();
  }
  if (file.purpose.startsWith('cash_')) {
    if (['ops_admin','super_admin'].includes(user.role) || file.ownerId===user.id) return;
    if (file.purpose==='cash_remedy_receipt' && user.role==='client' && (file.references||[]).some(r=>r.type==='cash' && r.clientId===user.id)) return;
    if (['cash_reprint_receipt','cash_shop_receipt','cash_shop_return'].includes(file.purpose) && hasApprovedWorkRole(user,'supplier',store) && (file.references||[]).some(r=>r.type==='cash' && r.supplierId===user.id)) return;
    forbidden();
  }
  if (['promotion_logo', 'promotion_image', 'promotion_card_image'].includes(file.purpose)) {
    if (['client', 'ops_admin', 'super_admin'].some(role => hasRole(user, role))) return;
    forbidden();
  }
  // Tracker evidence is the Super Admin's alone; Operations never reads it.
  if (file.purpose === "tracker_decision") {
    if (hasRole(user, "super_admin")) return;
    forbidden();
  }
  if (file.purpose === CLIENT_SHOP_CHAT_PURPOSE) {
    const sent = (file.references || []).filter(ref => ref.type === 'client_shop_chat_message');
    if (!sent.length && file.ownerId === user.id) return;
    if (sent.some(ref => canReadClientShopChatFile(user, store, ref))) return;
    forbidden();
  }
  if (file.purpose === "support_chat_image") {
    if (file.ownerId === user.id) return;
    // The reference snapshots the thread parties when the message is sent.
    // Staff-pair photos follow the same privacy boundary as their conversation.
    const onThread = (file.references || []).some((reference) => (
      reference.type === "support_chat_message"
      && reference.partyUserId && reference.partyRole
      && canViewThread(user, reference)
    ));
    if (onThread) return;
    forbidden();
  }
  // Sent photos follow the delivery conversation: its two parties, while it
  // can be read. That holds for the sender too. Unsent uploads are the owner's.
  if (file.purpose === "delivery_chat_image") {
    const sent = (file.references || []).filter((reference) => reference.type === "delivery_chat_message");
    if (!sent.length && file.ownerId === user.id) return;
    if (sent.some((reference) => canReadDeliveryChatPhoto(user, store, reference))) return;
    forbidden();
  }
  if (file.purpose === "pickup_chat_image") {
    const sent = (file.references || []).filter((reference) => reference.type === "pickup_chat_message");
    if (!sent.length && file.ownerId === user.id) return;
    if (sent.some((reference) => canReadPickupChatPhoto(user, store, reference))) return;
    forbidden();
  }
  if (file.purpose === 'acknowledgement_signature') {
    if ((file.references || []).some(ref => ref.type === 'order' && store.orders.some(order => order.id === ref.id
      && ((['ops_admin', 'super_admin'].includes(user.role) || user.role === 'client' && order.clientId === user.id)
          && order.acknowledgementSignature?.fileId === file.fileId
        || hasApprovedWorkRole(user, 'rider') && file.ownerId === user.id && activeAcknowledgementHandover(order, user))))) return;
    if (!(file.references || []).length && file.ownerId === user.id && hasApprovedWorkRole(user, 'rider')) return;
    forbidden();
  }
  if (file.purpose === 'delivery_package_photo') {
    if (hasApprovedWorkRole(user, 'rider') && file.ownerId === user.id) return;
    if ((file.references || []).some(ref => ref.type === 'order' && store.orders.some(order => order.id === ref.id
      && deliveryPackagePhotoId(store, order) === file.fileId
      && (['ops_admin', 'super_admin'].includes(user.role) || user.role === 'client' && order.clientId === user.id)))) return;
    forbidden();
  }
  if (["ops_admin", "super_admin"].includes(user.role)) return;
  if (["approval_signature", "approval_sample_photo"].includes(file.purpose)) {
    const refs = (file.references || []).filter(ref => ref.type === 'order');
    if (!refs.length && user.role === 'client' && file.ownerId === user.id) return;
    if (refs.some(ref => canReadApprovalProof(store, store.orders.find(order => order.id === ref.id), user)
      && (user.role !== 'supplier' || hasApprovedWorkRole(user, 'supplier', store)))) return;
    forbidden();
  }
  if (file.purpose === "client_verification_document") forbidden();
  if (file.purpose === "packing_photo" && !["client", "supplier"].includes(user.role)
    && !(user.role === 'rider' && ((file.ownerId === user.id && !(file.references || []).length)
      || (file.references || []).some(ref => ref.type === 'order'
        && store.orders.some(order => order.id === ref.id && riderPackingFlow(order) && order.riderId === user.id))))) forbidden();
  if (["refund_qr", "refund_receipt", "refund_evidence"].includes(file.purpose)) {
    if (user.role === "client" && ((file.purpose !== "refund_receipt" && file.ownerId === user.id)
      || (file.references || []).some((ref) => ref.type === "refund_request"
        && (store.refundRequests || []).some((row) => row.id === ref.id && row.clientId === user.id)))) return;
    forbidden();
  }
  if (file.purpose === 'supplier_invoice') {
    if (hasApprovedWorkRole(user, 'supplier', store) && file.ownerId === user.id) return;
    forbidden();
  }
  if (file.purpose === 'shop_payment_receipt') {
    if(user.role==='supplier'&&file.ownerId===user.id&&!['staff','manager'].includes(user.shopRole))return;
    forbidden();
  }
  if (file.purpose === "payment_proof") {
    if (file.ownerId === user.id) return;
    forbidden();
  }
  if (file.purpose === "verification_document" || file.purpose === "supplier_payout_qr" || file.purpose==='supplier_price_list') {
    if (hasRole(user, "supplier") && file.ownerId === user.id) return;
    forbidden();
  }
  if (file.purpose === "rider_verification_document") {
    if (hasRole(user, "rider") && file.ownerId === user.id) return;
    forbidden();
  }
  // The wallet receipt that paid a shop: Operations and that shop only. A
  // client may read the order's other files, never the money behind it.
  if (file.purpose === "payout_receipt") {
    if (
      user.role === "supplier"
      && hasApprovedWorkRole(user, "supplier", store)
      && (file.references || []).some((reference) => canReadReference(user, store, reference, file))
    ) return;
    forbidden();
  }
  // A signature is a person's handwriting. The shop that gave it, the rider
  // who took it and Operations may read it back; the client never needs to.
  if (file.purpose === "handoff_signature" && user.role === "client") forbidden();
  if (["supplier", "rider"].includes(user.role)
      && (file.references || []).some((reference) => reference.type === "order")
      && !hasApprovedWorkRole(user, user.role, store)) forbidden();
  if (["supplier", "rider"].includes(user.role) && ["artwork", "mockup"].includes(file.purpose)
      && (file.references || []).some((reference) => reference.type === "order")) {
    if (file.references.some((reference) => reference.type === "order"
        && canReadOrderArtwork(user, store, (store.orders || []).find((order) => order.id === reference.id),
          file.fileId, file.purpose, file))) return;
    forbidden();
  }
  if (file.ownerId === user.id) return;
  if ((file.references || []).some((reference) => canReadReference(user, store, reference, file))) return;
  forbidden();
}
