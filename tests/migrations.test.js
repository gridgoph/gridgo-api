import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runner } from "node-pg-migrate";
import pg from "pg";

const DATABASE_URL = process.env.DATABASE_URL;
const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
let schemaSequence = 0;

function migrationOptions(schema, direction, count, client) {
  return {
    dbClient: client,
    dir: MIGRATIONS_DIR,
    direction,
    count,
    schema,
    migrationsSchema: schema,
    migrationsTable: "pgmigrations",
    noLock: true,
    log: () => {},
  };
}

async function withMigrationSchema(t, fn) {
  const schema = `gridgo_migration_${process.pid}_${schemaSequence++}`;
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  await client.query(`CREATE SCHEMA "${schema}"`);
  await client.query(`SET search_path TO "${schema}"`);
  t.after(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });
  await fn({ schema, client });
}

// Legal history is deliberately forward-only. Exercise the historical rollback
// chain only up to the last migration preceding that boundary.
const HISTORICAL_ROLLBACK_TIMESTAMP = 1791975600000;

test("fresh PostgreSQL orders operating hours after legal evidence and preserves both rollback guards", { skip: !DATABASE_URL }, async (t) => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, "up", 1791975800000, client), timestamp: true });
    const tables = new Set((await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1", [schema],
    )).rows.map((row) => row.table_name));
    for (const table of ["legal_documents", "legal_versions", "legal_acceptances", "privacy_requests"]) {
      assert.ok(tables.has(table), `${table} should exist after up`);
    }
    assert.deepEqual((await client.query("SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 5")).rows.map(row => row.name), [
      "1791975800000_operating_hours",
      "1791975700000_legal_privacy",
      "1791975600000_gridgo_vouchers",
      "1791972000000_order_calls",
      "1791968400000_pickup_chat",
    ]);
    await client.query(`
      INSERT INTO users (id, clerk_user_id, email, name, role, account_type, created_at, position)
        VALUES ('clock_client', 'clerk_clock_client', 'clock@test.invalid', 'Client', 'client', 'individual', now(), 0);
      INSERT INTO orders (id, client_id, state, created_at, updated_at, position, data)
        VALUES ('clock_order', 'clock_client', 'draft', now(), now(), 0, '{"operatingClock":{"version":1}}');
    `);
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /Operating-clock orders exist/);
    await client.query("ROLLBACK");
    await client.query("UPDATE orders SET data = data - 'operatingClock' WHERE id = 'clock_order'");
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1")).rows[0].name,
      "1791975700000_legal_privacy");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /legal evidence must be retained/);
  });
});

