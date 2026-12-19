/**
 * A rider on a cash delivery pays the shop from their own cash before pickup,
 * and the cash route records that as the shop_paid journal and releases the
 * single cash_shop stage (docs/CASH_ON_DELIVERY_API.md). The client pays only
 * at the door, so on a whole-order voucher order the release check, written for
 * online orders before cash existed, found no confirmed principal and refused
 * every shop payment.
 *
 * On a cash delivery the cash_shop stage is now measured against the cash the
 * rider actually advanced to the shop in shop_paid; every other released stage
 * keeps the confirmed-payment and GRIDGO-funding limit. validate_cash_order
 * still requires that journal for a released cash stage.
 */
export async function up(pgm) {
  pgm.sql(`DO $patch$ DECLARE definition text; updated text; old_start text; old_end text;
      cash_stage text:='o.payment_plan=''cash_delivery'' AND code=''cash_shop''';
    BEGIN
      SELECT pg_get_functiondef('validate_voucher_allocations()'::regprocedure) INTO definition;
      old_start:='IF whole AND (SELECT COALESCE(sum(amount_minor),0) FROM payout_milestones WHERE order_id=target AND status=''released'') >';
      old_end:='(SELECT 1 FROM order_payments i WHERE i.order_id=target AND i.code=''initial'' AND i.status=''confirmed''))) THEN';
      IF (length(definition)-length(replace(definition,old_start,'')))/length(old_start)<>1
        OR (length(definition)-length(replace(definition,old_end,'')))/length(old_end)<>1 THEN
        RAISE EXCEPTION 'voucher payout funding rule changed; review the cash advance patch';
      END IF;
      updated:=replace(definition,old_start,
        'IF whole AND ((SELECT COALESCE(sum(amount_minor),0) FROM payout_milestones WHERE order_id=target AND status=''released'' AND '||cash_stage||') >
          (SELECT COALESCE(sum(e.amount_minor),0) FROM cash_journals j JOIN cash_entries e ON e.journal_id=j.id
            WHERE o.payment_plan=''cash_delivery'' AND j.order_id=target AND j.kind=''shop_paid'' AND e.account_id LIKE ''shop_cash:%'' AND e.amount_minor>0)
        OR (SELECT COALESCE(sum(amount_minor),0) FROM payout_milestones WHERE order_id=target AND status=''released'' AND NOT ('||cash_stage||')) >');
      updated:=replace(updated,old_end,replace(old_end,'))) THEN',')))) THEN'));
      EXECUTE updated;
    END $patch$;`);
}
export async function down() { throw new Error('Cash voucher advances require a forward migration'); }
