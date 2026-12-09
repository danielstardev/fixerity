import { expect, test, type Browser, type Page } from '@playwright/test';

/**
 * The required demo scenario, driven through the real UI against the running stack:
 * customer request -> Plumbing JSR -> 3 ranked shops -> Ops neutral pricing -> one proposal ->
 * customer confirms -> shop ACKs -> fake authorization -> job on both dashboards -> shop works the
 * job and invoices -> customer rates -> clock +73h -> captured, transferred, SETTLED.
 * Nothing is edited in the database by hand; the demo clock is moved from the Ops screen.
 */
const PASSWORD = 'demo-password-1';

async function signIn(browser: Browser, role: 'customer' | 'shop' | 'ops', email: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/login');
  if (role !== 'customer') await page.getByTestId(`login-role-${role}`).click();
  await expect(page.getByTestId('login-form')).toHaveAttribute('data-role', role);
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-password').fill(PASSWORD);
  await page.getByTestId('login-submit').click();
  await page.waitForURL(new RegExp(`/${role}/dashboard`));
  await expect(page.getByTestId('demo-banner')).toBeVisible(); // demo mode is always labelled
  return page;
}

const status = (page: Page, id: string) => page.getByTestId(id).first();

test('acceptance: kitchen sink leak from request to SETTLED', async ({ browser }) => {
  const customer = await signIn(browser, 'customer', 'casey@example.test');
  const ops = await signIn(browser, 'ops', 'ops@example.test');
  const shop = await signIn(browser, 'shop', 'shop1@example.test');

  await test.step('guards: a customer cannot open the Operations area', async () => {
    await customer.goto('/ops/queue');
    await expect(customer.getByTestId('not-allowed')).toBeVisible();
  });

  await test.step('customer describes the job; the Customer Agent creates a Plumbing request', async () => {
    await customer.goto('/customer/requests/new');
    // The customer talks to their agent; it asks for the one thing it still needs (the address).
    await customer.getByTestId('agent-input').fill('My kitchen sink is leaking');
    await customer.getByTestId('agent-send').click();
    await expect(customer.getByTestId('agent-message-agent').last()).toContainText('address', { timeout: 30_000 });
    await customer.getByTestId('agent-suggestion-0').click();
    await customer.waitForURL(/\/customer\/requests\/[0-9a-f-]{36}$/);
    await expect(customer.getByText('Plumbing').first()).toBeVisible();
  });
  const requestUrl = customer.url();

  await test.step('matching returns exactly three ranked shops; no proposal before Ops prices it', async () => {
    // Normally a few seconds. If a matching run exceeds its 2-second budget the system retries it
    // automatically after 30 seconds (and says so on screen), so allow for one retry.
    await expect(status(customer, 'jsr-stage')).toHaveAttribute('data-status', 'AWAITING_PRICING', { timeout: 90_000 });
    for (const rank of [1, 2, 3]) await expect(customer.getByTestId(`candidate-row-${rank}`)).toHaveAttribute('data-available', 'true');
    await expect(customer.getByTestId('candidate-row-1')).toContainText('Rainier Plumbing Co');
    await expect(customer.getByTestId('candidate-row-1')).not.toContainText('Not Yet Active');
    await expect(customer.getByTestId('candidates-table')).not.toContainText('Tacoma'); // outside its radius
    await expect(customer.getByTestId('proposal-link')).toHaveCount(0);
  });

  await test.step('Ops applies neutral pricing (no adjustment)', async () => {
    await ops.goto('/ops/pricing');
    await expect(ops.getByTestId('pricing-mode')).toBeVisible();
    await ops.locator('[data-testid^="pricing-no-adjustment-"]').first().click();
    await expect(ops.locator('[data-testid^="pricing-group-"]')).toHaveCount(0);
  });

  await test.step('customer reviews the one actionable proposal and confirms', async () => {
    await expect(status(customer, 'jsr-stage')).toHaveAttribute('data-status', 'PROPOSAL_PENDING');
    await customer.getByTestId('proposal-link').click();
    await customer.waitForURL(/\/customer\/proposals\//);
    await expect(status(customer, 'proposal-status')).toHaveAttribute('data-status', 'PENDING');
    await expect(customer.getByTestId('proposal-price')).toHaveText('$148.50'); // $135.00 work + 10% fee
    await expect(customer.getByTestId('proposal-ceiling')).toContainText('$170.78');
    await expect(customer.getByTestId('alternatives-table')).toBeVisible(); // read-only alternatives
    await customer.getByTestId('proposal-confirm').click();
    await expect(status(customer, 'proposal-status')).toHaveAttribute('data-status', 'CUSTOMER_CONFIRMED');
    await expect(customer.getByTestId('proposal-booked')).toHaveCount(0); // not booked until activation succeeds
  });
  const proposalUrl = customer.url();

  await test.step('the shop sees the pending proposal and acknowledges it', async () => {
    await shop.goto('/shop/proposals');
    const ack = shop.locator('[data-testid^="shop-proposal-ack-"]');
    await expect(ack).toHaveCount(1);
    await ack.click();
    await expect(shop.locator('[data-testid^="shop-proposal-ack-"]')).toHaveCount(0);
  });

  await test.step('payment is authorized (a hold) and the job is booked', async () => {
    await expect(status(customer, 'proposal-status')).toHaveAttribute('data-status', 'ACTIVATED');
    await expect(customer.getByTestId('proposal-booked')).toBeVisible();
    await expect(status(customer, 'payment-status')).toContainText('AUTHORIZED');
  });

  let jobPath = '';
  await test.step('the job appears on both dashboards', async () => {
    await customer.goto('/customer/jobs');
    await expect(customer.locator('[data-testid^="job-row-"]')).toHaveCount(1);
    await shop.goto('/shop/jobs');
    await expect(shop.locator('[data-testid^="job-row-"]')).toHaveCount(1);
    await shop.getByTestId('job-link').first().click();
    await shop.waitForURL(/\/shop\/jobs\/[0-9a-f-]{36}$/);
    jobPath = new URL(shop.url()).pathname.replace('/shop/', '/customer/');
  });

  await test.step('shop acknowledges, arrives, completes and submits the invoice', async () => {
    await expect(status(shop, 'job-status')).toHaveAttribute('data-status', 'ACTIVATED');
    await shop.getByTestId('job-ack').click();
    await expect(status(shop, 'job-status')).toHaveAttribute('data-status', 'ACKNOWLEDGED');
    await shop.getByTestId('job-arrived').click();
    await expect(status(shop, 'job-status')).toHaveAttribute('data-status', 'IN_PROGRESS');
    await shop.getByTestId('job-completed').click();
    await expect(status(shop, 'job-status')).toHaveAttribute('data-status', 'COMPLETED');
    await shop.getByTestId('invoice-desc-0').fill('Replace P-trap and reseal');
    await shop.getByTestId('invoice-amount-0').fill('148.50');
    await shop.getByTestId('invoice-submit').click();
    await expect(shop.getByTestId('invoice-total')).toContainText('$148.50');
  });

  await test.step('customer rates the job', async () => {
    await customer.goto(jobPath);
    await expect(status(customer, 'job-status')).toHaveAttribute('data-status', 'COMPLETED');
    await customer.getByTestId('rate-5').check();
    await customer.getByTestId('rate-submit').click();
    await expect(status(customer, 'job-status')).toHaveAttribute('data-status', 'RATED');
    await expect(status(customer, 'payment-status')).toContainText('AUTHORIZED'); // nothing charged yet
  });

  await test.step('Ops advances the demo clock by 73 hours and runs the timers', async () => {
    await ops.goto('/ops/demo');
    await ops.getByTestId('clock-advance-hours').fill('73');
    await ops.getByTestId('clock-advance-submit').click();
    await expect(ops.getByTestId('clock-offset-hours')).toContainText('73');
    await ops.getByTestId('run-timers').click();
    await expect(ops.getByTestId('run-timers-result')).toContainText('"settlement": 1');
  });

  await test.step('payment is captured and transferred once; the job is SETTLED', async () => {
    await expect(status(customer, 'job-status')).toHaveAttribute('data-status', 'SETTLED');
    await expect(status(customer, 'payment-status')).toContainText('CAPTURED');
    await customer.goto('/customer/payments');
    await customer.getByTestId('receipt-toggle').first().click();
    await expect(customer.getByTestId('receipt-charged')).toContainText('$148.50');
    // running the timers again must not move money a second time
    await ops.getByTestId('run-timers').click();
    await expect(ops.getByTestId('run-timers-result')).toContainText('"settlement": 0');
    await customer.reload();
    await customer.getByTestId('receipt-toggle').first().click();
    await expect(customer.getByTestId('receipt-charged')).toContainText('$148.50');
  });

  await test.step('shop earnings and performance reflect the settled job', async () => {
    await shop.goto('/shop/payments');
    await expect(shop.getByTestId('earnings-transferred')).toContainText('$135.00');
    await expect(shop.getByTestId('earnings-paid-jobs')).toContainText('1');
    await shop.goto('/shop/dashboard');
    await expect(shop.getByTestId('stat-score')).toContainText('8.47'); // EWMA: .85 x 8.2 + .15 x 10
    await expect(shop.getByText('Score · 13 done')).toBeVisible();
  });

  await test.step('state is served from the database: fresh sessions show the same result', async () => {
    const again = await signIn(browser, 'customer', 'casey@example.test');
    await again.goto(jobPath);
    await expect(status(again, 'job-status')).toHaveAttribute('data-status', 'SETTLED');
    await again.goto(new URL(requestUrl).pathname);
    await expect(status(again, 'jsr-stage')).toHaveAttribute('data-status', 'ACTIVATED');
    await again.goto(new URL(proposalUrl).pathname);
    await expect(status(again, 'proposal-status')).toHaveAttribute('data-status', 'ACTIVATED');
  });

  await test.step('Ops resets the demo clock', async () => {
    await ops.getByTestId('clock-reset').click();
    await expect(ops.getByTestId('clock-offset-hours')).toContainText('0');
  });
});
