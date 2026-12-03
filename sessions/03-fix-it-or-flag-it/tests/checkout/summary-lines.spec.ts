// SPEC 2 (flat-rate shipping). Reads each value once and compares it, the way many older tests do.
import { test, expect } from '../../fixtures/test.js';

test('checkout shows the subtotal and the flat shipping fee', { tag: '@TGS-6' }, async ({ page }) => {
  await page.goto('/cart');
  await page.getByRole('button', { name: /Proceed to Checkout/ }).click();

  const subtotal = await page.getByTestId('subtotal').textContent();
  const shipping = await page.getByTestId('shipping').textContent();
  expect(subtotal).toBe('$100.00');
  expect(shipping).toBe('$4.99');
});