test("historical PostgreSQL migrations through onboarding, enrollment, and money additions reverse in order", { skip: !DATABASE_URL }, async (t) => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, "up", HISTORICAL_ROLLBACK_TIMESTAMP, client), timestamp: true });

    const tables = new Set((await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
      [schema],
    )).rows.map((row) => row.table_name));
    for (const table of [
      "account_deletion_requests", "release_announcements", "staff_roles", "staff_profiles", "staff_invites", "hub_handouts",
      "user_role_memberships", "client_profiles", "supplier_profiles", "rider_profiles",
      "approval_cases", "approval_case_events", "rider_documents", "supplier_payment_terms",
      "organization_accounts", "organization_email_challenges",
      "order_payment_allocations", "platform_revenue_adjustments",
      "client_match_selections", "client_match_preferences", "client_saved_addresses", "client_carts", "client_cart_lines",
      "order_jobs", "order_invoices", "order_baskets", "order_basket_groups", "support_admins", "support_tickets",
      "support_chat_threads", "support_chat_messages", "support_chat_reads",
      "delivery_chat_messages", "delivery_chat_reads", "pickup_chat_messages", "pickup_chat_reads",
      "order_calls", "order_call_signals",
      "supplier_payout_accounts", "device_token_checks", "tracker_decisions", "season_windows", "production_lapses",
      "refund_requests", "refund_settlements", "refund_supplier_payouts", "refund_attempts", "refund_payments", "refund_events", "refund_commands",
    ]) assert.equal(tables.has(table), true, `${table} should exist after up`);

    const legacyColumns = new Set((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'users'",
      [schema],
    )).rows.map((row) => row.column_name));
    for (const column of ["role", "account_type", "org_name", "verification_status", "shop_lat", "shop_lng", "shop_label", "version"]) {
      assert.equal(legacyColumns.has(column), true, `${column} compatibility projection should remain`);
    }

    assert.deepEqual(
      (await client.query("SELECT name FROM pgmigrations ORDER BY id")).rows.map((row) => row.name),
      [
        "1786816800000_initial_schema",
        "1786843800000_role_memberships_and_approvals",
        "1786870800000_service_fee_money_model",
        "1786874400000_enrollment_legacy_supplier_shop",
        "1786878000000_supplier_catalog_listings",
        "1786881600000_catalog_prep_steps_and_link_formats",
        "1786885200000_rider_profile_version",
        "1786888800000_catalog_item_search",
        "1786892400000_accepted_file_formats_webp",
        "1786896000000_client_order_match",
        "1786899600000_order_match_payment_plan",
        "1786903200000_client_account_profile_version",
  "1786906800000_match_deadline_schedule_reviews",
  "1786910400000_order_lifecycle_one_shop",
  "1786914000000_pickup_is_not_part_of_the_commitment",
  "1786917600000_catalogue_pricing_shapes",
    "1786921200000_a_client_can_state_a_measurement",
    "1786924800000_package_qty_belongs_to_one_unit",
    "1786928400000_starters_speak_every_pricing_unit",
    "1786932000000_a_starter_can_offer_a_multiplier",
    "1786935600000_starter_ordering_can_be_reshuffled",
    "1786939200000_retire_the_supplier_proof_loop",
    "1786942800000_an_order_line_remembers_any_unit",
    "1786946400000_line_math_understands_measured_units",
    "1786950000000_a_collected_order_waits_on_our_shelf",
    "1786953600000_a_shop_is_paid_across_four_stages",
    "1786955400000_public_support_tickets",
    "1786957200000_tarpaulin_printer_max_width",
    "1786959000000_notification_push_outbox",
    "1786960800000_a_shop_says_where_it_wants_to_be_paid",
        "1786964400000_authenticated_support_chat",
        "1786968000000_support_chat_history",
        "1786975200000_listing_production_window",
        "1786978800000_rider_delivery_commission",
        "1786982400000_public_issue_reports",
        "1786986000000_device_token_checks",
        "1786989600000_super_admin_tracker_decisions",
        "1786993200000_issue_report_tracker_link",
        "1786996800000_balance_not_required",
        "1787000400000_escrow_payout_plan",
        "1787004000000_an_account_can_be_suspended_or_removed",
        "1787007600000_artwork_links",
        "1787011200000_artwork_link_provider_formats",
        "1790553600000_client_refunds",
        "1790812800000_delivery_distance_zones",
        "1790899200000_match_selection_tokens",
        "1790985600000_out_of_zone_delivery_price",
        "1791072000000_season_windows",
        "1791075600000_production_penalties",
        "1791158400000_retire_development_shops",
        "1791244800000_shop_recovery_penalty_ownership",
        "1791248400000_hub_pickup_request",
        "1791252000000_multi_shop_baskets",
        "1791255600000_order_reschedule_request",
        "1791331200000_catalog_listing_suspension",
        "1791417600000_listing_reviews",
      "1791504000000_organization_discount",
      "1791590400000_organization_accounts",
        "1791676800000_staff_hub_handovers",
      "1791763200000_per_line_deadlines",
      "1791849600000_release_announcements",
      "1791936000000_production_days",
        "1791939600000_support_chat_staff_people",
        "1791943200000_support_chat_images",
        "1791946800000_account_deletion_requests",
        "1791950400000_delivery_chat",
        "1791954000000_document_page_ranges",
        "1791957600000_delivery_chat_images",
        "1791961200000_order_qa_checklist",
        "1791964800000_docx_artwork",
        "1791968400000_pickup_chat",
        "1791972000000_order_calls",
        "1791975600000_gridgo_vouchers",
      ],
    );

    await client.query(`
      INSERT INTO support_tickets (name, email, subject, message)
      VALUES ('Ana', 'ana@example.com', 'Late delivery', 'Still waiting.')
    `);
    await assert.rejects(
      client.query(`
        INSERT INTO support_tickets (name, email, subject, message, status)
        VALUES ('Ana', 'ana@example.com', 'Hi', 'x', 'pending')
      `),
      (error) => error.code === "23514",
    );
    await client.query(`
      INSERT INTO users
        (id, clerk_user_id, email, name, role, account_type,
         shop_lat, shop_lng, shop_label, created_at, position, data)
      VALUES
        ('multi_role_shop', 'clerk_multi_role_shop', 'multi-role-shop@test.invalid',
         'Multi Role Shop', 'client', 'individual', 7.0731, 125.6128,
         'Bajada, Davao City', now(), 0, '{}')
    `);
    assert.equal(
      (await client.query("SELECT account_status, account_status_reason FROM users WHERE id = 'multi_role_shop'")).rows[0].account_status,
      "active",
    );
    assert.equal(
      (await client.query("SELECT account_status_reason FROM users WHERE id = 'multi_role_shop'")).rows[0].account_status_reason,
      null,
    );
    await assert.rejects(
      client.query(`
        INSERT INTO users
          (id, clerk_user_id, email, name, role, account_type, org_name,
           created_at, position, data)
        VALUES
          ('blank_org', 'clerk_blank_org', 'blank-org@test.invalid', 'Blank Org',
           'client', 'business', '   ', now(), 1, '{}')
      `),
      (error) => error.code === "23514" && error.constraint === "users_org_name_check",
    );

    const searchColumns = new Set((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'supplier_catalog_items'",
      [schema],
    )).rows.map((row) => row.column_name));
    assert.equal(searchColumns.has("search_text"), true);
    assert.equal(searchColumns.has("search_tsv"), true);
    assert.equal((await client.query("SELECT code FROM accepted_file_formats WHERE code = 'webp'")).rows.length, 1);

    const supplierProfileColumns = new Set((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'supplier_profiles'",
      [schema],
    )).rows.map((row) => row.column_name));
    assert.equal(supplierProfileColumns.has("is_closed"), true);
    const orderLineColumns = new Set((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'order_line_items'",
      [schema],
    )).rows.map((row) => row.column_name));
    for (const column of ["job_id", "artwork_file_id", "mockup_file_id", "dropoff_lat", "dropoff_lng", "dropoff_label"]) {
      assert.equal(orderLineColumns.has(column), true, `${column} should exist on order_line_items`);
    }

    await assert.rejects(
      client.query(`
        INSERT INTO client_match_preferences (client_id, ranking, version, updated_at)
        VALUES ('multi_role_shop', ARRAY['quality','quality','distance'], 1, now())
      `),
      (error) => error.code === "23514" && error.constraint === "client_match_preferences_ranking_check",
    );
  // Cost is the fourth factor now, so the old three-factor ranking is no
  // longer a valid one to save.
  await assert.rejects(
    client.query(`
      INSERT INTO client_match_preferences (client_id, ranking, version, updated_at)
      VALUES ('multi_role_shop', ARRAY['quality','speed','distance'], 1, now())
    `),
    (error) => error.code === "23514" && error.constraint === "client_match_preferences_ranking_check",
  );
  assert.equal(supplierProfileColumns.has("schedule"), true);
  assert.notEqual((await client.query("SELECT to_regclass('shop_reviews') AS t")).rows[0].t, null);
  const orderDateColumns = new Set((await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'orders'",
    [schema],
  )).rows.map((row) => row.column_name));
  for (const column of ["ready_by", "ready_at"]) {
    assert.equal(orderDateColumns.has(column), true, `${column} should exist on orders`);
  }

  // A client can state how big the thing is. Without these a listing priced by
  // the square foot reaches the pricer with no area and refuses the basket.
  const cartLineColumns = new Set((await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'client_cart_lines'",
    [schema],
  )).rows.map((row) => row.column_name));
  for (const column of ["measure_pages", "measure_width_milli", "measure_height_milli", "measure_length_milli"]) {
    assert.equal(cartLineColumns.has(column), true, `${column} should exist on client_cart_lines`);
  }
  // The supplier print-proof loop and the per-job QA checklist belong to the
  // retired order model. Nothing reads or writes either, and carrying them
  // cost every mutation two collections nothing consumed.
  for (const table of ["proofs", "job_qa_checklist"]) {
    assert.equal(
      (await client.query("SELECT to_regclass($1) AS t", [`${schema}.${table}`])).rows[0].t,
      null,
      `${table} should be gone`,
    );
  }

  // A listing priced by the square foot has no package quantity and is not
  // per_unit, which the original two-unit rule refused outright.
  const packageChecks = (await client.query(
    `SELECT c.conname FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND c.conname IN ('supplier_catalog_items_check', 'supplier_catalog_items_package_qty_check')
      ORDER BY c.conname`, [schema],
  )).rows.map((row) => row.conname);
  assert.deepEqual(packageChecks, ["supplier_catalog_items_package_qty_check"]);

  // Width and height are one measurement. A line with a width and no height
  // has no area and would be priced as though it did.
  await assert.rejects(
    client.query(`
      INSERT INTO client_cart_lines
        (id, cart_id, supplier_id, catalog_item_id, option_ids, quantity, structured_spec,
         measure_width_milli, sort_order, created_at, updated_at)
      VALUES ('cline_half', 'cart_x', 'shop_x', 'item_x', ARRAY[]::text[], 1, '{}', 1000, 0, now(), now())
    `),
    (error) => error.code === "23514" || error.code === "23503",
    "a width with no height should be refused",
  );

    await client.query(`
      INSERT INTO orders
        (id, client_id, state, payment_plan, supplier_downpayment_rate_bps,
         money_model_version, payout_hold, created_at, updated_at, position, data)
      VALUES
        ('order_match_plan', 'multi_role_shop', 'needs_qa', 'order_match_qr_75_25', 7500,
         3, false, now(), now(), 0, '{}')
    `);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");

    // A 100 percent checkout keeps its balance installment at zero, not required.
    await client.query(`
      INSERT INTO order_payments (order_id, code, amount_minor, method, status, position, data)
      VALUES ('order_match_plan', 'initial', 35500, 'qr_manual', 'confirmed', 0, '{}'),
             ('order_match_plan', 'final_online', 0, 'qr_manual', 'not_required', 1, '{}')
    `);
    await assert.rejects(
      client.query(`UPDATE order_payments SET status = 'waived' WHERE order_id = 'order_match_plan' AND code = 'final_online'`),
      /order_payments_status_check/,
    );

    // An issue report can be tracked on a GitHub tracker issue, named only by a gridgoph issue URL.
    const tracked = (await client.query(`
      INSERT INTO issue_reports (issue, status, tracker_issue_url)
      VALUES ('Linked', 'tracked', 'https://github.com/gridgoph/gridgo-api/issues/7') RETURNING id
    `)).rows[0].id;
    await assert.rejects(
      client.query(`INSERT INTO issue_reports (issue, tracker_issue_url) VALUES ('Bad link', 'https://github.com/other/gridgo-api/issues/7')`),
      /issue_reports_tracker_issue_url_check/,
    );
    await assert.rejects(
      client.query(`INSERT INTO issue_reports (issue, status) VALUES ('Bad status', 'open')`),
      /issue_reports_status_check/,
    );

    // The personal-profile rule is never dropped: a pending application lives on
    // its approval case, so nothing needs business fields on a personal row.
    assert.equal((await client.query(
      `SELECT 1 FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1 AND t.relname = 'client_profiles' AND c.conname = 'client_profiles_check'`,
      [schema],
    )).rowCount, 1);

    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='delivery_chat_messages' AND column_name='attachment_file_ids'`, [schema])).rowCount, 1);

    // Empty installations can reverse; campaign history must never be discarded.
    await client.query(`INSERT INTO voucher_campaigns
      (id, name, code, mode, status, value_minor, total_limit, per_account_limit, validity_days, created_at, updated_at)
      VALUES ('rollback_guard', 'Rollback guard', 'ROLLBACK', 'assigned', 'draft', 1500, 1, 1, 7, now(), now())`);
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /Vouchers require a forward migration/);
    await client.query("ROLLBACK");
    await client.query("DELETE FROM voucher_campaigns WHERE id='rollback_guard'");
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('voucher_campaigns') AS t")).rows[0].t, null);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('order_calls') AS t")).rows[0].t, null);
    assert.equal((await client.query("SELECT to_regclass('order_call_signals') AS t")).rows[0].t, null);


    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='pickup_chat_messages' AND column_name='attachment_file_ids'`, [schema])).rowCount, 1);
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('pickup_chat_messages') AS t")).rows[0].t, null);
    assert.equal((await client.query("SELECT to_regclass('pickup_chat_reads') AS t")).rows[0].t, null);

    assert.deepEqual((await client.query("SELECT extensions, mime_types FROM accepted_file_formats WHERE code='docx'")).rows[0], {
      extensions: ['docx'], mime_types: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    });
    await client.query(`INSERT INTO files
      (file_id, owner_id, purpose, original_filename, declared_content_type, detected_content_type,
        size_bytes, state, object_key, created_at, position)
      VALUES ('docx_guard', 'multi_role_shop', 'artwork', 'print.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        100, 'ready', 'docx-guard', now(), 0)`);
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /DOCX uploads exist/);
    await client.query("ROLLBACK");
    await client.query("DELETE FROM files WHERE file_id='docx_guard'");
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT 1 FROM accepted_file_formats WHERE code='docx'")).rowCount, 0);

    const checklistConstraint = async () => (await client.query(`SELECT 1 FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = $1 AND c.conname = 'orders_qa_checklist_check'`, [schema])).rowCount;
    assert.equal(await checklistConstraint(), 1);
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal(await checklistConstraint(), 0);

    // Reverse photos on delivery messages without removing document selections.
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='delivery_chat_messages' AND column_name='attachment_file_ids'`, [schema])).rowCount, 0);
    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name IN ('client_cart_lines', 'order_line_items') AND column_name='document_pages'`, [schema])).rowCount, 2);

    // Reverse the additive document selection snapshot before earlier migrations.
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='client_cart_lines' AND column_name='document_pages'`, [schema])).rowCount, 0);

    // Reverse client-rider delivery messages.
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('delivery_chat_messages') AS t")).rows[0].t, null);
    assert.equal((await client.query("SELECT to_regclass('delivery_chat_reads') AS t")).rows[0].t, null);

    // Reverse chat photos on support messages.
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('account_deletion_requests') AS table_name")).rows[0].table_name, null);
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='support_chat_messages' AND column_name='attachment_file_ids'`, [schema])).rowCount, 0);

    // Reverse staff people-search / desk-to-desk threads.
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='support_chat_threads' AND column_name='staff_peer_user_id'`, [schema])).rowCount, 0);
    // Product-date columns are additive and a mixed-date parent is nullable.
    for (const table of ['client_cart_lines', 'order_jobs', 'order_baskets']) {
      const column = (await client.query("SELECT is_nullable FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name='deadline'", [schema, table])).rows[0];
      assert.equal(column.is_nullable, 'YES');
    }
    // Only an unused production-day schema can be reversed.
    await runner(migrationOptions(schema, "down", 1, client));
    await client.query("INSERT INTO release_announcements(app,version,announcement) VALUES ('client','1.0.123','{}')");
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, 'down', 1, client)), /deduplication history must be retained/);
    await client.query("ROLLBACK");
    await client.query("DELETE FROM release_announcements");
    await runner(migrationOptions(schema, 'down', 1, client));
    await runner(migrationOptions(schema, 'down', 1, client));

    // Rollback is allowed only before staff configuration or handovers exist.
    await client.query("INSERT INTO staff_roles VALUES ('counter_assistant', 'Counter assistant', false)");
    await client.query('BEGIN');
    await assert.rejects(runner(migrationOptions(schema, 'down', 1, client)), /Staff handovers require a forward migration once used/);
    await client.query('ROLLBACK');
    await client.query("DELETE FROM staff_roles WHERE code = 'counter_assistant'");
    await runner(migrationOptions(schema, 'down', 1, client));
    assert.equal((await client.query("SELECT to_regclass('hub_handouts') AS t")).rows[0].t, null);

    await client.query(`INSERT INTO organization_accounts (user_id, name_key, school_key, data)
      VALUES ('multi_role_shop', 'test organization', 'test school', '{}')`);
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /client verification records exist/);
    await client.query("ROLLBACK");
    await client.query('DELETE FROM organization_accounts');
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('organization_accounts') AS t")).rows[0].t, null);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regprocedure($1) AS fn", [`${schema}.guard_organization_discount()`])).rows[0].fn, null);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'supplier_catalog_items' AND column_name = 'suspend_reason'",
      [schema],
    )).rowCount, 1);
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'supplier_catalog_items' AND column_name = 'suspend_reason'",
      [schema],
    )).rowCount, 0);

    // Reschedule protection reverses before the earlier domain migrations.
    assert.notEqual((await client.query("SELECT to_regprocedure($1) AS fn", [`${schema}.protect_order_reschedule_request()`])).rows[0].fn, null);
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regprocedure($1) AS fn", [`${schema}.protect_order_reschedule_request()`])).rows[0].fn, null);

    // Empty basket schema can be reversed without touching existing orders.
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('order_baskets') AS t")).rows[0].t, null);
    assert.equal((await client.query("SELECT to_regclass('order_basket_groups') AS t")).rows[0].t, null);

    await client.query(`INSERT INTO client_carts
      (id,client_id,state,version,service_level,fulfillment_mode,created_at,updated_at,request_fulfillment)
      VALUES ('chosen_cart','multi_role_shop','draft',1,'standard','pickup',now(),now(),
        '{"fulfillmentMode":"pickup","dropoff":{"lat":7,"lng":125,"label":"Hub"}}')`);
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /request fulfillment snapshots exist/);
    await client.query("ROLLBACK");
    await client.query("DELETE FROM client_carts WHERE id='chosen_cart'");
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='client_carts' AND column_name='request_fulfillment'", [schema])).rowCount, 0);

    // Reverse shop-specific lapse ownership before the earlier migrations.
    await runner(migrationOptions(schema, "down", 1, client));
    // Retirement has no automatic restore; its down only removes the migration marker.
    await runner(migrationOptions(schema, "down", 1, client));

    // Reverse production penalties before season windows and earlier pricing changes.
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.production_lapses`])).rows[0].t, null);
    await client.query(`INSERT INTO season_windows
      (id, name, start_date, end_date, demand_level, message, created_at, updated_at)
      VALUES ('season_test', 'Season', '2026-11-13', '2026-11-30', 'Peak', 'Plan early.', now(), now())`);
    await assert.rejects(client.query("UPDATE season_windows SET end_date='2026-11-12'"), e => e.code === "23514");
    await assert.rejects(client.query("UPDATE season_windows SET demand_level='Invalid'"), e => e.code === "23514");
    await client.query("UPDATE season_windows SET notice_queued_at=now()");
    await assert.rejects(client.query("UPDATE season_windows SET notice_queued_at=NULL"), e => e.code === "23514");
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.season_windows`])).rows[0].t, null);

    // Reverse the guarded Out of Zone price change.
    await runner(migrationOptions(schema, "down", 1, client));

    // Reverse selection tokens and durable cart deadlines.
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.client_match_selections`])).rows[0].t, null);
    assert.equal((await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='client_cart_lines' AND column_name='match_deadline'", [schema])).rows.length, 0);

    // Reverse the delivery-zone settings migration.
    await runner(migrationOptions(schema, "down", 1, client));

    // Empty refund schema can be reversed; any financial history refuses down.
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS name", [`${schema}.refund_requests`])).rows[0].name, null);

    for (const formatCode of ["google_drive", "dropbox", "we_transfer"]) {
      assert.equal((await client.query("SELECT valid_artwork_links($1::jsonb) AS valid", [JSON.stringify([{ formatCode, url: "https://example.com/artwork" }])])).rows[0].valid, true);
    }
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT valid_artwork_links($1::jsonb) AS valid", [JSON.stringify([{ formatCode: "google_drive", url: "https://drive.google.com/file/d/ABC/view" }])])).rows[0].valid, false);

    for (const value of [null, {}, [{ formatCode: "pdf", url: "https://example.com" }], Array(4).fill({ formatCode: "other_link", url: "https://example.com" })]) {
      assert.equal((await client.query("SELECT valid_artwork_links($1::jsonb) AS valid", [JSON.stringify(value)])).rows[0].valid, false);
    }
    assert.equal((await client.query("SELECT valid_artwork_links($1::jsonb) AS valid", [JSON.stringify([{ formatCode: "canva_link", url: "https://canva.com/design/ABC/edit" }])])).rows[0].valid, true);
    await runner(migrationOptions(schema, "down", 1, client));
    for (const table of ["client_cart_lines", "order_line_items"]) {
      assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
        WHERE table_schema=$1 AND table_name=$2 AND column_name='artwork_links'`, [schema, table])).rowCount, 0);
    }
    await runner(migrationOptions(schema, "down", 1, client));
    const accountColumns = new Set((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'users'",
      [schema],
    )).rows.map((row) => row.column_name));
    for (const column of ["account_status", "account_status_reason", "account_status_at", "account_status_by"]) {
      assert.equal(accountColumns.has(column), false, `${column} should be removed with the account-status migration`);
    }

    // An order with no plan of its own was sold under the four-stage payout
    // plan, and the escrow plan cannot be reverted while an order is on it.
    assert.equal((await client.query(
      "SELECT payout_plan_version FROM orders WHERE id = 'order_match_plan'",
    )).rows[0].payout_plan_version, 1);
    await assert.rejects(
      client.query("UPDATE orders SET payout_plan_version = 3 WHERE id = 'order_match_plan'"),
      /orders_payout_plan_version_check/,
    );
    await client.query("UPDATE orders SET payout_plan_version = 2 WHERE id = 'order_match_plan'");
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /escrow payout plan exist/);
    await client.query("ROLLBACK");
    await client.query("UPDATE orders SET payout_plan_version = 1 WHERE id = 'order_match_plan'");
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='orders' AND column_name='payout_plan_version'`, [schema])).rowCount, 0);

    // Reverting cannot quietly turn a paid-up-front balance into one owed.
    // The runner leaves its own failed transaction open, so hold it in one of ours.
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /paid in full up front/);
    await client.query("ROLLBACK");
    await client.query("DELETE FROM order_payments WHERE order_id = 'order_match_plan'");
    await runner(migrationOptions(schema, "down", 1, client));
    await client.query(`
      INSERT INTO order_payments (order_id, code, amount_minor, method, status, position, data)
      VALUES ('order_match_plan', 'initial', 35500, 'qr_manual', 'confirmed', 0, '{}')
    `);
    await assert.rejects(
      client.query(`UPDATE order_payments SET status = 'not_required' WHERE order_id = 'order_match_plan'`),
      /order_payments_status_check/,
    );
    await client.query("DELETE FROM order_payments WHERE order_id = 'order_match_plan'");

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='issue_reports' AND column_name='tracker_issue_url'`, [schema])).rowCount, 0);
    assert.equal((await client.query("SELECT status FROM issue_reports WHERE id = $1", [tracked])).rows[0].status, "new");

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.tracker_decisions`])).rows[0].t, null);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.device_token_checks`])).rows[0].t, null);
    assert.notEqual((await client.query("SELECT to_regclass($1) AS t", [`${schema}.device_tokens`])).rows[0].t, null);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.issue_reports`])).rows[0].t, null);
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.issue_report_screenshots`])).rows[0].t, null);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='orders' AND column_name='rider_commission_bps'`, [schema])).rowCount, 0);
    await runner(migrationOptions(schema, "down", 1, client));
    const productionWindowColumns = new Set((await client.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'supplier_catalog_items'`,
      [schema],
    )).rows.map((row) => row.column_name));
    assert.equal(productionWindowColumns.has("minimum_turnaround_hours"), false);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.ok((await client.query("SELECT to_regclass($1) AS t", [`${schema}.support_chat_threads`])).rows[0].t);
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.support_chat_threads`])).rows[0].t, null);
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.support_chat_messages`])).rows[0].t, null);
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.support_chat_reads`])).rows[0].t, null);

    // The shop's payout plate goes first, and with it the only file reference
    // type that pointed at it, so the older constraint can be put back.
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.supplier_payout_accounts`])).rows[0].t, null);
    const referenceTypes = (await client.query(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1 AND c.conname = 'file_references_reference_type_check'`,
      [schema],
    )).rows[0]?.def ?? "";
    assert.equal(referenceTypes.includes("supplier_payout_account"), false);
    assert.equal(referenceTypes.includes("supplier_shop_media"), true);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT 1 FROM information_schema.tables WHERE table_schema=$1 AND table_name='notification_push_outbox'",[schema])).rowCount,0);
    await runner(migrationOptions(schema, "down", 1, client));
  const printerCapColumns = new Set((await client.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'supplier_catalog_items'`,
    [schema],
  )).rows.map((row) => row.column_name));
  assert.equal(printerCapColumns.has("printer_max_width_feet"), false);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.support_tickets`])).rows[0].t, null);
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.support_admins`])).rows[0].t, null);
    await runner(migrationOptions(schema, "down", 1, client));
  // The four-stage payout has no honest reverse -- two stages cannot say which
  // of four a shop had reached -- so its down leaves the rows alone. What it
  // must not do is leave the database still insisting on the four.
  // Scoped to this run's own schema: the development database carries a
  // function of the same name, and an unfiltered read can answer with either.
  const payoutShape = (await client.query(
    `SELECT prosrc FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 AND p.proname = 'validate_order_financial_children'`,
    [schema],
  )).rows[0]?.prosrc ?? "";
  assert.equal(payoutShape.includes("packaging_qc"), true);

    await runner(migrationOptions(schema, "down", 1, client));
  // The counter step goes away, and with it the only place a collected order
  // could wait between the rider leaving and the client arriving.
  const shelfStates = (await client.query(
    `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND c.conname = 'orders_state_check'`,
    [schema],
  )).rows[0]?.def ?? "";
  assert.equal(shelfStates.includes("awaiting_collection"), false);

    await runner(migrationOptions(schema, "down", 1, client));
  // The line-math check goes back to insisting a subtotal is always a rate
  // times a quantity, which no measured line ever is.
  const lineMath = (await client.query(
    "SELECT prosrc FROM pg_proc WHERE proname = 'check_order_line_item_math'",
  )).rows[0]?.prosrc ?? "";
  assert.equal(lineMath.includes("per_area"), false);

  await runner(migrationOptions(schema, "down", 1, client));
  // An order line goes back to recording only the two original units, which
  // is what made every measured listing unbuyable at the last step.
  const lineUnits = (await client.query(
    `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND c.conname = 'order_line_items_pricing_unit_snapshot_check'`,
    [schema],
  )).rows[0]?.def ?? "";
  assert.equal(lineUnits.includes("per_area"), false);

  await runner(migrationOptions(schema, "down", 1, client));
  // The retired order model's two tables come back, empty.
  for (const table of ["proofs", "job_qa_checklist"]) {
    assert.notEqual(
      (await client.query("SELECT to_regclass($1) AS t", [`${schema}.${table}`])).rows[0].t,
      null,
      `${table} should be restored`,
    );
  }

  await runner(migrationOptions(schema, "down", 1, client));
  // Template orderings stop being deferrable, so a reshuffle collides again.
  const deferrable = (await client.query(
    `SELECT c.condeferrable FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND c.conname = 'listing_starter_groups_starter_id_sort_order_key'`,
    [schema],
  )).rows[0]?.condeferrable;
  assert.equal(deferrable, false);

  await runner(migrationOptions(schema, "down", 1, client));
  // A starter can no longer carry a multiplying add-on.
  const starterCols = new Set((await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'listing_starter_options'",
    [schema],
  )).rows.map((row) => row.column_name));
  assert.equal(starterCols.has("price_multiplier_bps"), false);

  await runner(migrationOptions(schema, "down", 1, client));
  // Starters go back to offering only the two original units.
  const starterUnits = (await client.query(
    `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND c.conname = 'listing_starters_default_pricing_unit_check'`,
    [schema],
  )).rows[0]?.def ?? "";
  assert.equal(starterUnits.includes("per_page"), false);

  await runner(migrationOptions(schema, "down", 1, client));
  // The package-quantity rule was written when there were two pricing units
  // and still spelled both out, so it refused every unit added since.
  const packageRule = (await client.query(
    `SELECT c.conname FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND c.conname IN ('supplier_catalog_items_check', 'supplier_catalog_items_package_qty_check')
      ORDER BY c.conname`, [schema],
  )).rows.map((row) => row.conname);
  assert.deepEqual(packageRule, ["supplier_catalog_items_check"], "the two-unit package rule should come back");

  await runner(migrationOptions(schema, "down", 1, client));
  const afterMeasurementDown = new Set((await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'client_cart_lines'",
    [schema],
  )).rows.map((row) => row.column_name));
  assert.equal(afterMeasurementDown.has("measure_width_milli"), false);
  assert.equal(afterMeasurementDown.has("measure_pages"), false);

  await runner(migrationOptions(schema, "down", 1, client));
  assert.equal((await client.query("SELECT to_regclass('supplier_catalog_price_tiers') AS t")).rows[0].t, null);
  assert.equal((await client.query("SELECT to_regclass('supplier_catalog_speed_tiers') AS t")).rows[0].t, null);

  await runner(migrationOptions(schema, "down", 1, client));

  await runner(migrationOptions(schema, "down", 1, client));
  await assert.rejects(
    client.query("UPDATE orders SET state = 'cancelled' WHERE id = 'order_match_plan'"),
    (error) => error.code === "23514",
    "cancelled should stop being an order state once this migration is reversed",
  );

  await runner(migrationOptions(schema, "down", 1, client));
  assert.equal((await client.query("SELECT to_regclass('shop_reviews') AS t")).rows[0].t, null);
  assert.equal((await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'supplier_profiles' AND column_name = 'schedule'",
    [schema],
  )).rows.length, 0);

  await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'version'",
      [schema],
    )).rows.length, 0);

    await runner(migrationOptions(schema, "down", 1, client));
    await assert.rejects(
      client.query(`
        INSERT INTO orders
          (id, client_id, state, payment_plan, supplier_downpayment_rate_bps,
           money_model_version, payout_hold, created_at, updated_at, position, data)
        VALUES
          ('order_match_plan_after_down', 'multi_role_shop', 'needs_qa', 'order_match_qr_75_25', 7500,
           3, false, now(), now(), 1, '{}')
      `),
      (error) => error.code === "23514",
    );

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('client_carts') AS table_name")).rows[0].table_name, null);
    assert.equal((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'supplier_profiles' AND column_name = 'is_closed'",
      [schema],
    )).rows.length, 0);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT code FROM accepted_file_formats WHERE code = 'webp'")).rows.length, 0);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'supplier_catalog_items' AND column_name = 'search_text'",
      [schema],
    )).rows.length, 0);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'rider_profiles' AND column_name = 'version'",
      [schema],
    )).rows.length, 0);
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('supplier_catalog_prep_steps') AS table_name")).rows[0].table_name, null);
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('supplier_catalog_items') AS table_name")).rows[0].table_name, null);
    await runner(migrationOptions(schema, "down", 1, client));
    await assert.rejects(
      client.query("UPDATE users SET shop_label = 'Updated shop' WHERE id = 'multi_role_shop'"),
      (error) => error.code === "23514" && error.constraint === "users_legacy_supplier_shop_shape_check",
    );
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal(
      (await client.query("SELECT to_regclass('user_role_memberships') AS table_name")).rows[0].table_name,
      "user_role_memberships",
    );

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('user_role_memberships') AS table_name")).rows[0].table_name, null);
    assert.equal((await client.query("SELECT to_regclass('users') AS table_name")).rows[0].table_name, "users");

    await client.query(`
      INSERT INTO users
        (id, clerk_user_id, email, name, role, account_type, created_at, position, data)
      VALUES ('down_user', 'clerk_down_user', 'down@test.invalid', 'Down User', 'client', 'individual', now(), 0, '{}');
      INSERT INTO files
        (file_id, owner_id, purpose, original_filename, declared_content_type,
         state, object_key, created_at, position, data)
      VALUES ('down_file', 'down_user', 'test', 'test.jpg', 'image/jpeg', 'ready', 'down/test.jpg', now(), 0, '{}');
    `);
    await assert.rejects(
      client.query(`
        INSERT INTO file_references
          (file_id, reference_type, reference_id, field, position, data)
        VALUES ('down_file', 'rider_document', 'down_document', 'fileId', 0, '{}')
      `),
      (error) => error.code === "23514" && error.constraint === "file_references_reference_type_check",
    );

    await runner(migrationOptions(schema, "up", 3, client));
    assert.equal((await client.query("SELECT to_regclass('rider_documents') AS table_name")).rows[0].table_name, "rider_documents");
  });
});

test("service-fee migration backfills legacy money, payments, allocations, and settings", { skip: !DATABASE_URL }, async (t) => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner(migrationOptions(schema, "up", 2, client));
    await client.query(`
      INSERT INTO platform_settings (singleton, version, settings)
      VALUES (true, 7, '{"issueWindowHours":48,"serviceFeeRateBps":750}');
      INSERT INTO users
        (id, clerk_user_id, email, name, role, account_type, verification_status,
         shop_lat, shop_lng, shop_label, created_at, position, data)
      VALUES
        ('money_client', 'clerk_money_client', 'money-client@test.invalid', 'Money Client',
         'client', 'individual', NULL, NULL, NULL, NULL, TIMESTAMPTZ '2026-08-16T00:00:00.000Z', 0, '{}'),
        ('money_supplier', 'clerk_money_supplier', 'money-supplier@test.invalid', 'Money Supplier',
         'supplier', NULL, 'approved', 7.064, 125.6085, 'Davao Shop', TIMESTAMPTZ '2026-08-16T00:00:00.000Z', 1,
         '{"supplierName":"Money Shop","pickupAvailable":true}');
      INSERT INTO user_role_memberships (user_id, role, created_at)
      VALUES ('money_client', 'client', TIMESTAMPTZ '2026-08-16T00:00:00.000Z'), ('money_supplier', 'supplier', TIMESTAMPTZ '2026-08-16T00:00:00.000Z');
      INSERT INTO supplier_profiles
        (user_id, shop_name, contact_name, shop_lat, shop_lng, shop_label, pickup_available, updated_at)
      VALUES ('money_supplier', 'Money Shop', 'Money Supplier', 7.064, 125.6085, 'Davao Shop', true, TIMESTAMPTZ '2026-08-16T00:00:00.000Z');
      INSERT INTO orders
        (id, client_id, supplier_id, state, supplier_price_minor, commission_minor,
         subtotal_minor, delivery_fee_minor, total_minor, downpayment_minor, balance_minor,
         pickup_lat, pickup_lng, pickup_label, dropoff_lat, dropoff_lng, dropoff_label,
         payout_hold, created_at, updated_at, position, data)
      VALUES
        ('legacy_money', 'money_client', 'money_supplier', 'awaiting_downpayment',
         100000, 10000, 110000, 2500, 112500, 84375, 28125,
         7.064, 125.6085, 'Davao Shop', 7.08, 125.62, 'Client', false,
         TIMESTAMPTZ '2026-08-16T00:00:00.000Z', TIMESTAMPTZ '2026-08-16T00:00:00.000Z', 0, '{}');
      INSERT INTO order_payments
        (order_id, code, amount_minor, method, status, position, data)
      VALUES
        ('legacy_money', 'downpayment', 84375, 'qr_manual', 'confirmed', 0, '{}'),
        ('legacy_money', 'balance', 28125, 'qr_manual', 'not_submitted', 1, '{}');
    `);

    await runner(migrationOptions(schema, "up", 1, client));

    assert.deepEqual((await client.query("SELECT version, settings FROM platform_settings")).rows[0], {
      version: 7,
      settings: { issueWindowHours: 48, serviceFeeRateBps: 750 },
    });
    const columns = new Set((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'orders'",
      [schema],
    )).rows.map((row) => row.column_name));
    assert.equal(columns.has("supplier_subtotal_minor"), true);
    assert.equal(columns.has("service_fee_minor"), true);
    assert.equal(columns.has("supplier_price_minor"), false);
    assert.equal(columns.has("commission_minor"), false);

    assert.deepEqual((await client.query(`
      SELECT supplier_subtotal_minor, subtotal_minor, service_fee_rate_bps,
             service_fee_minor, fulfillment_mode, payment_plan, quote_version,
             online_due_minor, direct_store_due_minor, supplier_platform_payout_minor,
             money_model_version
        FROM orders WHERE id = 'legacy_money'
    `)).rows[0], {
      supplier_subtotal_minor: "100000",
      subtotal_minor: "100000",
      service_fee_rate_bps: 1000,
      service_fee_minor: "10000",
      fulfillment_mode: "delivery",
      payment_plan: "delivery_online",
      quote_version: 1,
      online_due_minor: "112500",
      direct_store_due_minor: "0",
      supplier_platform_payout_minor: "100000",
      money_model_version: 1,
    });
    assert.deepEqual((await client.query(
      "SELECT code, amount_minor FROM order_payments WHERE order_id = 'legacy_money' ORDER BY position",
    )).rows, [
      { code: "initial", amount_minor: "84375" },
      { code: "final_online", amount_minor: "28125" },
    ]);
    assert.deepEqual((await client.query(`
      SELECT payment_code, component, amount_minor
        FROM order_payment_allocations
       WHERE order_id = 'legacy_money'
       ORDER BY payment_code, component
    `)).rows, [
      { payment_code: "final_online", component: "delivery_pass_through", amount_minor: "2500" },
      { payment_code: "final_online", component: "supplier_principal", amount_minor: "25625" },
      { payment_code: "initial", component: "delivery_pass_through", amount_minor: "0" },
      { payment_code: "initial", component: "service_fee", amount_minor: "10000" },
      { payment_code: "initial", component: "supplier_principal", amount_minor: "74375" },
    ]);
    assert.deepEqual((await client.query(
      "SELECT delivery_downpayment_rate_bps, pickup_full_online_enabled, pickup_downpayment_store_enabled FROM supplier_payment_terms WHERE supplier_id = 'money_supplier'",
    )).rows[0], {
      delivery_downpayment_rate_bps: 0,
      pickup_full_online_enabled: true,
      pickup_downpayment_store_enabled: false,
    });
    await client.query("BEGIN");
    await client.query("DELETE FROM supplier_payment_terms WHERE supplier_id = 'money_supplier'");
    await assert.rejects(
      client.query("COMMIT"),
      (error) => error.code === "23514" && error.constraint === "supplier_payment_terms_pickup_mode_check",
    );
    await client.query("ROLLBACK");

    await client.query(`
      INSERT INTO platform_revenue_adjustments
        (id, order_id, kind, amount_minor, reason, created_by, created_at)
      VALUES
        ('revenue_refund', 'legacy_money', 'refund', -1000, 'Partial refund', 'money_supplier', now())
    `);
    await assert.rejects(
      client.query("UPDATE platform_revenue_adjustments SET amount_minor = -500 WHERE id = 'revenue_refund'"),
      (error) => error.code === "42501" && /append-only/.test(error.message),
    );

    await runner(migrationOptions(schema, "down", 1, client));
    const reversedColumns = new Set((await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'orders'",
      [schema],
    )).rows.map((row) => row.column_name));
    assert.equal(reversedColumns.has("supplier_price_minor"), true);
    assert.equal(reversedColumns.has("commission_minor"), true);
    assert.equal((await client.query("SELECT code FROM order_payments WHERE order_id = 'legacy_money' ORDER BY position")).rows[0].code, "downpayment");
    assert.equal((await client.query("SELECT settings->>'serviceFeeRateBps' AS rate FROM platform_settings")).rows[0].rate, "750");
  });
});

test("cutover-shaped users backfill memberships, profiles, cases, events, and constraints", { skip: !DATABASE_URL }, async (t) => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner(migrationOptions(schema, "up", 1, client));
    const at = "2026-08-16T00:00:00.000Z";

    await client.query(`
      INSERT INTO users
        (id, clerk_user_id, email, name, role, account_type, org_name,
         verification_status, shop_lat, shop_lng, shop_label, created_at, position, data)
      VALUES
        ('personal', 'clerk_personal', 'personal@test.invalid', 'Personal', 'client', 'individual', NULL, NULL, NULL, NULL, NULL, $1, 0, '{}'),
        ('business', 'clerk_business', 'business@test.invalid', 'Business', 'client', 'business', 'Legacy Co', NULL, NULL, NULL, NULL, $1, 1, '{}'),
        ('organization', 'clerk_organization', 'organization@test.invalid', 'Organization', 'client', 'organization', 'Community Org', NULL, NULL, NULL, NULL, $1, 2, '{"businessNature":"Community services"}'),
        ('supplier', 'clerk_supplier', 'supplier@test.invalid', 'Supplier Contact', 'supplier', NULL, NULL, 'rejected', 7.064, 125.6085, 'Davao shop', $1, 3,
          '{"supplierName":"PrintRight", "contactName":"Ben Supplier", "pickupAvailable":true, "rejectionReason":"Incomplete catalogue"}'),
        ('rider_pending', 'clerk_rider_pending', 'rider-pending@test.invalid', 'Pending Rider', 'rider', NULL, NULL, 'unverified', NULL, NULL, NULL, $1, 4,
          '{"vehicleType":"bicycle", "plateNumber":"BIKE-1", "licenseNumber":"LIC-1"}'),
        ('rider_approved', 'clerk_rider_approved', 'rider-approved@test.invalid', 'Approved Rider', 'rider', NULL, NULL, 'approved', NULL, NULL, NULL, $1, 5, '{}'),
        ('ops', 'clerk_ops', 'ops@test.invalid', 'Ops', 'ops_admin', NULL, NULL, NULL, NULL, NULL, NULL, $1, 6, '{}'),
        ('super', 'clerk_super', 'super@test.invalid', 'Super', 'super_admin', NULL, NULL, NULL, NULL, NULL, NULL, $1, 7, '{}')
    `, [at]);

    await runner(migrationOptions(schema, "up", 1, client));

    const memberships = (await client.query("SELECT user_id, role FROM user_role_memberships ORDER BY user_id")).rows;
    assert.equal(memberships.length, 8);
    assert.deepEqual(memberships.find((row) => row.user_id === "super"), { user_id: "super", role: "super_admin" });

    const clients = (await client.query("SELECT user_id, client_kind, business_name, business_nature FROM client_profiles ORDER BY user_id")).rows;
    assert.deepEqual(clients, [
      { user_id: "business", client_kind: "business", business_name: "Legacy Co", business_nature: null },
      { user_id: "organization", client_kind: "business", business_name: "Community Org", business_nature: "Community services" },
      { user_id: "personal", client_kind: "personal", business_name: null, business_nature: null },
    ]);

    assert.deepEqual((await client.query("SELECT shop_name, contact_name, pickup_available FROM supplier_profiles WHERE user_id = 'supplier'")).rows[0], {
      shop_name: "PrintRight",
      contact_name: "Ben Supplier",
      pickup_available: true,
    });
    assert.deepEqual((await client.query("SELECT vehicle_type, plate_number, license_number FROM rider_profiles WHERE user_id = 'rider_pending'")).rows[0], {
      vehicle_type: "bicycle",
      plate_number: "BIKE-1",
      license_number: "LIC-1",
    });
    assert.deepEqual((await client.query("SELECT vehicle_type, plate_number FROM rider_profiles WHERE user_id = 'rider_approved'")).rows[0], {
      vehicle_type: "motorcycle",
      plate_number: "PROFILE-COMPLETION-REQUIRED",
    });

    const cases = (await client.query("SELECT user_id, kind, status, submitted_at, decided_at, rejection_reason FROM approval_cases ORDER BY user_id")).rows;
    assert.equal(cases.length, 5);
    assert.equal(cases.some((row) => row.user_id === "personal"), false);
    assert.deepEqual(cases.find((row) => row.user_id === "business"), {
      user_id: "business", kind: "business_client", status: "approved",
      submitted_at: new Date(at), decided_at: new Date(at), rejection_reason: null,
    });
    assert.equal(cases.find((row) => row.user_id === "rider_pending").submitted_at, null);
    assert.equal(cases.find((row) => row.user_id === "supplier").rejection_reason, "Incomplete catalogue");

    const events = (await client.query("SELECT actor_kind, actor_user_id, from_status, request_id FROM approval_case_events ORDER BY request_id")).rows;
    assert.equal(events.length, cases.length);
    assert.equal(events.every((event) => event.actor_kind === "system" && event.actor_user_id === null && event.from_status === null), true);
    assert.equal(new Set(events.map((event) => event.request_id)).size, events.length);

    await assert.rejects(
      client.query("UPDATE approval_case_events SET reason = 'rewritten'"),
      (error) => error.code === "42501" && /append-only/.test(error.message),
    );
    await assert.rejects(
      client.query("DELETE FROM approval_case_events"),
      (error) => error.code === "42501" && /append-only/.test(error.message),
    );

    await assert.rejects(
      client.query("INSERT INTO client_profiles (user_id, client_kind, business_name, business_nature, updated_at) VALUES ('ops', 'business', 'New Business', NULL, now())"),
      (error) => error.code === "23514" && error.constraint === "client_profiles_business_fields_check",
    );

    await client.query("BEGIN");
    await client.query(`
      INSERT INTO approval_cases
        (id, user_id, kind, status, submitted_at, created_at, updated_at)
      VALUES ('case_wrong_membership', 'personal', 'supplier', 'pending', now(), now(), now())
    `);
    await assert.rejects(
      client.query("COMMIT"),
      (error) => error.code === "23514" && error.constraint === "approval_cases_matching_membership_check",
    );
    await client.query("ROLLBACK");

    await client.query(`
      INSERT INTO files
        (file_id, owner_id, purpose, original_filename, declared_content_type,
         detected_content_type, size_bytes, state, object_key, created_at, position, data)
      VALUES
        ('license_one', 'rider_approved', 'rider_verification_document', 'license.jpg', 'image/jpeg', 'image/jpeg', 10, 'ready', 'riders/license-one', $1, 0, '{}'),
        ('license_two', 'rider_approved', 'rider_verification_document', 'license2.jpg', 'image/jpeg', 'image/jpeg', 10, 'ready', 'riders/license-two', $1, 1, '{}')
    `, [at]);
    await client.query(`
      INSERT INTO rider_documents
        (id, rider_id, kind, file_id, expires_on, uploaded_at)
      VALUES ('document_one', 'rider_approved', 'drivers_license', 'license_one', '2027-08-16', $1)
    `, [at]);
    await assert.rejects(
      client.query(`
        INSERT INTO rider_documents
          (id, rider_id, kind, file_id, expires_on, uploaded_at)
        VALUES ('document_two', 'rider_approved', 'drivers_license', 'license_two', '2027-08-16', $1)
      `, [at]),
      (error) => error.code === "23505" && error.constraint === "rider_documents_one_current_kind_idx",
    );
    await client.query(`
      INSERT INTO file_references
        (file_id, reference_type, reference_id, field, position, data)
      VALUES
        ('license_one', 'rider_document', 'document_one', 'fileId', 0, '{}'),
        ('license_two', 'user', 'rider_approved', 'fileId', 1, '{}')
    `);

    const indexNames = new Set((await client.query(
      "SELECT indexname FROM pg_indexes WHERE schemaname = $1",
      [schema],
    )).rows.map((row) => row.indexname));
    for (const index of [
      "user_role_memberships_role_idx", "approval_cases_queue_idx",
      "rider_documents_one_current_kind_idx", "rider_documents_expiry_idx",
    ]) assert.equal(indexNames.has(index), true, `${index} should exist`);

    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('rider_documents') AS table_name")).rows[0].table_name, null);
    assert.deepEqual((await client.query("SELECT file_id, reference_type FROM file_references ORDER BY file_id")).rows, [
      { file_id: "license_two", reference_type: "user" },
    ]);
    await assert.rejects(
      client.query(`
        INSERT INTO file_references
          (file_id, reference_type, reference_id, field, position, data)
        VALUES ('license_one', 'rider_document', 'document_one', 'fileId', 0, '{}')
      `),
      (error) => error.code === "23514" && error.constraint === "file_references_reference_type_check",
    );
  });
});

test("rider split migration preserves old delivery fees and SQL computes exact new shares", { skip: !DATABASE_URL }, async (t) => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, "up", HISTORICAL_ROLLBACK_TIMESTAMP, client), timestamp: true });
    const { count } = (await client.query(`SELECT count(*)::integer AS count FROM pgmigrations
      WHERE name >= '1786978800000_rider_delivery_commission'`)).rows[0];
    await runner(migrationOptions(schema, "down", count, client));
    await client.query(`
      INSERT INTO platform_settings (singleton, version, settings) VALUES (true, 7, '{"serviceFeeRateBps":750}');
      INSERT INTO users (id, clerk_user_id, email, name, role, account_type, created_at, position)
        VALUES ('client', 'clerk_client', 'client@test.invalid', 'Client', 'client', 'individual', now(), 0);
      INSERT INTO users (id, clerk_user_id, email, name, role, verification_status, created_at, position)
        VALUES ('shop', 'clerk_shop', 'shop@test.invalid', 'Shop', 'supplier', 'approved', now(), 1);
      INSERT INTO orders (id, client_id, state, delivery_fee_minor, created_at, updated_at, position)
        VALUES ('old_order', 'client', 'draft', 2500, now(), now(), 0);
      INSERT INTO order_jobs (id, order_id, supplier_id, state, fulfillment_mode,
        pickup_lat, pickup_lng, pickup_label, dropoff_lat, dropoff_lng, dropoff_label,
        supplier_subtotal_minor, delivery_fee_minor, estimated_hours, created_at, updated_at)
        VALUES ('old_job', 'old_order', 'shop', 'needs_qa', 'delivery',
          7, 125, 'Shop', 7, 125, 'Home', 10000, 2500, 24, now(), now());
    `);
    await runner(migrationOptions(schema, "up", 1, client));
    assert.deepEqual((await client.query("SELECT version, settings FROM platform_settings")).rows[0], {
      version: 7, settings: { serviceFeeRateBps: 750, riderCommissionBps: 8500 },
    });
    for (const table of ["orders", "order_jobs"]) {
      const row = (await client.query(`SELECT rider_commission_bps, rider_payout_minor::text,
        platform_delivery_share_minor::text FROM ${table}`)).rows[0];
      assert.deepEqual(row, { rider_commission_bps: 10000, rider_payout_minor: "2500", platform_delivery_share_minor: "0" });
    }
    await assert.rejects(client.query("UPDATE order_jobs SET rider_commission_bps = 8500"),
      (error) => error.constraint === "order_jobs_delivery_snapshot_immutable");
    await assert.rejects(client.query("UPDATE order_jobs SET delivery_fee_minor = 3000"),
      (error) => error.constraint === "order_jobs_delivery_snapshot_immutable");
    for (const [fee, rate, rider, platform] of [
      [10, 8500, '9', '1'], [3, 8500, '3', '0'], [0, 8500, '0', '0'],
      [99, 0, '0', '99'], [99, 10000, '99', '0'],
      [9007199254740991, 8500, '7656119366529842', '1351079888211149'],
    ]) {
      await client.query("UPDATE orders SET delivery_fee_minor=$1, rider_commission_bps=$2", [fee, rate]);
      assert.deepEqual((await client.query(`SELECT rider_payout_minor::text, platform_delivery_share_minor::text,
        (rider_payout_minor + platform_delivery_share_minor = delivery_fee_minor) AS conserved FROM orders`)).rows[0],
        { rider_payout_minor: rider, platform_delivery_share_minor: platform, conserved: true });
    }
    await assert.rejects(client.query("UPDATE orders SET rider_commission_bps = 10001"), (error) => error.code === "23514");
    await assert.rejects(client.query("UPDATE orders SET rider_commission_bps = NULL"), (error) => error.code === "23502");
    await assert.rejects(client.query("UPDATE orders SET rider_payout_minor = 123"), (error) => error.code === "428C9");
  });
});

for (const fees of [[3100, 6200, 9300], [8900, 14900, 22900]]) test(`delivery zones preserve flat fees ${fees.join('/')} and default limits without touching existing order or job snapshots`, { skip: !DATABASE_URL }, async (t) => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    const { readdir } = await import("node:fs/promises");
    const oldCount = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".js") && name < "1790812800000").length;
    await runner(migrationOptions(schema, "up", oldCount, client));
    await client.query(`
      INSERT INTO platform_settings (singleton, version, settings) VALUES (true, 12,
        '{"serviceFeeRateBps":1000,"issueWindowHours":24,"deliveryFeeBands":[{"maxDistanceMeters":4999,"feeMinor":${fees[0]}},{"maxDistanceMeters":10000,"feeMinor":${fees[1]}},{"maxDistanceMeters":null,"feeMinor":${fees[2]}}]}');
      INSERT INTO users (id, clerk_user_id, email, name, role, account_type, created_at, position)
        VALUES ('client', 'clerk_client', 'client@test.invalid', 'Client', 'client', 'individual', now(), 0);
      INSERT INTO users (id, clerk_user_id, email, name, role, verification_status, created_at, position)
        VALUES ('shop', 'clerk_shop', 'shop@test.invalid', 'Shop', 'supplier', 'approved', now(), 1);
      INSERT INTO orders (id, client_id, state, delivery_fee_minor, created_at, updated_at, position)
        VALUES ('old_order', 'client', 'draft', 9300, now(), now(), 0);
      INSERT INTO order_jobs (id, order_id, supplier_id, state, fulfillment_mode,
        pickup_lat, pickup_lng, pickup_label, dropoff_lat, dropoff_lng, dropoff_label,
        supplier_subtotal_minor, delivery_distance_meters, delivery_fee_minor, estimated_hours, created_at, updated_at)
        VALUES ('old_job', 'old_order', 'shop', 'needs_qa', 'delivery',
          7, 125, 'Shop', 8, 125, 'Home', 10000, 111195, 9300, 24, now(), now());
    `);
    const before = {};
    for (const table of ["orders", "order_jobs"]) before[table] = (await client.query(`SELECT * FROM ${table}`)).rows;
    await runner(migrationOptions(schema, "up", 1, client));
    // The delivery-zone migration itself must preserve every existing column.
    for (const table of ["orders", "order_jobs"]) {
      assert.deepEqual((await client.query(`SELECT * FROM ${table}`)).rows, before[table]);
    }
    const { version, settings } = (await client.query("SELECT version, settings FROM platform_settings")).rows[0];
    assert.equal(version, 13);
    assert.equal(settings.serviceFeeRateBps, 1000);
    assert.deepEqual(settings.deliveryFeeBands, [
      { zone: "nearby", label: "Nearby", maxDistanceMeters: 5000, feeMinor: fees[0] },
      { zone: "away", label: "Away", maxDistanceMeters: 10000, feeMinor: fees[1] },
      { zone: "long_distance", label: "Long Distance", maxDistanceMeters: 15000, feeMinor: fees[2] },
      { zone: "out_of_zone", label: "Out of Zone", maxDistanceMeters: null, baseFeeMinor: 7500, perKmMinor: 1000 },
    ]);
    await runner(migrationOptions(schema, "up", undefined, client));
    const migrated = (await client.query('SELECT version, settings FROM platform_settings')).rows[0];
    // Zone pricing, operating hours, rider tracking, bracket activation, artwork guidance,
    // colour thresholds (including Express Light), the published rider-packs minimum, offer countdown and disabled cash defaults advance the handshake.
    assert.equal(migrated.version, 23);
    assert.equal(migrated.settings.expressLightColourMaxBps, 2500);
    assert.deepEqual(migrated.settings.cash, { enabled:false,limitMinor:150000,noShowWaitSeconds:600 });
    assert.equal(migrated.settings.riderOfferTimeoutSeconds, 30);
    assert.deepEqual(migrated.settings.riderPacksMinimumBuilds, { client: 0, supplier: 0, rider: 161 });
    assert.equal(migrated.settings.colourDetection.a3MonochromeMaxBps, 1000);
    assert.equal(migrated.settings.artworkGuidance.subcategories.custom_apparel.minimumDpi, 150);
    assert.equal(migrated.settings.riderLocationRefreshIntervalSeconds, 20);
    assert.equal(migrated.settings.riderLocationStaleAfterSeconds, 120);
    assert.equal(migrated.settings.operatingHours.artworkReviewMinutes, 60);
    assert.equal(migrated.settings.operatingHours.priorityDispatchCutoffMinute, 960);
    assert.deepEqual(migrated.settings.operatingHours.schedule.week.map(row => row.weekday), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(migrated.settings.deliveryFeeBands.slice(0, 3), settings.deliveryFeeBands.slice(0, 3));
    assert.deepEqual(migrated.settings.deliveryFeeBands[3], {
      zone: 'out_of_zone', label: 'Out of Zone', maxDistanceMeters: null, baseFeeMinor: 4000, perKmMinor: 1500,
    });
    for (const table of ["orders", "order_jobs"]) {
      // Later migrations may add columns; retain checks on every original column.
      const columns = Object.keys(before[table][0]).map(name => `"${name.replaceAll('"', '""')}"`).join(', ');
      assert.deepEqual((await client.query(`SELECT ${columns} FROM ${table}`)).rows,
        table === "order_jobs" ? before[table]
          : before[table].map(row => ({ ...row, data: { ...row.data, shopHandoverVersion: 1,
            clientPayment:{methods:['in_app_qr'],settlement:'staged'} } })));
    }
  });
});

