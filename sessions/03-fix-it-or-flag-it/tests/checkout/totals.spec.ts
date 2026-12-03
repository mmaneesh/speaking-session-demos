// SPEC 3 (Total = Subtotal + Shipping), written flat: plain locators and three plain assertions.
import { test, expect } from '../../fixtures/test.js';

test('checkout shows the subtotal, shipping and order total', { tag: '@TGS-7' }, async ({ page }) => {
  // Given a customer with the default cart (keyboard $80.00 + mouse $20.00)
  await page.goto('/cart');

  // When they go to checkout
  await page.getByTestId('checkout-btn').click();

  // Then the order summary adds up
  await expect(page.getByTestId('subtotal')).toHaveText('$100.00');
  await expect(page.getByTestId('shipping')).toHaveText('$4.99');
  await expect(page.getByTestId('total')).toHaveText('$104.99');
});
