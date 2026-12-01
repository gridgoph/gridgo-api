/** Default-preserving Express controls; no order or fee snapshot is rewritten. */
export async function up(pgm) {
  pgm.sql(`
    UPDATE platform_settings SET settings = settings || jsonb_build_object(
      'expressCheckout', jsonb_build_object('shopsPerRound',3,'keepTryingNearbyMinutes',5,'roundTotalUpTo50Centavos',true)
        || COALESCE(settings->'expressCheckout','{}'::jsonb),
      'shopLeaderboard', jsonb_build_object('minimumReviewsForStars',5)
        || COALESCE(settings->'shopLeaderboard','{}'::jsonb)
    );
    ALTER TABLE platform_settings ADD CONSTRAINT express_configurable_rules CHECK (
      (NOT (settings->'expressCheckout') ? 'shopsPerRound' OR (
        jsonb_typeof(settings#>'{expressCheckout,shopsPerRound}') IS NOT DISTINCT FROM 'number'
        AND (settings#>>'{expressCheckout,shopsPerRound}')::numeric BETWEEN 1 AND 20
        AND (settings#>>'{expressCheckout,shopsPerRound}')::numeric = trunc((settings#>>'{expressCheckout,shopsPerRound}')::numeric)))
      AND (NOT (settings->'expressCheckout') ? 'keepTryingNearbyMinutes' OR (
        jsonb_typeof(settings#>'{expressCheckout,keepTryingNearbyMinutes}') IS NOT DISTINCT FROM 'number'
        AND (settings#>>'{expressCheckout,keepTryingNearbyMinutes}')::numeric BETWEEN 1 AND 60
        AND (settings#>>'{expressCheckout,keepTryingNearbyMinutes}')::numeric = trunc((settings#>>'{expressCheckout,keepTryingNearbyMinutes}')::numeric)))
      AND (NOT (settings->'expressCheckout') ? 'roundTotalUpTo50Centavos' OR
        jsonb_typeof(settings#>'{expressCheckout,roundTotalUpTo50Centavos}') IS NOT DISTINCT FROM 'boolean')
      AND (NOT (settings->'shopLeaderboard') ? 'minimumReviewsForStars' OR (
        jsonb_typeof(settings#>'{shopLeaderboard,minimumReviewsForStars}') IS NOT DISTINCT FROM 'number'
        AND (settings#>>'{shopLeaderboard,minimumReviewsForStars}')::numeric BETWEEN 1 AND 10000
        AND (settings#>>'{shopLeaderboard,minimumReviewsForStars}')::numeric = trunc((settings#>>'{shopLeaderboard,minimumReviewsForStars}')::numeric)))
    );
    -- Extend only the allowed increment: 1 means ceil to the nearest centavo.
    -- Preserve all published flat/bracket arithmetic and the existing guards.
    DO $$ DECLARE definition text; updated text; BEGIN
      SELECT pg_get_functiondef('gridgo_service_fee(numeric,jsonb)'::regprocedure) INTO definition;
      updated := replace(definition,'OR step IS DISTINCT FROM 50',
        'OR jsonb_typeof(schedule->''roundTotalUpToMinor'') IS DISTINCT FROM ''number'' OR step IS NULL OR step NOT IN (1,50)');
      IF updated=definition THEN RAISE EXCEPTION 'Express fee increment patch did not apply'; END IF;
      EXECUTE updated;
      SELECT pg_get_functiondef('express_chat_extra_reprice(orders,orders)'::regprocedure) INTO definition;
      updated := replace(definition,'''roundTotalUpToMinor'',50',
        '''roundTotalUpToMinor'',new_order.data#>''{serviceFeeSchedule,roundTotalUpToMinor}''');
      IF updated=definition THEN RAISE EXCEPTION 'Express extras increment patch did not apply'; END IF;
      EXECUTE updated;
    END $$;
  `);
}
export async function down() { throw new Error('Forward-only migration'); }