for (const [baseFeeMinor, perKmMinor] of [[7500, 1000], [8000, 1200], [7500, 1200], [8000, 1000]]) {
  test(`Out of Zone price migration guards ${baseFeeMinor}/${perKmMinor} and preserves flat fees`, { skip: !DATABASE_URL }, async (t) => {
    await withMigrationSchema(t, async ({ schema, client }) => {
      const { readdir } = await import("node:fs/promises");
      const oldCount = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".js") && name < "1790985600000").length;
      await runner(migrationOptions(schema, "up", oldCount, client));
      const settings = { serviceFeeRateBps: 1000, deliveryFeeBands: [
        { zone: "nearby", label: "Nearby", maxDistanceMeters: 5000, feeMinor: 8900 },
        { zone: "away", label: "Away", maxDistanceMeters: 10000, feeMinor: 14900 },
        { zone: "long_distance", label: "Long Distance", maxDistanceMeters: 15000, feeMinor: 22900 },
        { zone: "out_of_zone", label: "Out of Zone", maxDistanceMeters: null, baseFeeMinor, perKmMinor },
      ] };
      await client.query("INSERT INTO platform_settings (singleton, version, settings) VALUES (true, 12, $1)", [settings]);
      const read = async () => (await client.query("SELECT version, settings FROM platform_settings")).rows[0];
      const changed = baseFeeMinor === 7500 && perKmMinor === 1000;
      const expected = structuredClone(settings);
      if (changed) Object.assign(expected.deliveryFeeBands[3], { baseFeeMinor: 4000, perKmMinor: 1500 });
      await runner(migrationOptions(schema, "up", 1, client));
      assert.deepEqual(await read(), { version: changed ? 13 : 12, settings: expected });
      await runner(migrationOptions(schema, "down", 1, client));
      assert.deepEqual(await read(), { version: changed ? 14 : 12, settings });
      if (changed) {
        await runner(migrationOptions(schema, "up", 1, client));
        expected.deliveryFeeBands[3].perKmMinor = 1800;
        await client.query("UPDATE platform_settings SET settings = $1", [expected]);
        await runner(migrationOptions(schema, "down", 1, client));
        assert.deepEqual(await read(), { version: 15, settings: expected });
      }
    });
  });
}


