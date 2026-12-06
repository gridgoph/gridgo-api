/**
 * A shop may lower an unpaid accept-first Express printing price at once (issue 570),
 * behind expressPriceLoweringEnabled (seeded false).
 * One narrow, checked reprice: the same fee arithmetic as an agreed card, an append-only
 * price history, and no change once any payment has started.
 */
export async function up(pgm) {
  pgm.sql(`
    UPDATE platform_settings SET settings = '{"expressPriceLoweringEnabled":false}'::jsonb || settings
    WHERE NOT settings ? 'expressPriceLoweringEnabled';
    ALTER TABLE platform_settings ADD CONSTRAINT platform_settings_express_price_lowering_check CHECK (
      NOT settings ? 'expressPriceLoweringEnabled' OR jsonb_typeof(settings->'expressPriceLoweringEnabled') = 'boolean');

    ALTER TABLE client_shop_chat_messages DROP CONSTRAINT client_shop_chat_messages_system_event_check;
    ALTER TABLE client_shop_chat_messages ADD CONSTRAINT client_shop_chat_messages_system_event_check
      CHECK (system_event IN ('accepted','ready','price_discussion_started','price_offer','price_lowered'));
    -- Each other system line stays once per shop; a shop may lower the price more than once.
    DROP INDEX client_shop_chat_system_once;
    CREATE UNIQUE INDEX client_shop_chat_system_once ON client_shop_chat_messages (order_id, supplier_id, system_event)
      WHERE system_event IS NOT NULL AND system_event <> 'price_lowered';

    CREATE FUNCTION express_price_lowered(old_order orders, new_order orders) RETURNS boolean LANGUAGE plpgsql AS $$
    DECLARE
      old_changes jsonb; new_changes jsonb; entry jsonb; extras jsonb; old_extras jsonb; item jsonb;
      printing numeric; old_printing numeric; principal numeric; gross numeric; discount numeric;
      accepting boolean; open_keys text[]; added integer; recovered jsonb; offer jsonb;
    BEGIN
      old_changes := COALESCE(old_order.data#>'{expressOrder,priceChanges}','[]'::jsonb);
      new_changes := new_order.data#>'{expressOrder,priceChanges}';
      IF jsonb_typeof(old_changes) IS DISTINCT FROM 'array' OR jsonb_typeof(new_changes) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
      added := jsonb_array_length(new_changes) - jsonb_array_length(old_changes);
      IF added = 1 THEN
        IF (new_changes - jsonb_array_length(old_changes)) IS DISTINCT FROM old_changes THEN RETURN false; END IF;
      ELSIF added = 2 AND jsonb_array_length(old_changes) = 0 THEN
        -- A raise agreed on an earlier build is recovered from its accepted card, once.
        recovered := new_changes->0;
        offer := old_order.data#>'{expressOrder,priceDiscussion,offer}';
        IF old_order.data#>>'{expressOrder,priceDiscussion,status}' IS DISTINCT FROM 'agreed'
          OR offer->>'source' IS DISTINCT FROM 'discussion'
          OR recovered->>'direction' IS DISTINCT FROM 'raised' OR recovered->'recovered' IS DISTINCT FROM 'true'::jsonb
          OR recovered->>'id' IS DISTINCT FROM offer->>'id'
          OR recovered->'oldPrintingMinor' IS DISTINCT FROM offer#>'{oldPrice,printingMinor}'
          OR recovered->'newPrintingMinor' IS DISTINCT FROM offer#>'{newPrice,printingMinor}'
          OR recovered->'newTotalMinor' IS DISTINCT FROM offer->'totalMinor' THEN RETURN false; END IF;
      ELSE RETURN false; END IF;
      entry := new_changes->-1;
      accepting := old_order.state = 'supplier_assigned';
      IF entry->>'direction' IS DISTINCT FROM 'lowered'
        OR old_order.data#>>'{expressOrder,acceptFlow}' IS DISTINCT FROM '2'
        OR old_order.data#>>'{expressOrder,askPrice}' IS NOT DISTINCT FROM 'true'
        OR old_order.state NOT IN ('supplier_assigned','awaiting_initial_payment')
        OR new_order.state IS DISTINCT FROM 'awaiting_initial_payment'
        OR old_order.data#>>'{shopAcceptance,status}' IS DISTINCT FROM (CASE WHEN accepting THEN 'discussing' ELSE 'accepted' END)
        OR new_order.data#>>'{shopAcceptance,status}' IS DISTINCT FROM 'accepted'
        OR (NOT accepting AND new_order.data->'shopAcceptance' IS DISTINCT FROM old_order.data->'shopAcceptance')
        OR (accepting AND (old_order.data#>>'{expressOrder,priceDiscussion,status}' NOT IN ('discussing','price_sent')
          OR new_order.data#>>'{expressOrder,priceDiscussion,status}' IS DISTINCT FROM 'lowered'
          OR new_order.data#>>'{shopAcceptance,acceptedBy}' IS NULL
          OR (new_order.data#>>'{shopAcceptance,acceptedAt}')::timestamptz >= (old_order.data#>>'{expressOrder,priceDiscussion,deadlineAt}')::timestamptz))
        OR COALESCE(old_order.data#>'{expressOrder,paymentRelease}','null'::jsonb) <> 'null'::jsonb
        OR COALESCE(old_order.data#>'{expressOrder,paymentReview}','null'::jsonb) <> 'null'::jsonb
        OR COALESCE(old_order.data#>'{expressOrder,paymentStart}','null'::jsonb) <> 'null'::jsonb
        OR COALESCE(old_order.data->'basketId','null'::jsonb) <> 'null'::jsonb
        OR COALESCE(old_order.data->'groupOrder','null'::jsonb) <> 'null'::jsonb
        OR COALESCE(old_order.data->'cash','null'::jsonb) <> 'null'::jsonb
        OR (NOT accepting AND (old_order.data#>>'{expressOrder,payBy}' IS NULL
          OR (entry->>'at')::timestamptz >= (old_order.data#>>'{expressOrder,payBy}')::timestamptz))
        OR (accepting AND (entry->>'at')::timestamptz >= (old_order.data#>>'{expressOrder,priceDiscussion,deadlineAt}')::timestamptz)
        OR NOT EXISTS(SELECT 1 FROM order_payments WHERE order_id=old_order.id AND code='initial' AND status='not_submitted'
          AND COALESCE(data->'submittedAt','null'::jsonb) = 'null'::jsonb)
        OR EXISTS(SELECT 1 FROM order_payments WHERE order_id=old_order.id AND code<>'initial' AND amount_minor <> 0)
        OR new_order.data->'serviceFeeSchedule' IS DISTINCT FROM old_order.data->'serviceFeeSchedule'
        OR new_order.data#>>'{serviceFeeSchedule,version}' IS DISTINCT FROM '3'
        OR EXISTS(SELECT 1 FROM order_payments WHERE order_id=old_order.id
          AND (status NOT IN ('not_submitted','not_required') OR COALESCE(data->'submittedAt','null'::jsonb) <> 'null'::jsonb))
        OR EXISTS(SELECT 1 FROM payout_milestones WHERE order_id=old_order.id AND status <> 'pending_pof')
        -- The change time is required and must be the time of its recorded chat evidence.
        OR jsonb_typeof(entry->'at') IS DISTINCT FROM 'string'
        OR NOT EXISTS(SELECT 1 FROM client_shop_chat_messages WHERE id::text=entry->>'id'
          AND order_id=old_order.id AND supplier_id=old_order.supplier_id AND sender_role='supplier' AND system_event='price_lowered'
          AND created_at = (entry->>'at')::timestamptz) THEN RETURN false; END IF;

      old_extras := old_order.data#>'{expressOrder,shopExtras}';
      extras := new_order.data#>'{expressOrder,shopExtras}';
      old_printing := COALESCE((old_extras->>'printingMinor')::numeric, old_order.supplier_subtotal_minor);
      IF jsonb_typeof(entry->'newPrintingMinor') IS DISTINCT FROM 'number' THEN RETURN false; END IF;
      printing := (entry->>'newPrintingMinor')::numeric;
      IF printing <> trunc(printing) OR printing < 1 OR printing >= old_printing
        OR (old_order.fulfillment_mode = 'delivery'
          AND printing < COALESCE((old_order.data#>>'{expressOrder,deliveryMinimumMinor}')::numeric, 0))
        OR (entry->>'oldPrintingMinor')::numeric IS DISTINCT FROM old_printing
        OR (entry->>'oldTotalMinor')::numeric IS DISTINCT FROM old_order.total_minor THEN RETURN false; END IF;

      principal := printing;
      IF extras IS NULL THEN
        IF old_extras IS NOT NULL THEN RETURN false; END IF;
      ELSE
        IF old_extras IS NULL OR jsonb_typeof(extras->'items') IS DISTINCT FROM 'array'
          OR extras->'items' IS DISTINCT FROM old_extras->'items'
          OR extras->'version' IS DISTINCT FROM old_extras->'version'
          OR (extras->>'printingMinor')::numeric IS DISTINCT FROM printing
          OR (jsonb_array_length(extras->'items') > 0 AND extras->>'appliedAt' IS NULL)
          OR (old_extras->>'appliedAt' IS NOT NULL AND extras->'appliedAt' IS DISTINCT FROM old_extras->'appliedAt') THEN RETURN false; END IF;
        FOR item IN SELECT value FROM jsonb_array_elements(extras->'items') LOOP
          IF jsonb_typeof(item->'quantity') IS DISTINCT FROM 'number' OR jsonb_typeof(item->'unitPriceMinor') IS DISTINCT FROM 'number'
            OR (item->>'quantity')::numeric <> trunc((item->>'quantity')::numeric) OR (item->>'quantity')::numeric NOT BETWEEN 1 AND 10000
            OR (item->>'unitPriceMinor')::numeric <> trunc((item->>'unitPriceMinor')::numeric) OR (item->>'unitPriceMinor')::numeric < 0 THEN RETURN false; END IF;
          principal := principal + (item->>'quantity')::numeric * (item->>'unitPriceMinor')::numeric;
        END LOOP;
      END IF;

      gross := gridgo_service_fee(principal,new_order.data->'serviceFeeSchedule');
      discount := least(gross,floor((principal*COALESCE((old_order.data->>'organizationDiscountRateBps')::numeric,0)+5000)/10000));
      IF new_order.supplier_subtotal_minor IS DISTINCT FROM principal OR new_order.subtotal_minor IS DISTINCT FROM principal
        OR new_order.supplier_platform_payout_minor IS DISTINCT FROM principal
        OR (new_order.data->>'grossServiceFeeMinor')::numeric IS DISTINCT FROM gross
        OR (new_order.data->>'organizationDiscountMinor')::numeric IS DISTINCT FROM discount
        OR new_order.service_fee_minor IS DISTINCT FROM gross-discount-COALESCE((old_order.data->>'memberPerkMinor')::numeric,0)
        OR new_order.service_fee_minor < COALESCE((old_order.data->>'voucherServiceFeeMinor')::numeric,0)
        OR new_order.total_minor IS DISTINCT FROM principal+new_order.service_fee_minor+old_order.delivery_fee_minor-COALESCE((old_order.data->>'voucherDiscountMinor')::numeric,0)
        OR new_order.total_minor <= 0
        OR new_order.online_due_minor IS DISTINCT FROM new_order.total_minor
        OR (entry->>'gridgoFeeMinor')::numeric IS DISTINCT FROM gross
        OR (entry->>'newTotalMinor')::numeric IS DISTINCT FROM new_order.total_minor
        OR (new_order.data->'serviceFeeWorking') IS DISTINCT FROM jsonb_build_array(jsonb_build_object(
          'rule','express_minimum_or_rate','applied',CASE WHEN principal>0 AND principal*(new_order.data#>>'{serviceFeeSchedule,rateBps}')::numeric >= (new_order.data#>>'{serviceFeeSchedule,minimumMinor}')::numeric*10000 THEN 'rate' ELSE 'minimum' END,
          'minimumMinor',new_order.data#>'{serviceFeeSchedule,minimumMinor}','rateBps',new_order.data#>'{serviceFeeSchedule,rateBps}',
          'roundTotalUpToMinor',new_order.data#>'{serviceFeeSchedule,roundTotalUpToMinor}','amountMinor',gross)) THEN RETURN false; END IF;

      open_keys := CASE WHEN accepting THEN ARRAY['shopExtras','paymentOptions','priceChanges','payBy','events','reroute','priceDiscussion']
        ELSE ARRAY['shopExtras','paymentOptions','priceChanges'] END;
      IF (to_jsonb(new_order)-ARRAY['rider_payout_minor','platform_delivery_share_minor','state','updated_at','data','supplier_subtotal_minor','subtotal_minor','service_fee_minor','total_minor','online_due_minor','supplier_platform_payout_minor'])
        IS DISTINCT FROM (to_jsonb(old_order)-ARRAY['rider_payout_minor','platform_delivery_share_minor','state','updated_at','data','supplier_subtotal_minor','subtotal_minor','service_fee_minor','total_minor','online_due_minor','supplier_platform_payout_minor'])
        OR (new_order.data-ARRAY['grossServiceFeeMinor','organizationDiscountMinor','serviceFeeWorking','expressOrder','shopAcceptance','timeline','clientServiceFeeMinor','clientSupplierSubtotalMinor','specialInstructionsAcknowledgement','updatedAt'])
        IS DISTINCT FROM (old_order.data-ARRAY['grossServiceFeeMinor','organizationDiscountMinor','serviceFeeWorking','expressOrder','shopAcceptance','timeline','clientServiceFeeMinor','clientSupplierSubtotalMinor','specialInstructionsAcknowledgement','updatedAt'])
        OR ((new_order.data->'expressOrder')-open_keys) IS DISTINCT FROM ((old_order.data->'expressOrder')-open_keys) THEN RETURN false; END IF;
      RETURN true;
    END $$;

    -- The same money guards that admit an agreed card admit a checked lower price.
    DO $$ DECLARE definition text; updated text; name text; BEGIN
      FOREACH name IN ARRAY ARRAY['protect_committed_order_money','guard_service_fee_snapshot','guard_organization_discount','guard_express_chat_extras'] LOOP
        SELECT pg_get_functiondef((name||'()')::regprocedure) INTO definition;
        updated := regexp_replace(definition,'BEGIN',E'BEGIN\\n      IF TG_OP = ''UPDATE'' AND express_price_lowered(OLD,NEW) THEN RETURN NEW; END IF;');
        IF updated=definition THEN RAISE EXCEPTION 'price lowering guard patch did not apply: %',name; END IF;
        EXECUTE updated;
      END LOOP;

      -- An agreed card appends its own history row.
      SELECT pg_get_functiondef('express_chat_extra_reprice(orders,orders)'::regprocedure) INTO definition;
      updated := replace(definition,'''events'',''reroute'',''priceDiscussion'']','''events'',''reroute'',''priceDiscussion'',''priceChanges'']');
      IF updated=definition THEN RAISE EXCEPTION 'price history reprice patch did not apply'; END IF;
      EXECUTE updated;

      -- An open discussion may close as lowered: the shop accepted at a lower price.
      SELECT pg_get_functiondef('guard_express_price_discussion()'::regprocedure) INTO definition;
      updated := replace(definition,'RAISE EXCEPTION ''invalid Express price discussion transition''',
        E'IF previous_status IN (''discussing'',''price_sent'') AND current_status = ''lowered''\\n'
        || E'        AND (previous - ''status'') = (current_row - ARRAY[''status'',''resolvedAt''])\\n'
        || E'        AND (current_row->>''resolvedAt'')::timestamptz < (previous->>''deadlineAt'')::timestamptz\\n'
        || E'        AND express_price_lowered(OLD,NEW) THEN RETURN NEW; END IF;\\n'
        || E'      RAISE EXCEPTION ''invalid Express price discussion transition''');
      IF updated=definition THEN RAISE EXCEPTION 'price discussion lowering patch did not apply'; END IF;
      EXECUTE updated;
    END $$;

    CREATE FUNCTION guard_express_price_changes() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE old_changes jsonb; new_changes jsonb; entry jsonb; offer jsonb;
    BEGIN
      old_changes := COALESCE(OLD.data#>'{expressOrder,priceChanges}','[]'::jsonb);
      new_changes := COALESCE(NEW.data#>'{expressOrder,priceChanges}','[]'::jsonb);
      IF old_changes IS NOT DISTINCT FROM new_changes THEN RETURN NEW; END IF;
      -- The lowering check owns its own growth rule, including a recovered earlier-build raise.
      IF jsonb_typeof(new_changes) = 'array' AND new_changes->-1->>'direction' = 'lowered'
        AND express_price_lowered(OLD,NEW) THEN RETURN NEW; END IF;
      IF jsonb_typeof(old_changes) = 'array' AND jsonb_typeof(new_changes) = 'array'
        AND jsonb_array_length(new_changes) = jsonb_array_length(old_changes) + 1
        AND (new_changes - jsonb_array_length(old_changes)) = old_changes THEN
        entry := new_changes->-1;
        offer := NEW.data#>'{expressOrder,priceDiscussion,offer}';
        IF entry->>'direction' = 'raised'
          AND OLD.data#>>'{expressOrder,priceDiscussion,status}' = 'price_sent'
          AND NEW.data#>>'{expressOrder,priceDiscussion,status}' = 'agreed'
          AND offer->>'source' = 'discussion' AND entry->>'id' = offer->>'id'
          AND entry->'oldPrintingMinor' = offer#>'{oldPrice,printingMinor}'
          AND entry->'newPrintingMinor' = offer#>'{newPrice,printingMinor}'
          AND (entry->>'oldTotalMinor')::numeric = OLD.total_minor
          AND (entry->>'newTotalMinor')::numeric = NEW.total_minor THEN RETURN NEW; END IF;
      END IF;
      RAISE EXCEPTION 'Express price history is append-only' USING ERRCODE='23514';
    END $$;
    CREATE TRIGGER express_price_changes_guard BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION guard_express_price_changes();
  `);
}

export async function down() { throw new Error('Forward-only migration'); }
