// Even error.name and error.code may contain provider or request data.
export function reportFailure(
  operation: 'request' | 'authentication' | 'subscriber-admin' | 'sign-up' | 'confirmation' | 'preferences'
    | 'unsubscribe' | 'promo-authorize' | 'promo-audience' | 'promo-send' | 'mail' | 'inquiry'
    | 'supporter-checkout' | 'supporter-webhook' | 'supporter-admin',
  category: 'invalid' | 'storage' | 'delivery' | 'internal',
): void {
  console.error('%s failed: %s', operation, category); // eslint-disable-line no-console
}