test("hub pickup migration adds a zero fee without replacing configured settings", { skip: !DATABASE_URL }, async (t) => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    const { readdir } = await import("node:fs/promises");
    const count = (await readdir(MIGRATIONS_DIR)).filter(name => name.endsWith(".js") && name < "1791252000000").length;
    await runner(migrationOptions(schema, "up", count, client));
    await runner(migrationOptions(schema, "down", 1, client));
    await client.query(`INSERT INTO platform_settings (singleton,version,settings) VALUES (true,7,'{}')`);
    await runner(migrationOptions(schema, "up", 1, client));
    let settings = (await client.query("SELECT settings FROM platform_settings")).rows[0].settings;
    assert.deepEqual(settings.hubPickup, { schedule: null, feeMinor: 0 });
    await client.query(`UPDATE platform_settings SET settings=jsonb_set(settings,'{hubPickup,feeMinor}','2500')`);
    await runner(migrationOptions(schema, "down", 1, client));
    await runner(migrationOptions(schema, "up", 1, client));
    settings = (await client.query("SELECT settings FROM platform_settings")).rows[0].settings;
    assert.equal(settings.hubPickup.feeMinor, 2500);
    assert.equal((await client.query("SELECT version FROM platform_settings")).rows[0].version, 7);
  });
});

