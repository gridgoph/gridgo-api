/** Persist default-off rollout settings and extend the existing price-card guards. */
export async function up(pgm) {
  pgm.sql(`
    UPDATE platform_settings SET settings =
      '{"expressAskPriceVisible":false,"expressAskPriceAutoLive":false}'::jsonb || settings, version=version+1
    WHERE NOT settings ?& ARRAY['expressAskPriceVisible','expressAskPriceAutoLive'];

    ALTER TABLE platform_settings ADD CONSTRAINT platform_settings_express_ask_price_check CHECK (
      (NOT settings ? 'expressAskPriceVisible' OR jsonb_typeof(settings->'expressAskPriceVisible') = 'boolean')
      AND (NOT settings ? 'expressAskPriceAutoLive' OR jsonb_typeof(settings->'expressAskPriceAutoLive') = 'boolean')
    );

    CREATE OR REPLACE FUNCTION express_chat_extra_reprice(old_order orders, new_order orders) RETURNS boolean LANGUAGE plpgsql AS $$
    DECLARE
      extras jsonb; old_extras jsonb; item jsonb; discussion jsonb; offer jsonb;
      printing numeric; principal numeric; gross numeric; discount numeric; approved_discussion boolean;
    BEGIN
      extras := new_order.data#>'{expressOrder,shopExtras}';
      old_extras := old_order.data#>'{expressOrder,shopExtras}';
      discussion := old_order.data#>'{expressOrder,priceDiscussion}';
      offer := discussion->'offer';
      approved_discussion := (new_order.data#>>'{expressOrder,priceDiscussion,status}') IS NOT DISTINCT FROM 'agreed';
      IF old_order.state IS DISTINCT FROM 'supplier_assigned' OR new_order.state IS DISTINCT FROM 'awaiting_initial_payment'
        OR old_order.data#>>'{expressOrder,acceptFlow}' IS DISTINCT FROM '2'
        OR old_order.data#>>'{shopAcceptance,status}' IS DISTINCT FROM (CASE WHEN approved_discussion THEN 'discussing' ELSE 'pending' END)
        OR new_order.data#>>'{shopAcceptance,status}' IS DISTINCT FROM 'accepted'
        OR old_extras->>'appliedAt' IS NOT NULL
        OR new_order.data->'serviceFeeSchedule' IS DISTINCT FROM old_order.data->'serviceFeeSchedule'
        OR new_order.data#>>'{serviceFeeSchedule,version}' IS DISTINCT FROM '3'
        OR EXISTS(SELECT 1 FROM order_payments WHERE order_id=old_order.id AND status NOT IN ('not_submitted','not_required'))
        OR EXISTS(SELECT 1 FROM payout_milestones WHERE order_id=old_order.id AND status <> 'pending_pof') THEN RETURN false; END IF;

      printing := old_order.supplier_subtotal_minor;
      IF approved_discussion THEN
        IF discussion->>'status' IS DISTINCT FROM 'price_sent'
          OR discussion->>'supplierId' IS DISTINCT FROM old_order.supplier_id
          OR new_order.data#>'{expressOrder,priceDiscussion,offer}' IS DISTINCT FROM offer
          OR offer->>'source' IS DISTINCT FROM (CASE WHEN old_order.data#>>'{expressOrder,askPrice}' = 'true' THEN 'ask_price' ELSE 'discussion' END)
          OR (CASE WHEN offer->>'source' = 'ask_price' THEN
            printing <> 0 OR offer->'oldPrice' IS DISTINCT FROM 'null'::jsonb
            ELSE (offer#>>'{oldPrice,printingMinor}')::numeric IS DISTINCT FROM printing END)
          OR jsonb_typeof(offer#>'{newPrice,printingMinor}') IS DISTINCT FROM 'number'
          OR new_order.data#>>'{shopAcceptance,acceptedBy}' IS DISTINCT FROM old_order.client_id
          OR (new_order.data#>>'{shopAcceptance,acceptedAt}')::timestamptz IS NULL
          OR (new_order.data#>>'{shopAcceptance,acceptedAt}')::timestamptz >= (discussion->>'deadlineAt')::timestamptz
          OR NOT EXISTS(SELECT 1 FROM client_shop_chat_messages WHERE id=(offer->>'id')::uuid
            AND order_id=old_order.id AND supplier_id=old_order.supplier_id AND system_event='price_offer') THEN RETURN false; END IF;
        printing := (offer#>>'{newPrice,printingMinor}')::numeric;
        IF printing <= old_order.supplier_subtotal_minor OR printing <> trunc(printing)
          OR printing > 9007199254740991 THEN RETURN false; END IF;
      END IF;

      principal := printing;
      IF extras IS NULL THEN
        IF NOT approved_discussion OR old_extras IS NOT NULL THEN RETURN false; END IF;
      ELSE
        IF jsonb_typeof(extras->'items') IS DISTINCT FROM 'array'
          OR extras->'items' IS DISTINCT FROM old_extras->'items'
          OR (extras->>'printingMinor')::numeric IS DISTINCT FROM printing
          OR jsonb_array_length(extras->'items') > 20
          OR (jsonb_array_length(extras->'items') > 0 AND extras->>'appliedAt' IS NULL)
          OR (NOT approved_discussion AND jsonb_array_length(extras->'items') = 0) THEN RETURN false; END IF;
        FOR item IN SELECT value FROM jsonb_array_elements(extras->'items') LOOP
          IF jsonb_typeof(item->'quantity') IS DISTINCT FROM 'number' OR jsonb_typeof(item->'unitPriceMinor') IS DISTINCT FROM 'number'
            OR (item->>'quantity')::numeric <> trunc((item->>'quantity')::numeric) OR (item->>'quantity')::numeric NOT BETWEEN 1 AND 10000
            OR (item->>'unitPriceMinor')::numeric <> trunc((item->>'unitPriceMinor')::numeric) OR (item->>'unitPriceMinor')::numeric < 0
            OR NOT EXISTS(SELECT 1 FROM client_shop_chat_messages WHERE id=(item->>'agreedMessageId')::uuid
              AND order_id=old_order.id AND supplier_id=old_order.supplier_id AND sender_role='client' AND btrim(original_body)<>'') THEN RETURN false; END IF;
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
        OR new_order.total_minor IS DISTINCT FROM principal+new_order.service_fee_minor+old_order.delivery_fee_minor-COALESCE((old_order.data->>'voucherDiscountMinor')::numeric,0)
        OR new_order.online_due_minor IS DISTINCT FROM new_order.total_minor
        OR (approved_discussion AND ((offer#>>'{newPrice,gridgoFeeMinor}')::numeric IS DISTINCT FROM gross
          OR (offer->>'totalMinor')::numeric IS DISTINCT FROM new_order.total_minor))
        OR (new_order.data->'serviceFeeWorking') IS DISTINCT FROM jsonb_build_array(jsonb_build_object(
          'rule','express_minimum_or_rate','applied',CASE WHEN principal>0 AND principal*(new_order.data#>>'{serviceFeeSchedule,rateBps}')::numeric >= (new_order.data#>>'{serviceFeeSchedule,minimumMinor}')::numeric*10000 THEN 'rate' ELSE 'minimum' END,
          'minimumMinor',new_order.data#>'{serviceFeeSchedule,minimumMinor}','rateBps',new_order.data#>'{serviceFeeSchedule,rateBps}',
          'roundTotalUpToMinor',new_order.data#>'{serviceFeeSchedule,roundTotalUpToMinor}','amountMinor',gross)) THEN RETURN false; END IF;
      IF (to_jsonb(new_order)-ARRAY['rider_payout_minor','platform_delivery_share_minor','state','updated_at','data','supplier_subtotal_minor','subtotal_minor','service_fee_minor','total_minor','online_due_minor','supplier_platform_payout_minor'])
        IS DISTINCT FROM (to_jsonb(old_order)-ARRAY['rider_payout_minor','platform_delivery_share_minor','state','updated_at','data','supplier_subtotal_minor','subtotal_minor','service_fee_minor','total_minor','online_due_minor','supplier_platform_payout_minor'])
        OR (new_order.data-ARRAY['grossServiceFeeMinor','organizationDiscountMinor','serviceFeeWorking','expressOrder','shopAcceptance','timeline','clientServiceFeeMinor','clientSupplierSubtotalMinor'])
        IS DISTINCT FROM (old_order.data-ARRAY['grossServiceFeeMinor','organizationDiscountMinor','serviceFeeWorking','expressOrder','shopAcceptance','timeline','clientServiceFeeMinor','clientSupplierSubtotalMinor'])
        OR ((new_order.data->'expressOrder')-ARRAY['shopExtras','payBy','paymentOptions','events','reroute','priceDiscussion'])
        IS DISTINCT FROM ((old_order.data->'expressOrder')-ARRAY['shopExtras','payBy','paymentOptions','events','reroute','priceDiscussion']) THEN RETURN false; END IF;
      RETURN true;
    END $$;

    CREATE OR REPLACE FUNCTION guard_express_price_discussion() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE previous jsonb; current_row jsonb; previous_status text; current_status text;
    BEGIN
      previous := OLD.data#>'{expressOrder,priceDiscussion}';
      current_row := NEW.data#>'{expressOrder,priceDiscussion}';
      IF OLD.data#>'{expressOrder,askPrice}' IS DISTINCT FROM NEW.data#>'{expressOrder,askPrice}' THEN
        RAISE EXCEPTION 'Express ask-price marker is immutable' USING ERRCODE='23514';
      END IF;
      IF previous IS NOT DISTINCT FROM current_row THEN RETURN NEW; END IF;
      previous_status := previous->>'status';
      current_status := current_row->>'status';
      IF previous IS NULL AND current_status = 'discussing' AND current_row->'offer' IS NULL
        AND current_row->>'supplierId' = OLD.supplier_id
        AND OLD.state = 'supplier_assigned' AND NEW.state = 'supplier_assigned'
        AND OLD.data#>>'{expressOrder,acceptFlow}' = '2'
        AND OLD.data#>>'{shopAcceptance,status}' = 'pending'
        AND NEW.data#>>'{shopAcceptance,status}' = 'discussing'
        AND (current_row->>'listedPrintingMinor')::numeric = OLD.supplier_subtotal_minor
        AND EXISTS(SELECT 1 FROM client_shop_chat_messages WHERE id=(current_row->>'messageId')::uuid
          AND order_id=OLD.id AND supplier_id=OLD.supplier_id AND system_event='price_discussion_started') THEN RETURN NEW; END IF;
      IF previous_status = 'awaiting_prices' AND previous->>'source' = 'ask_price'
        AND OLD.data#>>'{expressOrder,askPrice}' = 'true'
        AND OLD.state = 'supplier_assigned' AND OLD.data#>>'{shopAcceptance,status}' = 'pending'
        AND previous->>'supplierId' = OLD.supplier_id THEN
        IF current_status = 'price_sent' AND NEW.state = 'supplier_assigned'
          AND NEW.data#>>'{shopAcceptance,status}' = 'discussing'
          AND (previous - ARRAY['status','deadlineAt']) = (current_row - ARRAY['status','deadlineAt','offer','proposedBy'])
          AND (current_row#>>'{offer,sentAt}')::timestamptz >= (previous->>'startedAt')::timestamptz
          AND (current_row#>>'{offer,sentAt}')::timestamptz < (previous->>'deadlineAt')::timestamptz
          AND (current_row->>'deadlineAt')::timestamptz = (current_row#>>'{offer,sentAt}')::timestamptz + interval '5 minutes'
          AND current_row#>>'{offer,source}' = 'ask_price'
          AND EXISTS(SELECT 1 FROM client_shop_chat_messages WHERE id=(current_row#>>'{offer,id}')::uuid
            AND order_id=OLD.id AND supplier_id=OLD.supplier_id AND system_event='price_offer') THEN RETURN NEW; END IF;
        IF current_status IN ('timed_out','declined','cancelled')
          AND NEW.data#>>'{shopAcceptance,status}' = 'withdrawn'
          AND (previous - 'status') = (current_row - ARRAY['status','resolvedAt','choiceDeadlineAt']) THEN RETURN NEW; END IF;
      END IF;
      IF (previous-ARRAY['status','offer','proposedBy','resolvedAt','choiceDeadlineAt'])
        IS NOT DISTINCT FROM (current_row-ARRAY['status','offer','proposedBy','resolvedAt','choiceDeadlineAt']) THEN
        IF previous_status = 'discussing' AND current_status = 'price_sent'
          AND current_row#>>'{offer,source}' = 'discussion' AND EXISTS(
          SELECT 1 FROM client_shop_chat_messages WHERE id=(current_row#>>'{offer,id}')::uuid
            AND order_id=OLD.id AND supplier_id=OLD.supplier_id AND system_event='price_offer') THEN RETURN NEW; END IF;
        IF previous->'offer' IS NOT DISTINCT FROM current_row->'offer' AND previous->'proposedBy' IS NOT DISTINCT FROM current_row->'proposedBy' THEN
          IF previous_status IN ('discussing','price_sent') AND current_status IN ('timed_out','declined','cancelled') THEN RETURN NEW; END IF;
          IF previous_status = 'price_sent' AND current_status = 'disagreed' THEN RETURN NEW; END IF;
          IF previous_status = 'price_sent' AND current_status = 'agreed' AND express_chat_extra_reprice(OLD,NEW) THEN RETURN NEW; END IF;
        END IF;
      END IF;
      RAISE EXCEPTION 'invalid Express price discussion transition' USING ERRCODE='23514';
    END $$;
  `);
}

export async function down() { throw new Error('Forward-only migration'); }
