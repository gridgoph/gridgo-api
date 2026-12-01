export const expressDeliveryMinimumMinor = settings => settings?.expressDeliveryMinimumMinor ?? 5000;
export const paymentGatewayDisplayName = settings => settings?.paymentGatewayDisplayName ?? 'Payment gateway';
// Internal reroutes retain the original rule; JSON requests cannot supply symbols.
export const EXPRESS_DELIVERY_MINIMUM = Symbol('expressDeliveryMinimum');

export function validateExpressDisplaySettings(settings, fail) {
  const minimum = Object.hasOwn(settings || {}, 'expressDeliveryMinimumMinor') ? settings.expressDeliveryMinimumMinor : expressDeliveryMinimumMinor();
  if (!Number.isSafeInteger(minimum) || minimum < 0) fail(400, 'invalid_express_delivery_minimum', 'Use non-negative integer minor units.');
  const label = Object.hasOwn(settings || {}, 'paymentGatewayDisplayName') ? settings.paymentGatewayDisplayName : paymentGatewayDisplayName();
  if (typeof label !== 'string' || !label.trim() || label !== label.trim() || label.length > 80 || /[\u0000-\u001f\u007f]/.test(label)) {
    fail(400, 'invalid_payment_gateway_display_name', 'Use a display name of 1 to 80 characters.');
  }
}