test("listing review migration grandfathers live listings and defaults new records to pending", { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    const { readdir } = await import("node:fs/promises");
    const before = (await readdir(MIGRATIONS_DIR)).filter(name => name.endsWith(".js") && name < "1791417600000").length;
    await runner(migrationOptions(schema, "up", before, client));
    await client.query(`
      INSERT INTO users(id,clerk_user_id,email,name,role,verification_status,created_at,position)
        VALUES ('review_supplier','review_subject','review@example.invalid','Supplier','supplier','approved',now(),0);
      INSERT INTO taxonomy_categories(id,code,name,active,sort_order,position)
        VALUES ('review_category','review_category','Category',true,0,0);
      INSERT INTO taxonomy_subcategories(id,code,category_code,name,active,sort_order,position)
        VALUES ('review_type','review_type','review_category','Type',true,0,0);
      INSERT INTO supplier_services(id,supplier_id,category_code,state,reference_rate_minor,turnaround_hours,created_at,updated_at,position)
        VALUES ('review_service','review_supplier','review_category','live',1000,24,now(),now(),0);
      INSERT INTO supplier_catalog_items(id,supplier_id,supplier_service_id,subcategory_code,name,base_price_minor,active,sort_order,created_at,updated_at)
        VALUES ('live','review_supplier','review_service','review_type','Listing',1000,true,0,now(),now()),
               ('hidden','review_supplier','review_service','review_type','Listing',1000,false,1,now(),now());
    `);
    await runner(migrationOptions(schema, "up", 1, client));
    assert.deepEqual((await client.query("SELECT id,review_status FROM supplier_catalog_items ORDER BY id")).rows,
      [{ id: "hidden", review_status: "pending" }, { id: "live", review_status: "approved" }]);
    await client.query(`INSERT INTO supplier_catalog_items(id,supplier_id,supplier_service_id,subcategory_code,name,base_price_minor,sort_order,created_at,updated_at)
      VALUES ('new','review_supplier','review_service','review_type','Listing',1000,2,now(),now())`);
    assert.equal((await client.query("SELECT review_status FROM supplier_catalog_items WHERE id='new'")).rows[0].review_status, "pending");
    await assert.rejects(client.query("UPDATE supplier_catalog_items SET review_status='needs_revision' WHERE id='new'"), error => error.code === "23514");
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /listing reviews exist/);
    await client.query("ROLLBACK");
  });
});


test("issue-report priority migration defaults existing reports to unpinned and preserves workflow", { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t, async ({schema,client}) => {
    await runner({...migrationOptions(schema,"up",1791975800000,client), timestamp:true});
    await client.query(`INSERT INTO issue_reports(id,issue,status,published_in,tracker_issue_url)
      VALUES ('11111111-1111-4111-8111-111111111111','Keep existing metadata','published','10-13-2026','https://github.com/gridgoph/gridgo-web/issues/1')`);
    // Exercise this migration's rollback without crossing later forward-only boundaries.
    await runner({...migrationOptions(schema,"up",1791976000000,client), timestamp:true});
    const row = (await client.query("SELECT priority,status,published_in,tracker_issue_url FROM issue_reports")).rows[0];
    assert.deepEqual(row,{priority:false,status:'published',published_in:'10-13-2026',tracker_issue_url:'https://github.com/gridgoph/gridgo-web/issues/1'});
    await client.query("UPDATE issue_reports SET priority=true");
    await runner(migrationOptions(schema,"down",1,client));
    assert.equal((await client.query("SELECT status FROM issue_reports")).rows[0].status,'published');
    assert.equal((await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='issue_reports' AND column_name='priority'", [schema])).rowCount, 0);
  });
});

test('bracket migration freezes legacy carts and open quotes before an audited settings activation', { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t,async ({schema,client})=>{
    await runner({...migrationOptions(schema,'up',1792029000000,client),timestamp:true});
    const { defaultOperationalSettings } = await import('../src/operational-model.js');
    await client.query('INSERT INTO platform_settings(singleton,version,settings) VALUES(true,42,$1)',[defaultOperationalSettings()]);
    await client.query(`
      INSERT INTO users(id,clerk_user_id,email,name,role,account_type,verification_status,created_at,position) VALUES
        ('fee_client','fee_c','fee_c@test.invalid','Client','client','individual',NULL,now(),0),
        ('fee_shop','fee_s','fee_s@test.invalid','Shop','supplier',NULL,'approved',now(),1);
      INSERT INTO taxonomy_categories(id,code,name,active,sort_order,position) VALUES('fee_cat','fee_cat','Category',true,0,0);
      INSERT INTO taxonomy_subcategories(id,code,category_code,name,active,sort_order,position) VALUES('fee_sub','fee_sub','fee_cat','Subcategory',true,0,0);
      INSERT INTO supplier_services(id,supplier_id,category_code,state,reference_rate_minor,turnaround_hours,created_at,updated_at,position)
        VALUES('fee_service','fee_shop','fee_cat','live',200000,24,now(),now(),0);
      INSERT INTO supplier_catalog_items(id,supplier_id,supplier_service_id,subcategory_code,name,base_price_minor,sort_order,created_at,updated_at)
        VALUES('fee_item','fee_shop','fee_service','fee_sub','Item',200000,0,now(),now());
      INSERT INTO client_carts(id,client_id,created_at,updated_at,deadline) VALUES('fee_cart','fee_client',now(),now(),'2026-12-01T00:00:00Z');
      INSERT INTO client_cart_lines(id,cart_id,supplier_id,catalog_item_id,quantity,sort_order,created_at,updated_at)
        VALUES('fee_line','fee_cart','fee_shop','fee_item',1,0,now(),now());
      INSERT INTO orders(id,client_id,state,created_at,updated_at,position,data)
        VALUES('fee_quote','fee_client','awaiting_checkout',now(),now(),0,'{"pendingQuote":{"version":1,"supplierSubtotalMinor":200000}}');
    `);
    await runner({...migrationOptions(schema,'up',1792037400000,client),timestamp:true});
    const settings=(await client.query('SELECT * FROM platform_settings')).rows[0];
    assert.equal(settings.version,43);
    assert.equal(settings.settings.serviceFeeSchedule.version,2);
    const cart=(await client.query('SELECT service_fee_snapshot FROM client_cart_lines')).rows[0].service_fee_snapshot;
    assert.deepEqual(cart,{groupKey:['fee_shop','2026-12-01T00:00:00.000Z'],schedule:{version:1,rateBps:1000}});
    const quote=(await client.query('SELECT data FROM orders')).rows[0].data.pendingQuote;
    assert.deepEqual(quote.serviceFeeSchedule,{version:1,rateBps:1000});
    const audit=(await client.query("SELECT data FROM audit_log WHERE id='aud_service_fee_brackets_1792037400000'")).rows[0].data;
    assert.equal(audit.detail.previous.serviceFeeRateBps,1000);
    assert.equal(audit.detail.current.serviceFeeSchedule.version,2);
    const fees=await client.query('SELECT gridgo_service_fee(n,$1) AS fee FROM unnest(ARRAY[0,1,199900,200000,500000,2000000,5000000]::numeric[]) n',[settings.settings.serviceFeeSchedule]);
    assert.deepEqual(fees.rows.map(row=>Number(row.fee)),[0,0,89955,90000,165000,540000,990000]);
    await assert.rejects(client.query("UPDATE platform_settings SET settings=jsonb_set(settings,'{serviceFeeSchedule,brackets,0,rateBps}','10001')"),{code:'23514'});
  });
});

test("checkout-funnel events migration adds and removes its own table only", { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, "up", 1792130000000, client), timestamp: true });
    assert.equal((await client.query("SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1")).rows[0].name, "1792130000000_funnel_events");
    assert.deepEqual((await client.query("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'funnel_events' AND indexname <> 'funnel_events_pkey' ORDER BY indexname")).rows.map(row => row.indexname),
      ['funnel_events_at', 'funnel_events_client_at', 'funnel_events_kind_at']);
    await client.query(`INSERT INTO funnel_events (id, at, client_id, kind) VALUES ('fun_1', now(), 'client_1', 'paid')`);
    await assert.rejects(client.query(`INSERT INTO funnel_events (id, at, client_id, kind) VALUES ('fun_2', now(), 'client_1', 'unknown')`), { code: "23514" });
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query("SELECT to_regclass('funnel_events') AS t")).rows[0].t, null);
    assert.equal((await client.query("SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1")).rows[0].name, "1792120000000_listing_express");
  });
});

