/** Additive display settings; existing orders, drafts and money stay frozen. */
export async function up(pgm) {
  pgm.sql(`
    UPDATE platform_settings SET settings = jsonb_build_object(
      'expressDeliveryMinimumMinor', 5000,
      'paymentGatewayDisplayName', 'Payment gateway'
    ) || settings;
    ALTER TABLE platform_settings ADD CONSTRAINT express_delivery_minimum CHECK (
      NOT settings ? 'expressDeliveryMinimumMinor' OR (
        jsonb_typeof(settings->'expressDeliveryMinimumMinor') = 'number'
        AND (settings->>'expressDeliveryMinimumMinor')::numeric BETWEEN 0 AND 9007199254740991
        AND (settings->>'expressDeliveryMinimumMinor')::numeric = trunc((settings->>'expressDeliveryMinimumMinor')::numeric)
      )
    );
    ALTER TABLE platform_settings ADD CONSTRAINT payment_gateway_display_name CHECK (
      NOT settings ? 'paymentGatewayDisplayName' OR (
        jsonb_typeof(settings->'paymentGatewayDisplayName') = 'string'
        AND length(settings->>'paymentGatewayDisplayName') BETWEEN 1 AND 80
        AND settings->>'paymentGatewayDisplayName' = btrim(settings->>'paymentGatewayDisplayName')
        AND settings->>'paymentGatewayDisplayName' !~ '[[:cntrl:]]'
      )
    );
  `);
}

export async function down() { throw new Error('Forward-only migration'); }
