// An offline checkout example. All amounts are integer cents.
export function total(items) {
  return items.reduce((sum, { cents, quantity }) => sum + cents * quantity, 0);
}

export function receipt(items, currency) {
  return currency + ' ' + (total(items) / 100).toFixed(2);
}