test("issue-report triage migration defaults reports to unreviewed, constrains triage, and keeps it on rollback", { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, "up", 1792539400000, client), timestamp: true });
    const report = "22222222-2222-4222-8222-222222222222";
    const other = "33333333-3333-4333-8333-333333333333";
    await client.query(`INSERT INTO issue_reports(id,issue,category,status,published_in,tracker_issue_url,priority)
      VALUES ($1,'Keep existing metadata','bug','published','10-13-2026','https://github.com/gridgoph/gridgo-web/issues/1',true),
             ($2,'Another report',NULL,'new',NULL,NULL,false)`, [report, other]);
    await runner({ ...migrationOptions(schema, "up", 1792600000000, client), timestamp: true });
    assert.equal((await client.query("SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1")).rows[0].name, "1792600000000_issue_report_triage");
    assert.deepEqual((await client.query(`SELECT category,status,published_in,tracker_issue_url,priority,validity,triage_category,labels,
        duplicate_of,triaged_by,triaged_at,ai_reviewed_at,ai_validity,ai_category,ai_labels,ai_duplicate_of,ai_note
      FROM issue_reports WHERE id=$1`, [report])).rows[0], {
      category: "bug", status: "published", published_in: "10-13-2026", tracker_issue_url: "https://github.com/gridgoph/gridgo-web/issues/1",
      priority: true, validity: "unreviewed", triage_category: null, labels: [], duplicate_of: null, triaged_by: null, triaged_at: null,
      ai_reviewed_at: null, ai_validity: null, ai_category: null, ai_labels: [], ai_duplicate_of: null, ai_note: null,
    });
    for (const [assignment, constraint] of [
      ["validity='maybe'", "issue_reports_validity_check"],
      ["triage_category='urgent'", "issue_reports_triage_category_check"],
      ["labels=ARRAY['Has Caps']", "issue_reports_labels_check"],
      ["labels=ARRAY['ok','']", "issue_reports_labels_check"],
      ["labels=ARRAY['ok',NULL]", "issue_reports_labels_check"],
      [`labels=ARRAY[${Array.from({ length: 11 }, (_, n) => `'l${n}'`).join(",")}]`, "issue_reports_labels_check"],
      [`duplicate_of='${other}'`, "issue_reports_duplicate_check"],
      [`validity='duplicate', duplicate_of='${report}'`, "issue_reports_duplicate_check"],
      ["triaged_by='u_ops'", "issue_reports_triaged_check"],
      ["ai_validity='spam'", "issue_reports_ai_review_check"],
      ["ai_validity='unreviewed', ai_reviewed_at=now()", "issue_reports_ai_validity_check"],
      ["ai_note='x'", "issue_reports_ai_review_check"],
      ["ai_reviewed_at=now(), ai_validity='spam', ai_note='  '", "issue_reports_ai_note_check"],
      ["ai_reviewed_at=now(), ai_validity='valid', ai_labels=ARRAY['a b']", "issue_reports_ai_labels_check"],
    ]) {
      await assert.rejects(client.query(`UPDATE issue_reports SET ${assignment} WHERE id=$1`, [report]), new RegExp(constraint), assignment);
    }
    await client.query(`UPDATE issue_reports SET validity='duplicate', duplicate_of=$2, labels=ARRAY['checkout','map-2'],
      triaged_by='u_ops', triaged_at=now(), ai_reviewed_at=now(), ai_validity='duplicate', ai_duplicate_of=$2, ai_note='Same as the other one'
      WHERE id=$1`, [report, other]);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM issue_reports WHERE labels @> ARRAY['map-2']")).rows[0].n, 1);
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /triage exists/);
    await client.query("ROLLBACK");
    await client.query(`UPDATE issue_reports SET validity='unreviewed', duplicate_of=NULL, labels='{}', triaged_by=NULL, triaged_at=NULL,
      ai_reviewed_at=NULL, ai_validity=NULL, ai_duplicate_of=NULL, ai_note=NULL`);
    await runner(migrationOptions(schema, "down", 1, client));
    assert.equal((await client.query(`SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='issue_reports' AND (column_name IN ('validity','labels','triaged_at') OR column_name LIKE 'ai\\_%')`, [schema])).rows[0].n, 0);
    assert.equal((await client.query("SELECT to_regprocedure('issue_report_labels_valid(text[])') AS f")).rows[0].f, null);
    assert.deepEqual((await client.query("SELECT status,priority,tracker_issue_url FROM issue_reports WHERE id=$1", [report])).rows[0],
      { status: "published", priority: true, tracker_issue_url: "https://github.com/gridgoph/gridgo-web/issues/1" });
  });
});

test('separate shop deliveries keep every existing cart grouped as it was by shop and date', { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, 'up', 1793610000000, client), timestamp: true });
    await client.query(`
      INSERT INTO users(id,clerk_user_id,email,name,role,account_type,verification_status,created_at,position) VALUES
        ('dl_client','dl_c','dl_c@test.invalid','Client','client','individual',NULL,now(),0),
        ('dl_shop','dl_s','dl_s@test.invalid','Shop','supplier',NULL,'approved',now(),1),
        ('dl_shop2','dl_s2','dl_s2@test.invalid','Shop 2','supplier',NULL,'approved',now(),2);
      INSERT INTO taxonomy_categories(id,code,name,active,sort_order,position) VALUES('dl_cat','dl_cat','Category',true,0,0);
      INSERT INTO taxonomy_subcategories(id,code,category_code,name,active,sort_order,position) VALUES('dl_sub','dl_sub','dl_cat','Subcategory',true,0,0);
      INSERT INTO supplier_services(id,supplier_id,category_code,state,reference_rate_minor,turnaround_hours,created_at,updated_at,position) VALUES
        ('dl_service','dl_shop','dl_cat','live',1000,24,now(),now(),0),('dl_service2','dl_shop2','dl_cat','live',1000,24,now(),now(),1);
      INSERT INTO supplier_catalog_items(id,supplier_id,supplier_service_id,subcategory_code,name,base_price_minor,sort_order,created_at,updated_at) VALUES
        ('dl_item','dl_shop','dl_service','dl_sub','Item',1000,0,now(),now()),('dl_item2','dl_shop2','dl_service2','dl_sub','Item',1000,0,now(),now());
      INSERT INTO orders(id,client_id,state,created_at,updated_at,position,data)
        VALUES('dl_order','dl_client','awaiting_checkout',now(),now(),0,'{}');
      INSERT INTO client_carts(id,client_id,state,created_at,updated_at,deadline,checked_out_order_id,checked_out_at) VALUES
        ('dl_mixed','dl_client','draft',now(),now(),NULL,NULL,NULL),('dl_paid','dl_client','checked_out',now(),now(),NULL,'dl_order',now()),
        ('dl_default','dl_client','draft',now(),now(),'2026-12-01T00:00:00Z',NULL,NULL);
      INSERT INTO client_cart_lines(id,cart_id,supplier_id,catalog_item_id,quantity,sort_order,created_at,updated_at,deadline) VALUES
        ('m1','dl_mixed','dl_shop','dl_item',1,0,now(),now(),'2026-12-05T00:00:00Z'),
        ('m2','dl_mixed','dl_shop','dl_item',1,1,now(),now(),'2026-12-03T00:00:00Z'),
        ('m3','dl_mixed','dl_shop','dl_item',1,2,now(),now(),'2026-12-05T00:00:00Z'),
        ('m4','dl_mixed','dl_shop','dl_item',1,3,now(),now(),NULL),
        ('m5','dl_mixed','dl_shop2','dl_item2',1,4,now(),now(),'2026-12-09T00:00:00Z'),
        ('p1','dl_paid','dl_shop','dl_item',1,0,now(),now(),'2026-12-03T00:00:00Z'),
        ('p2','dl_paid','dl_shop','dl_item',1,1,now(),now(),'2026-12-04T00:00:00Z'),
        ('d1','dl_default','dl_shop','dl_item',1,0,now(),now(),NULL),
        ('d2','dl_default','dl_shop','dl_item',1,1,now(),now(),'2026-12-01T00:00:00Z');
    `);
    await runner({ ...migrationOptions(schema, 'up', 1793630000000, client), timestamp: true });
    const rows = (await client.query('SELECT id,cart_id,supplier_id,deadline,delivery_key FROM client_cart_lines ORDER BY cart_id,sort_order')).rows;
    const key = Object.fromEntries(rows.map(row => [row.id, row.delivery_key]));
    // The earliest-dated group at each shop stays the main delivery.
    assert.equal(key.m2, null);
    assert.equal(key.m5, null);
    assert.equal(key.p1, null);
    assert.equal(key.d1, null);
    assert.equal(key.d2, null, 'the cart default date and an equal explicit date were one group');
    assert.match(key.m1, /^dlv_m[0-9a-f]{24}$/);
    assert.equal(key.m3, key.m1);
    assert.match(key.m4, /^dlv_m/);
    assert.notEqual(key.m4, key.m1);
    assert.match(key.p2, /^dlv_m/, 'checked-out carts read back as they were paid');
    const { cartGroups } = await import('../src/cart-groups.js');
    const regroup = (cartId) => cartGroups({ deadline: cartId === 'dl_default' ? '2026-12-01T00:00:00Z' : null },
      rows.filter(row => row.cart_id === cartId).map(row => ({ id: row.id, supplierId: row.supplier_id, deadline: row.deadline,
        ...(row.delivery_key ? { deliveryKey: row.delivery_key } : {}) }))).map(group => group.lines.map(line => line.id));
    assert.deepEqual(regroup('dl_mixed'), [['m1', 'm3'], ['m2'], ['m4'], ['m5']]);
    assert.deepEqual(regroup('dl_paid'), [['p1'], ['p2']]);
    assert.deepEqual(regroup('dl_default'), [['d1', 'd2']]);
    await assert.rejects(client.query("UPDATE client_cart_lines SET delivery_key='bad key' WHERE id='m1'"), { code: '23514' });
    await client.query("UPDATE client_cart_lines SET delivery_key='dlv_0a1b2c3d4e5f' WHERE id='d2'");
    await assert.rejects(runner(migrationOptions(schema, 'down', 1, client)), /separate deliveries/);
    await client.query('ROLLBACK');
    await client.query("UPDATE client_cart_lines SET delivery_key=NULL WHERE id='d2'");
    await runner(migrationOptions(schema, 'down', 1, client));
    assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema=$1 AND table_name='client_cart_lines' AND column_name='delivery_key'", [schema])).rowCount, 0);
  });
});

test('sample first starts every listing without a sample and keeps a held batch price immutable', { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, 'up', 1793630000000, client), timestamp: true });
    await client.query(`
      INSERT INTO users(id,clerk_user_id,email,name,role,account_type,verification_status,created_at,position) VALUES
        ('sf_client','sf_c','sf_c@test.invalid','Client','client','individual',NULL,now(),0),
        ('sf_shop','sf_s','sf_s@test.invalid','Shop','supplier',NULL,'approved',now(),1);
      INSERT INTO taxonomy_categories(id,code,name,active,sort_order,position) VALUES('sf_cat','sf_cat','Category',true,0,0);
      INSERT INTO taxonomy_subcategories(id,code,category_code,name,active,sort_order,position) VALUES('sf_sub','sf_sub','sf_cat','Subcategory',true,0,0);
      INSERT INTO supplier_services(id,supplier_id,category_code,state,reference_rate_minor,turnaround_hours,created_at,updated_at,position) VALUES
        ('sf_service','sf_shop','sf_cat','live',1000,24,now(),now(),0);
      INSERT INTO supplier_catalog_items(id,supplier_id,supplier_service_id,subcategory_code,name,base_price_minor,sort_order,created_at,updated_at) VALUES
        ('sf_item','sf_shop','sf_service','sf_sub','Item',1000,0,now(),now());
      INSERT INTO orders(id,client_id,state,created_at,updated_at,position,data) VALUES
        ('sf_sample','sf_client','delivered',now(),now(),0,'{}'),('sf_batch','sf_client','awaiting_checkout',now(),now(),1,'{}');
    `);
    await runner({ ...migrationOptions(schema, 'up', 1793650000000, client), timestamp: true });
    assert.deepEqual((await client.query("SELECT sample_available, sample_price_minor FROM supplier_catalog_items WHERE id='sf_item'")).rows[0],
      { sample_available: false, sample_price_minor: null });
    await assert.rejects(client.query("UPDATE supplier_catalog_items SET sample_available=true WHERE id='sf_item'"), { code: '23514' });
    await assert.rejects(client.query("UPDATE supplier_catalog_items SET sample_price_minor=0 WHERE id='sf_item'"), { code: '23514' });
    await client.query("UPDATE supplier_catalog_items SET sample_available=true, sample_price_minor=5000 WHERE id='sf_item'");
    await client.query(`INSERT INTO sample_batch_drafts(id,client_id,supplier_id,catalog_item_id,sample_order_id,status,hold_days,batch,held_pricing,created_at,updated_at)
      VALUES('sbd_one','sf_client','sf_shop','sf_item','sf_sample','awaiting_sample',14,'{"quantity":100}','{"basePriceMinor":1000}',now(),now())`);
    await assert.rejects(client.query(`UPDATE sample_batch_drafts SET held_pricing='{"basePriceMinor":900}' WHERE id='sbd_one'`), /held pricing/);
    await assert.rejects(client.query("UPDATE sample_batch_drafts SET status='ordered', batch_order_id=NULL WHERE id='sbd_one'"), { code: '23514' });
    await assert.rejects(client.query("UPDATE sample_batch_drafts SET status='approved' WHERE id='sbd_one'"), { code: '23514' });
    await client.query(`UPDATE sample_batch_drafts SET status='approved', approval='{"method":"tick"}',
      sample_delivered_at='2026-11-01T00:00:00Z', held_until='2026-11-15T00:00:00Z' WHERE id='sbd_one'`);
    await assert.rejects(client.query("UPDATE sample_batch_drafts SET held_until='2026-12-15T00:00:00Z' WHERE id='sbd_one'"), /written once/);
    await client.query("UPDATE sample_batch_drafts SET status='ordered', batch_order_id='sf_batch' WHERE id='sbd_one'");
    await assert.rejects(client.query(`INSERT INTO client_carts(id,client_id,state,created_at,updated_at) VALUES('sf_cart','sf_client','draft',now(),now());
      INSERT INTO client_cart_lines(id,cart_id,supplier_id,catalog_item_id,quantity,sort_order,created_at,updated_at,sample_batch_draft_id)
      VALUES('sf_line','sf_cart','sf_shop','sf_item',1,0,now(),now(),'sbd_one')`), { code: '23514' });
    await client.query('BEGIN');
    await assert.rejects(runner(migrationOptions(schema, 'down', 1, client)), /samples are offered/);
    await client.query('ROLLBACK');
    await client.query("DELETE FROM sample_batch_drafts; UPDATE supplier_catalog_items SET sample_available=false");
    await runner(migrationOptions(schema, 'down', 1, client));
    assert.equal((await client.query("SELECT to_regclass($1) AS t", [`${schema}.sample_batch_drafts`])).rows[0].t, null);
    assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema=$1 AND table_name='supplier_catalog_items' AND column_name LIKE 'sample%'", [schema])).rowCount, 0);
  });
});

test('Express Ask price upgrades populated settings and preserves open price cards', { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, 'up', 1796278800000, client), timestamp: true });
    const offerId = 'f42b81b6-9f89-4b80-a38f-a772b5c63016';
    const discussion = {
      status: 'price_sent', supplierId: 'shop', listedPrintingMinor: 1800,
      startedAt: '2026-12-03T01:00:00Z', deadlineAt: '2026-12-03T01:05:00Z',
      offer: { id: offerId, source: 'discussion', oldPrice: { printingMinor: 1800 },
        newPrice: { printingMinor: 2400, gridgoFeeMinor: 500 }, totalMinor: 2900 },
    };
    const settings = { expressDeliveryMinimumMinor: 6200, expressCheckout: { feeMinimumMinor: 500, feeRateBps: 2000 } };
    await client.query('INSERT INTO platform_settings (singleton, version, settings) VALUES (true, 45, $1)', [settings]);
    await client.query(`
      INSERT INTO users (id, clerk_user_id, email, name, role, account_type, verification_status, created_at, position)
        VALUES ('client','clerk_client','client@test.invalid','Client','client','individual',NULL,now(),0),
               ('shop','clerk_shop','shop@test.invalid','Shop','supplier',NULL,'approved',now(),1);
      INSERT INTO taxonomy_categories (id, code, name, active, sort_order, position)
        VALUES ('docs','document_publication','Documents',true,0,0);
      INSERT INTO taxonomy_subcategories (id, code, category_code, name, active, sort_order, position)
        VALUES ('print','document_printing','document_publication','Printing',true,0,0);
      INSERT INTO supplier_services (id, supplier_id, category_code, state, reference_rate_minor, turnaround_hours, created_at, updated_at, position)
        VALUES ('service','shop','document_publication','live',300,1,now(),now(),0);
      INSERT INTO supplier_catalog_items (id, supplier_id, supplier_service_id, subcategory_code, name, base_price_minor, pricing_unit, express, sort_order, created_at, updated_at)
        VALUES ('listing','shop','service','document_printing','Documents',300,'per_page',true,0,now(),now());
      INSERT INTO supplier_catalog_express_prices (catalog_item_id, paper_size, tier_code, price_minor)
        VALUES ('listing','a4','bw',300);
    `);
    await client.query(`
      INSERT INTO orders (id, client_id, supplier_id, state, supplier_subtotal_minor, subtotal_minor, service_fee_minor, total_minor, created_at, updated_at, position, data)
        VALUES ('discussion','client','shop','supplier_assigned',1800,1800,500,2300,now(),now(),0,$1)
    `, [{
      orderType: 'express',
      expressOrder: { version: 1, acceptFlow: 2, originalSupplierId: 'shop', handoverVersion: 2, priceDiscussion: discussion,
        printSettings: [{ paper: 'a4', colour: 'bw', sides: 'one', copies: 2, pages: { printed: 3 } }] },
      shopAcceptance: { status: 'discussing' },
    }]);
    await client.query("INSERT INTO client_shop_chat_threads (order_id) VALUES ('discussion')");
    await client.query(`
      INSERT INTO client_shop_chat_messages (id, order_id, supplier_id, sender_user_id, sender_role, original_body, masked_body, system_event)
        VALUES ($1,'discussion','shop','shop','supplier','Price sent','Price sent','price_offer')
    `, [offerId]);

    const snapshot = async () => (await client.query(`
      SELECT to_jsonb(o) AS "order", to_jsonb(m) AS message, to_jsonb(i) AS listing, to_jsonb(p) AS price
      FROM orders o
      JOIN client_shop_chat_messages m ON m.order_id = o.id
      CROSS JOIN supplier_catalog_items i
      JOIN supplier_catalog_express_prices p ON p.catalog_item_id = i.id
      WHERE o.id = 'discussion' AND i.id = 'listing'
    `)).rows[0];
    const before = await snapshot();
    assert.ok(before);
    await runner({ ...migrationOptions(schema, 'up', 1796282400000, client), timestamp: true });
    assert.deepEqual((await client.query('SELECT version, settings FROM platform_settings')).rows[0], {
      version: 45, settings: { ...settings, expressAskPriceVisible: false, expressAskPriceAutoLive: false },
    });
    const after = await snapshot();
    assert.deepEqual(after, before);
    await assert.rejects(client.query("UPDATE platform_settings SET settings = settings || '{\"expressAskPriceAutoLive\":\"false\"}'"),
      { code: '23514', constraint: 'platform_settings_express_ask_price_check' });
    await assert.rejects(client.query(`
      UPDATE orders SET data = jsonb_set(data, '{expressOrder,priceDiscussion,offer,totalMinor}', '5000') WHERE id = 'discussion'
    `), /invalid Express price discussion transition/);
    const resolved = await client.query(`
      UPDATE orders SET data = jsonb_set(jsonb_set(data, '{expressOrder,priceDiscussion,status}', '"disagreed"'),
        '{shopAcceptance,status}', '"withdrawn"') WHERE id = 'discussion'
      RETURNING data #> '{expressOrder,priceDiscussion}' AS discussion
    `);
    assert.deepEqual(resolved.rows[0].discussion, { ...discussion, status: 'disagreed' });
  });
});

test('Supplier service stops backfill one stop per shop that staff stopped and did not reinstate, and rerun safely', { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, 'up', 1796447400000, client), timestamp: true });
    const shops = ['suspended', 'badday', 'resubmitted', 'restored', 'account', 'deleted_known', 'deleted_case', 'published', 'restopped', 'other_line', 'ambiguous', 'clean',
      'tagged_sibling', 'legacy_deleted', 'sibling_deleted', 'unknown_tag', 'unknown_change', 'unknown_cleared'];
    await client.query(`
      INSERT INTO users (id, clerk_user_id, email, name, role, account_type, verification_status, created_at, position)
        SELECT shop, 'clerk_' || shop, shop || '@test.invalid', 'Shop', 'supplier', NULL, 'approved', now(), ordinality
        FROM unnest($1::text[]) WITH ORDINALITY AS shop;
      INSERT INTO users (id, clerk_user_id, email, name, role, account_type, verification_status, created_at, position)
        VALUES ('ops','clerk_ops','ops@test.invalid','Ops','ops_admin',NULL,NULL,now(),100),
               ('helper','clerk_helper','helper@test.invalid','Helper','client','individual',NULL,now(),101);
      INSERT INTO user_role_memberships (user_id, role, created_at) SELECT shop, 'supplier', now() FROM unnest($1::text[]) shop;
      INSERT INTO user_role_memberships (user_id, role, created_at) VALUES ('ops','ops_admin',now());
      -- The helper works for two shops, so its deletions name no single shop.
      INSERT INTO shop_memberships (shop_id, user_id, role, status, created_at, updated_at) VALUES
        ('ambiguous','helper','staff','active',now(),now()), ('clean','helper','staff','active',now(),now());
      INSERT INTO approval_cases (id, user_id, kind, status, version, application_revision, created_at, updated_at)
        VALUES ('case_account','account','supplier','approved',2,1,now(),now()), ('case_deleted','deleted_case','supplier','approved',2,1,now(),now()),
               ('case_published','published','supplier','approved',2,1,now(),now()),
               ('case_sibling','tagged_sibling','supplier','approved',2,1,now(),now()), ('case_legacy','legacy_deleted','supplier','approved',3,1,now(),now()),
               ('case_sib_del','sibling_deleted','supplier','approved',2,1,now(),now()),
               ('case_unknown','unknown_tag','supplier','approved',2,1,now(),now()), ('case_unknown_cleared','unknown_cleared','supplier','approved',2,1,now(),now());
      INSERT INTO supplier_services (id, supplier_id, category_code, state, reference_rate_minor, turnaround_hours, created_at, updated_at, position, data) VALUES
        ('s_suspended','suspended','marketing_collateral','suspended',0,1,now(),'2026-10-02T00:00:00Z',0,
          '{"suspendedAt":"2026-10-01T03:00:00.000Z","suspendedBy":"ops","suspendReason":"Temporary"}'),
        ('s_suspended_live','suspended','document_publication','live',0,1,now(),now(),1,'{}'),
        ('s_badday','badday','marketing_collateral','suspended',0,1,now(),'2026-10-06T00:00:00Z',2,'{"suspendedAt":"2026-02-30T12:00:00Z"}'),
        ('s_resubmitted','resubmitted','document_publication','pending_verification',0,1,now(),now(),3,'{}'),
        ('s_restored','restored','document_publication','live',0,1,now(),now(),4,'{}'),
        -- The shop edited it after its case's suspension.
        ('s_account','account','marketing_collateral','pending_verification',0,1,'2026-09-01T00:00:00Z','2026-10-09T00:00:00Z',5,
          '{"approvalSuspensionCaseId":"case_account","approvalSuspensionPreviousState":"live"}'),
        ('s_published','published','marketing_collateral','live',0,1,now(),now(),6,'{}'),
        ('s_restopped','restopped','marketing_collateral','pending_verification',0,1,now(),now(),7,'{}'),
        ('s_other_line_a','other_line','marketing_collateral','pending_verification',0,1,now(),now(),8,'{}'),
        ('s_other_line_b','other_line','document_publication','live',0,1,now(),now(),9,'{}'),
        ('s_clean','clean','marketing_collateral','live',0,1,now(),now(),10,'{}'),
        -- One account suspension tagged both lines; the shop resubmitted one.
        ('s_sibling_x','tagged_sibling','marketing_collateral','suspended',0,1,'2026-09-01T00:00:00Z','2026-10-20T00:00:00Z',11,
          '{"approvalSuspensionCaseId":"case_sibling","approvalSuspensionPreviousState":"live","suspendedAt":"2026-10-20T00:00:00.000Z","suspendedBy":"ops","suspendReason":"Sibling hold"}'),
        ('s_sibling_y','tagged_sibling','marketing_collateral','pending_verification',0,1,'2026-09-01T00:00:00Z','2026-10-21T00:00:00Z',12,
          '{"approvalSuspensionCaseId":"case_sibling","approvalSuspensionPreviousState":"live"}'),
        -- One account suspension of two lines; both still suspended at migration.
        ('s_sib_p','sibling_deleted','marketing_collateral','suspended',0,1,'2026-09-01T00:00:00Z','2026-10-01T00:00:00Z',13,
          '{"approvalSuspensionCaseId":"case_sib_del","approvalSuspensionPreviousState":"live","suspendedAt":"2026-10-01T00:00:00.000Z","suspendedBy":"ops","suspendReason":"Pair hold"}'),
        ('s_sib_q','sibling_deleted','marketing_collateral','suspended',0,1,'2026-09-01T00:00:00Z','2026-10-01T00:00:00Z',14,
          '{"approvalSuspensionCaseId":"case_sib_del","approvalSuspensionPreviousState":"live","suspendedAt":"2026-10-01T00:00:00.000Z","suspendedBy":"ops","suspendReason":"Pair hold"}'),
        -- Suspension evidence with no recorded staff suspension time: a tag
        -- whose case has no suspension event.
        ('s_unknown_tag','unknown_tag','marketing_collateral','pending_verification',0,1,'2026-09-01T00:00:00Z','2026-10-09T00:00:00Z',15,
          '{"approvalSuspensionCaseId":"case_unknown","approvalSuspensionPreviousState":"live"}'),
        ('s_unknown_cleared','unknown_cleared','marketing_collateral','pending_verification',0,1,'2026-09-01T00:00:00Z','2026-10-09T00:00:00Z',16,
          '{"approvalSuspensionCaseId":"case_unknown_cleared","approvalSuspensionPreviousState":"live"}'),
        ('s_unknown_cleared_live','unknown_cleared','document_publication','live',0,1,'2026-09-01T00:00:00Z','2026-10-09T00:00:00Z',17,'{}');
      INSERT INTO audit_log (id, at, actor_id, actor_role, action, entity_type, entity_id, position, data) VALUES
        ('a1','2026-10-10T00:00:00Z','ops','ops_admin','supplier_service.suspend','supplier_service','s_resubmitted',0,'{"reason":"Quality"}'),
        ('a2','2026-10-11T00:00:00Z','resubmitted','supplier','supplier_service.submit','supplier_service','s_resubmitted',1,'{}'),
        ('a3','2026-10-10T00:00:00Z','ops','ops_admin','supplier_service.suspend','supplier_service','s_restored',2,'{"reason":"Old"}'),
        ('a4','2026-10-12T00:00:00Z','ops','ops_admin','supplier_service.verify','supplier_service','s_restored',3,'{}'),
        -- The snapshot names the owner of a line its shop has since deleted.
        ('a5','2026-10-13T00:00:00Z','ops','ops_admin','supplier_service.suspend','supplier_service','s_gone_known',4,
          '{"reason":"Known owner","before":{"supplierId":"deleted_known","categoryCode":"document_publication","state":"live"}}'),
        ('a6','2026-10-14T00:00:00Z','helper','supplier','supplier_service.delete','supplier_service','s_gone_known',5,'{}'),
        -- No snapshot and a two-shop deleter: no shop can be named.
        ('a7','2026-10-13T00:00:00Z','ops','ops_admin','supplier_service.suspend','supplier_service','s_gone_ambiguous',6,'{"reason":"Ambiguous"}'),
        ('a8','2026-10-14T00:00:00Z','helper','supplier','supplier_service.delete','supplier_service','s_gone_ambiguous',7,'{}'),
        -- Restored, then stopped again and resubmitted.
        ('a9','2026-10-01T00:00:00Z','ops','ops_admin','supplier_service.suspend','supplier_service','s_restopped',8,'{"reason":"First"}'),
        ('a10','2026-10-02T00:00:00Z','ops','ops_admin','service.restore','supplier_service','s_restopped',9,'{}'),
        ('a11','2026-10-03T00:00:00Z','ops','ops_admin','supplier_service.suspend','supplier_service','s_restopped',10,'{"reason":"Again"}'),
        -- Staff making another line of the shop live lifts the shop's stop.
        ('a12','2026-10-01T00:00:00Z','ops','ops_admin','supplier_service.suspend','supplier_service','s_other_line_a',11,'{"reason":"A"}'),
        ('a13','2026-10-02T00:00:00Z','ops','ops_admin','supplier_service.verify','supplier_service','s_other_line_b',12,'{}'),
        -- A legacy verification suspension writes no line audit; the shop then
        -- deleted the line it suspended, and staff restored the account without lines.
        ('a14','2026-10-20T00:00:00Z','ops','ops_admin','user.verification','user','legacy_deleted',13,
          '{"detail":{"from":"approved","to":"suspended"},"reason":"Legacy hold"}'),
        ('a15','2026-10-21T00:00:00Z','legacy_deleted','supplier','supplier_service.delete','supplier_service','s_legacy',14,
          '{"before":{"id":"s_legacy","supplierId":"legacy_deleted","categoryCode":"marketing_collateral","state":"suspended"}}'),
        ('a16','2026-10-22T00:00:00Z','ops','ops_admin','user.verification','user','legacy_deleted',15,
          '{"detail":{"from":"suspended","to":"approved"},"reason":"Back"}'),
        -- A shop change to a line recorded as suspended, with no staff
        -- suspension on record anywhere.
        ('a17','2026-10-21T00:00:00Z','unknown_change','supplier','supplier_service.delete','supplier_service','s_unknown_change',16,
          '{"before":{"id":"s_unknown_change","supplierId":"unknown_change","state":"suspended"}}'),
        -- The same unknown-time evidence, but staff made a line of the shop live since.
        ('a18','2026-10-23T00:00:00Z','ops','ops_admin','supplier_service.verify','supplier_service','s_unknown_cleared_live',17,'{}');
      INSERT INTO approval_case_events (id, approval_case_id, application_revision, from_status, to_status, actor_user_id, actor_kind, reason, request_id, snapshot, created_at) VALUES
        ('e1','case_deleted',1,'approved','suspended','ops','approver','Account hold','r1','{"action":"suspend","suspendedServiceIds":["s_gone_by_case"]}','2026-10-16T00:00:00Z'),
        ('e2','case_published',1,'approved','suspended','ops','approver','Hold','r2','{"action":"suspend","suspendedServiceIds":["s_published"]}','2026-10-01T00:00:00Z'),
        ('e3','case_published',1,'suspended','approved','ops','approver','Back','r3','{"action":"restore","restoredServiceIds":["s_published"]}','2026-10-02T00:00:00Z'),
        ('e4','case_sibling',1,'approved','suspended','ops','approver','Sibling hold','r4','{"action":"suspend","suspendedServiceIds":["s_sibling_x","s_sibling_y"]}','2026-10-20T00:00:00Z'),
        ('e5','case_legacy',1,'approved','suspended','ops','approver',NULL,'r5','{}','2026-10-20T00:00:00Z'),
        ('e6','case_legacy',1,'suspended','approved','ops','approver',NULL,'r6','{"action":"restore","restoredServiceIds":[]}','2026-10-22T00:00:00Z'),
        ('e7','case_account',1,'approved','suspended','ops','approver','Account tag','r7','{"action":"suspend"}','2026-10-05T00:00:00Z'),
        ('e8','case_sib_del',1,'approved','suspended','ops','approver','Pair hold','r8','{"action":"suspend","suspendedServiceIds":["s_sib_p","s_sib_q"]}','2026-10-01T00:00:00Z');
    `.replace(/\$1/g, `ARRAY[${shops.map(shop => `'${shop}'`).join(',')}]`));
    await runner({ ...migrationOptions(schema, 'up', 1796490000000, client), timestamp: true });
    const stops = async () => (await client.query(`SELECT supplier_id, supplier_service_id,
      to_char(stopped_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS stopped_at, stopped_by, reason, cleared_at IS NOT NULL AS cleared
      FROM supplier_service_stops ORDER BY supplier_id`)).rows;
    const stop = (shop, line, at, by, reason, cleared = false) => ({ supplier_id: shop, supplier_service_id: line, stopped_at: at, stopped_by: by, reason, cleared });
    const first = [
      // Account suspension never restored, then resubmitted by the shop: timed
      // by its case's recorded suspension, never by the shop's later edit.
      stop('account', 's_account', '2026-10-05T00:00:00', 'ops', 'Account tag'),
      // A shaped but impossible date falls back to updated_at.
      stop('badday', 's_badday', '2026-10-06T00:00:00', null, null),
      stop('deleted_case', 's_gone_by_case', '2026-10-16T00:00:00', 'ops', 'Account hold'),
      stop('deleted_known', 's_gone_known', '2026-10-13T00:00:00', 'ops', 'Known owner'),
      // Recovered from the deletion's recorded suspended state, timed and
      // attributed by the legacy verification suspension; an account restore
      // without lines does not clear it.
      stop('legacy_deleted', 's_legacy', '2026-10-20T00:00:00', 'ops', 'Legacy hold'),
      stop('restopped', 's_restopped', '2026-10-03T00:00:00', 'ops', 'Again'),
      stop('resubmitted', 's_resubmitted', '2026-10-10T00:00:00', 'ops', 'Quality'),
      // A shop with a live line and a suspended one is stopped as a whole.
      stop('sibling_deleted', 's_sib_p', '2026-10-01T00:00:00', 'ops', 'Pair hold'),
      stop('suspended', 's_suspended', '2026-10-01T03:00:00', 'ops', 'Temporary'),
      stop('tagged_sibling', 's_sibling_x', '2026-10-20T00:00:00', 'ops', 'Sibling hold'),
      // Unknown-time evidence and no staff clearance on record: blocked, with
      // the earliest-time marker. unknown_cleared has a clearance: no stop.
      stop('unknown_change', 's_unknown_change', '1970-01-01T00:00:00', null, null),
      stop('unknown_tag', 's_unknown_tag', '1970-01-01T00:00:00', null, null),
    ];
    assert.deepEqual(await stops(), first);
    // The stop outlives its line and cannot claim a clearing actor without a time.
    await client.query("DELETE FROM supplier_services WHERE id = 's_suspended'");
    assert.equal((await client.query("SELECT count(*)::int AS n FROM supplier_service_stops WHERE supplier_id = 'suspended'")).rows[0].n, 1);
    await assert.rejects(client.query("UPDATE supplier_service_stops SET cleared_by = 'ops' WHERE supplier_id = 'account'"), /check constraint/);

    // The post-deploy rerun: nothing changes when nothing happened.
    const { SERVICE_STOP_BACKFILL_SQL } = await import('../migrations/1796490000000_supplier_service_stops.js');
    assert.equal((await client.query(SERVICE_STOP_BACKFILL_SQL)).rowCount, 0);
    assert.deepEqual(await stops(), first);
    // Staff clear one shop (the new server writes the clear and its audit), and
    // the old server suspends a clean shop and a cleared shop during cutover,
    // whose lines the shops then resubmit before the new server serves.
    await client.query(`
      UPDATE supplier_service_stops SET cleared_at = '2026-11-01T00:00:00Z', cleared_by = 'ops' WHERE supplier_id IN ('resubmitted', 'restopped', 'tagged_sibling', 'sibling_deleted', 'unknown_change');
      -- Staff restore one of a pair; the shop then deletes the other, still suspended.
      UPDATE supplier_services SET state = 'live', data = '{}', updated_at = '2026-11-01T00:00:00Z' WHERE id = 's_sib_p';
      DELETE FROM supplier_services WHERE id = 's_sib_q';
      INSERT INTO approval_case_events (id, approval_case_id, application_revision, from_status, to_status, actor_user_id, actor_kind, reason, request_id, snapshot, created_at)
        VALUES ('e9','case_sib_del',1,'suspended','approved','ops','approver','Back','r9','{"action":"restore","restoredServiceIds":["s_sib_p"]}','2026-11-01T00:00:00Z');
      UPDATE supplier_services SET state = 'live', data = '{}', updated_at = '2026-11-01T00:00:00Z' WHERE id = 's_sibling_x';
      -- A routine shop edit of the still-tagged sibling after the clear.
      UPDATE supplier_services SET updated_at = '2026-11-05T00:00:00Z' WHERE id = 's_sibling_y';
      INSERT INTO audit_log (id, at, actor_id, actor_role, action, entity_type, entity_id, position, data) VALUES
        ('b1','2026-11-01T00:00:00Z','ops','ops_admin','supplier_service.verify','supplier_service','s_resubmitted',20,'{}'),
        ('b2','2026-11-01T00:00:00Z','ops','ops_admin','supplier_service.verify','supplier_service','s_restopped',21,'{}'),
        ('b5','2026-11-01T00:00:00Z','ops','ops_admin','service.restore','supplier_service','s_sibling_x',24,'{}'),
        -- Staff clear the unknown-time shop, then the shop deletes a line still
        -- recorded as suspended: an unknown-time stop never reopens a clear.
        ('b7','2026-11-01T00:00:00Z','ops','ops_admin','supplier_service.verify','supplier_service','s_unknown_change_x',26,
          '{"after":{"supplierId":"unknown_change","state":"live"}}'),
        ('b8','2026-11-03T00:00:00Z','unknown_change','supplier','supplier_service.delete','supplier_service','s_unknown_change_y',27,
          '{"before":{"id":"s_unknown_change_y","supplierId":"unknown_change","state":"suspended"}}'),
        ('b6','2026-11-03T00:00:00Z','sibling_deleted','supplier','supplier_service.delete','supplier_service','s_sib_q',25,
          '{"before":{"id":"s_sib_q","supplierId":"sibling_deleted","state":"suspended"}}'),
        ('b3','2026-11-02T00:00:00Z','ops','ops_admin','supplier_service.suspend','supplier_service','s_clean',22,'{"reason":"Cutover"}'),
        ('b4','2026-11-02T00:00:00Z','ops','ops_admin','supplier_service.suspend','supplier_service','s_restopped',23,'{"reason":"Cutover again"}');
      UPDATE supplier_services SET state = 'pending_verification' WHERE id IN ('s_clean', 's_restopped');
    `);
    assert.equal((await client.query(SERVICE_STOP_BACKFILL_SQL)).rowCount, 2);
    const [account, badday, deletedCase, deletedKnown, legacyDeleted, , , siblingDeleted, suspended, sibling, unknownChange, unknownTag] = first;
    assert.deepEqual(await stops(), [
      account, badday,
      stop('clean', 's_clean', '2026-11-02T00:00:00', 'ops', 'Cutover'),
      deletedCase, deletedKnown, legacyDeleted,
      // Reopened: a stop after the clear.
      stop('restopped', 's_restopped', '2026-11-02T00:00:00', 'ops', 'Cutover again'),
      // Cleared and no stop since: the rerun leaves it cleared.
      stop('resubmitted', 's_resubmitted', '2026-10-10T00:00:00', 'ops', 'Quality', true),
      // Staff cleared it; the shop deleting the other suspended line is no new stop.
      { ...siblingDeleted, cleared: true },
      suspended,
      // Staff cleared it; a shop edit of the tagged sibling is no new stop.
      { ...sibling, cleared: true },
      { ...unknownChange, cleared: true },
      unknownTag,
    ]);
    // Rerun twice more: nothing written, nothing changed.
    const settled = await stops();
    for (const run of [1, 2]) {
      assert.equal((await client.query(SERVICE_STOP_BACKFILL_SQL)).rowCount, 0, `rerun ${run}`);
      assert.deepEqual(await stops(), settled);
    }
  });
});

test("release-track migration keys existing store notices by their old track and keeps that history on rollback", { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, "up", 1796879999999, client), timestamp: true });
    await client.query(`INSERT INTO release_announcements(app,version,channel,announcement) VALUES
      ('rider','1.0.1','apk','{}'),('rider','1.0.1','play','{}'),('rider','1.0.1','ios','{}')`);
    await runner(migrationOptions(schema, "up", 1, client));
    assert.deepEqual((await client.query("SELECT channel, track FROM release_announcements ORDER BY channel")).rows,
      [{ channel: "apk", track: "" }, { channel: "ios", track: "testflight" }, { channel: "play", track: "alpha" }]);
    // A retry of an existing notice still conflicts; a new track of the same version does not.
    await assert.rejects(client.query("INSERT INTO release_announcements(app,version,channel,track,announcement) VALUES ('rider','1.0.1','play','alpha','{}')"), /duplicate key/);
    await client.query("INSERT INTO release_announcements(app,version,channel,track,announcement) VALUES ('rider','1.0.1','play','production','{}')");
    for (const [channel, track] of [["apk", "alpha"], ["play", "testflight"], ["ios", "alpha"]]) {
      await assert.rejects(client.query("INSERT INTO release_announcements(app,version,channel,track,announcement) VALUES ('rider','1.0.2',$1,$2,'{}')", [channel, track]), /release_announcements_track_check/);
    }
    // The API image from before tracks names no track; its insert keeps its old meaning.
    await client.query("INSERT INTO release_announcements(app,version,channel,announcement) VALUES ('rider','1.0.3','apk','{}'),('rider','1.0.3','play','{}'),('rider','1.0.3','ios','{}')");
    assert.deepEqual((await client.query("SELECT channel, track FROM release_announcements WHERE version='1.0.3' ORDER BY channel")).rows,
      [{ channel: "apk", track: "" }, { channel: "ios", track: "testflight" }, { channel: "play", track: "alpha" }]);
    await assert.rejects(client.query("INSERT INTO release_announcements(app,version,channel,announcement) VALUES ('rider','1.0.3','play','{}')"), /duplicate key/);
    await client.query("INSERT INTO release_store_tracks VALUES ('rider','play','production',121,115,now())");
    await assert.rejects(client.query("INSERT INTO release_store_tracks VALUES ('rider','play','alpha',120,121,now())"), /check/);
    await assert.rejects(client.query("INSERT INTO release_store_tracks VALUES ('rider','ios','alpha',120,120,now())"), /check/);
    await client.query("BEGIN");
    await assert.rejects(runner(migrationOptions(schema, "down", 1, client)), /deduplication history must be retained/);
    await client.query("ROLLBACK");
    await client.query("DELETE FROM release_announcements WHERE track = 'production'");
    await runner(migrationOptions(schema, "down", 1, client));
    assert.deepEqual((await client.query("SELECT channel FROM release_announcements ORDER BY channel")).rows.map(row => row.channel), ["apk", "apk", "ios", "ios", "play", "play"]);
    assert.equal((await client.query("SELECT to_regclass('release_store_tracks') AS name")).rows[0].name, null);
  });
});

test("client browser push migration keeps shop rows, the previous image's default and rollback", { skip: !DATABASE_URL }, async t => {
  await withMigrationSchema(t, async ({ schema, client }) => {
    await runner({ ...migrationOptions(schema, "up", 1797503399999, client), timestamp: true });
    await client.query("INSERT INTO users(id,clerk_user_id,email,name,role,verification_status,created_at,position,data) VALUES('u','u','u@test.invalid','T','supplier','pending',now(),0,'{}')");
    const add = (id, role) => client.query(`INSERT INTO web_push_subscriptions(id,endpoint,p256dh,auth,user_id${role ? ",app_role" : ""}) VALUES('${id}','https://web.push.apple.com/${id}','p','a','u'${role ? `,'${role}'` : ""})`);
    const roles = async () => (await client.query("SELECT id, app_role FROM web_push_subscriptions ORDER BY id")).rows.map(row => `${row.id}:${row.app_role}`);
    await add("a_shop");
    await assert.rejects(add("early", "client"), { code: "23514" });
    await runner(migrationOptions(schema, "up", 1, client));
    await add("b_client", "client");
    // The previous API image names no role.
    await add("c_previous_image");
    await assert.rejects(add("rider", "rider"), { code: "23514" });
    assert.deepEqual(await roles(), ["a_shop:supplier", "b_client:client", "c_previous_image:supplier"]);
    await runner(migrationOptions(schema, "down", 1, client));
    assert.deepEqual(await roles(), ["a_shop:supplier", "c_previous_image:supplier"]);
    await assert.rejects(add("late", "client"), { code: "23514" });
  });
});
