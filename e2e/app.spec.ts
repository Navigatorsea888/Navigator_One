import { expect, test, type Locator, type Page } from '@playwright/test';

const PASSWORD = process.env.ADMIN_PASSWORD || 'Navigator@2026';
const ADMIN = 'admin@navigatorsealand.com';

/** Collects anything that would mean a broken screen: script errors, console errors, 5xx responses. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[134]/.test(m.text())) problems.push(`console: ${m.text()}`); });
  page.on('response', (r) => { if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`); });
  return problems;
}
async function login(page: Page, email = ADMIN) {
  await page.goto('/');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('.topbar')).toBeVisible();
}
async function settled(page: Page) {
  await expect(page.locator('.content .loading')).toHaveCount(0);
}
/** Type into a reference picker and choose the matching option. */
async function pick(page: Page, input: Locator, text: string, option: RegExp | string = text) {
  await input.click();
  await input.fill(text);
  await page.locator('.pop .pop-item').filter({ hasText: option }).first().click();
}
/** Input in a line grid, addressed by section title, row number and column heading. */
async function cell(page: Page, section: string, row: number, column: string): Promise<Locator> {
  const panel = page.locator('.panel.section').filter({ has: page.locator('.sechead h3', { hasText: new RegExp(`^${section}$`) }) });
  const heads = await panel.locator('thead th').allTextContents();
  const idx = heads.findIndex((h) => h.replace(' *', '').trim().toLowerCase() === column.toLowerCase());
  expect(idx, `column ${column} in ${section}`).toBeGreaterThanOrEqual(0);
  return panel.locator('tbody tr').nth(row).locator('td').nth(idx).locator('input, select').first();
}
const action = (page: Page, name: string) => page.locator('.formbar').getByRole('button', { name, exact: true });
const status = (page: Page) => page.locator('.formbar .badge').first();

test.describe('sign-in', () => {
  test('rejects a wrong password and accepts the right one', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle('Navigator One');
    await expect(page.locator('img[alt="Navigator Sea Land"]')).toBeVisible(); // the company's logo
    await expect(page.getByRole('heading', { name: 'Sign in to Navigator One' })).toBeVisible();
    await page.locator('#email').fill(ADMIN);
    await page.locator('#password').fill('wrong-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toContainText(/incorrect|invalid/i);
    await page.locator('#password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.locator('.kpis .kpi').first()).toBeVisible();
    await expect(page.locator('.masthead img')).toBeVisible();
    await expect(page.locator('.masthead .product')).toHaveText('Navigator One');
    await expect(page).toHaveTitle(/^Navigator One · /);
  });

  test('signing out returns to the sign-in page and protects the app', async ({ page }) => {
    await login(page);
    await page.locator('.userbtn').click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.locator('#email')).toBeVisible();
    await page.goto('/e/shipment');
    await expect(page.locator('#email')).toBeVisible();
    expect((await page.request.get('/api/e/shipment')).status()).toBe(401);
  });
});

test.describe('every screen opens', () => {
  test('dashboard shows figures, charts and lists', async ({ page }) => {
    const problems = watch(page);
    await login(page);
    await expect(page.locator('.kpis .kpi')).toHaveCount(6);
    await expect(page.getByRole('img', { name: 'Revenue and cost by month' })).toBeVisible();
    await expect(page.getByRole('img', { name: 'New shipments by mode' })).toBeVisible();
    await expect(page.getByText('Open shipments by status')).toBeVisible();
    await page.locator('.chart svg rect[tabindex]').nth(4).hover();
    await expect(page.locator('.tip')).toContainText('Revenue');
    expect(problems).toEqual([]);
  });

  test('all menu pages, their first record, every tab and the new-record form', async ({ page }) => {
    test.setTimeout(600_000);
    const problems = watch(page);
    await login(page);
    const meta = await (await page.request.get('/api/auth/me')).json();
    const paths: string[] = meta.nav.flatMap((g: any) => g.items.map((i: any) => i.path));
    expect(paths.length).toBeGreaterThan(55);
    const visited: string[] = [];
    for (const p of paths) {
      await page.goto(p);
      await settled(page);
      await expect(page.locator('.pagehead h1').first(), p).toBeVisible();
      await expect(page.locator('.alert.error'), p).toHaveCount(0);
      await expect(page.getByText('Nothing here'), p).toHaveCount(0);
      visited.push(p);
      if (!p.startsWith('/e/') || p.split('/').length > 3) continue;
      // first record: walk every tab
      const first = page.locator('table.grid tbody tr td a').first();
      if (await first.count()) {
        await first.click();
        await expect(page.locator('.formbar')).toBeVisible();
        await settled(page);
        const tabs = page.locator('.tabs .tab');
        for (let i = 0; i < await tabs.count(); i++) {
          await tabs.nth(i).click();
          await settled(page);
          await expect(page.locator('.alert.error'), `${p} tab ${i}`).toHaveCount(0);
        }
        await page.goBack();
      }
      // new-record form
      const create = page.locator('.pagehead a.btn.primary');
      if (await create.count()) {
        await create.click();
        await expect(page.locator('.formbar h1')).toContainText('New');
        await expect(page.locator('.fields').first()).toBeVisible();
        await expect(page.locator('.alert.error'), `${p} new`).toHaveCount(0);
      }
    }
    expect(problems).toEqual([]);
    expect(visited.length).toBe(paths.length);
  });

  test('every report runs', async ({ page }) => {
    const problems = watch(page);
    await login(page);
    const reports = await (await page.request.get('/api/reports')).json();
    expect(reports.length).toBe(15);
    await page.goto('/reports');
    for (const r of reports) await expect(page.getByRole('link', { name: new RegExp(r.label.replace(/[&()]/g, '.')) }).first()).toBeVisible();
    for (const r of reports) {
      await page.goto(`/reports/${r.key}`);
      await expect(page.locator('.pagehead h1')).toContainText(r.label);
      const needsChoice = r.params.find((p: any) => p.required && p.type === 'ref');
      if (needsChoice) {
        await expect(page.getByText('Choose the options above')).toBeVisible();
        await pick(page, page.locator('form.toolbar .ref input').first(), '', /./);
        await page.getByRole('button', { name: 'Run report' }).click();
      }
      await expect(page.locator('table.grid, .empty').first(), r.key).toBeVisible();
      await expect(page.locator('.alert.error'), r.key).toHaveCount(0);
    }
    // the books balance on screen
    await page.goto('/reports/trial_balance');
    const total = page.locator('table.grid tr.r-total td.num');
    await expect(total).toHaveCount(2);
    const [debit, credit] = await total.allTextContents();
    expect(debit).toBe(credit);
    await page.goto('/reports/balance_sheet');
    await expect(page.locator('.pager')).toContainText('Assets equal liabilities plus equity');
    expect(problems).toEqual([]);
  });
});

test.describe('working with records', () => {
  test('create, find, edit and delete a customer', async ({ page }) => {
    const problems = watch(page);
    await login(page);
    await page.goto('/e/organization?view=customers');
    await page.getByRole('link', { name: /New/ }).click();
    await action(page, 'Save').click();
    await expect(page.getByRole('alert')).toContainText('Name');
    await page.locator('#f-organization-name').fill('Playwright Traders LLP');
    await expect(page.locator('#f-organization-is_customer')).toBeChecked(); // the Customers view presets the flag
    await page.locator('#f-organization-city').fill('Pune');
    await action(page, 'Save').click();
    await expect(page).toHaveURL(/\/e\/organization\/\d+/);
    await expect(page.locator('.toast-ok')).toContainText('saved');

    await page.goto('/e/organization');
    await page.getByRole('searchbox', { name: 'Search Organizations' }).fill('Playwright');
    await expect(page.locator('table.grid tbody tr')).toHaveCount(1);
    await page.locator('table.grid tbody tr td a').first().click();
    await page.locator('#f-organization-city').fill('Nagpur');
    await expect(page.getByText('Unsaved changes')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+s');
    await expect(page.getByText('Unsaved changes')).toHaveCount(0);
    await page.locator('.tabs .tab', { hasText: 'History' }).click();
    await expect(page.locator('.timeline')).toContainText('Nagpur');

    await page.getByRole('button', { name: 'Delete organization' }).click();
    await page.locator('.modal').getByRole('button', { name: 'Delete' }).click();
    await expect(page).toHaveURL(/\/e\/organization$/);
    await page.getByRole('searchbox', { name: 'Search Organizations' }).fill('Playwright');
    await expect(page.getByText('No organizations match these filters')).toBeVisible();
    expect(problems).toEqual([]);
  });

  test('list filters, sorting, views and export', async ({ page }) => {
    await login(page);
    await page.goto('/e/shipment');
    await expect(page.locator('table.grid tbody tr')).toHaveCount(9);
    await page.locator('.toolbar label', { hasText: 'Mode' }).locator('select').selectOption('AIR');
    await expect(page.locator('table.grid tbody tr')).toHaveCount(2);
    await expect(page).toHaveURL(/f\.mode=AIR/);
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await page.locator('.tabs .tab', { hasText: 'Sea Export' }).click();
    await expect(page).toHaveURL(/view=sea-export/);
    await expect(page.locator('table.grid tbody tr')).toHaveCount(5);
    for (const t of await page.locator('table.grid tbody tr td:nth-child(3)').allTextContents()) expect(t).toBe('SEA');
    await page.goto('/e/shipment');
    await page.locator('th', { hasText: 'Job No.' }).click();
    await expect(page.locator('th[aria-sort="ascending"]')).toContainText('Job No.');
    await expect.poll(async () => {
      const asc = await page.locator('table.grid tbody tr td:first-child').allTextContents();
      return asc.length === 9 && asc.join() === [...asc].sort().join();
    }).toBe(true);
    const csv = await page.request.get('/api/e/shipment?format=csv');
    expect(csv.headers()['content-type']).toContain('text/csv');
    expect((await csv.text()).split('\r\n').length).toBe(10);
    // switching to another saved view starts with an empty search box, so the box and the rows always agree
    await page.goto('/e/shipment?view=sea-export');
    await page.locator('.toolbar input[type=search]').fill('zzz-no-such-job');
    await expect(page.locator('table.grid tbody tr')).toHaveCount(0);
    await page.locator('.tabs .tab', { hasText: 'Air Export' }).click();
    await expect(page).toHaveURL(/view=air-export/);
    await expect(page.locator('.toolbar input[type=search]')).toHaveValue('');
    await expect(page.locator('table.grid tbody tr').first()).toBeVisible();
  });

  test('global search finds a job by container number', async ({ page }) => {
    await login(page);
    const ship = (await (await page.request.get('/api/e/shipment/1')).json());
    const box = ship.children.containers[0].container_no as string;
    await page.getByRole('searchbox', { name: /Search shipments/ }).fill(box);
    await page.locator('.topbar .pop-item', { hasText: `Container ${box}` }).click();
    await expect(page).toHaveURL(/\/e\/shipment\/1$/);
    await expect(page.locator('.formbar h1')).toContainText(ship.number);
  });

  test('files can be attached to and removed from a record', async ({ page }) => {
    await login(page);
    await page.goto('/e/shipment/1');
    await page.locator('.tabs .tab', { hasText: 'Files' }).click();
    await page.locator('input[type=file]').setInputFiles({ name: 'packing-list.txt', mimeType: 'text/plain', buffer: Buffer.from('40 cartons of cotton garments') });
    await expect(page.locator('.files .file')).toContainText('packing-list.txt');
    const download = await page.request.get(await page.locator('.files .file a').getAttribute('href') as string);
    expect(await download.text()).toBe('40 cartons of cotton garments');
    // staff decide which files the customer can see in the portal
    const share = page.getByLabel('Share with customer');
    await expect(share).not.toBeChecked();
    await share.check();
    await expect(page.getByText('packing-list.txt is now visible to the customer')).toBeVisible();
    await page.reload();
    await page.locator('.tabs .tab', { hasText: 'Files' }).click();
    await expect(page.getByLabel('Share with customer')).toBeChecked();
    await page.getByRole('button', { name: 'Remove packing-list.txt' }).click();
    await expect(page.getByText('No files attached')).toBeVisible();
  });

  test('documents print with the company logo', async ({ page }) => {
    await login(page);
    await page.goto('/e/shipment/1');
    await page.getByRole('button', { name: /Print/ }).click();
    const popup = page.waitForEvent('popup');
    await page.locator('.pop .pop-item', { hasText: /Bill of Lading/i }).click();
    const doc = await popup;
    await doc.waitForLoadState();
    expect(doc.url()).toContain('/api/print/shipment/');
    await expect(doc.locator('img[src="/logo.png"]')).toBeVisible();
    await expect(doc.locator('body')).toContainText(/bill of lading/i);
    expect(await doc.locator('img').first().evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  });

  test('board view moves a lead between stages by drag and drop', async ({ page }) => {
    await login(page);
    await page.goto('/e/lead?board=1');
    const from = page.locator('.board .col').filter({ has: page.locator('h4', { hasText: 'New' }) });
    const to = page.locator('.board .col').filter({ has: page.locator('h4', { hasText: 'Contacted' }) });
    const before = await to.locator('.kcard').count();
    const card = from.locator('.kcard').first();
    await expect(card).toBeVisible();
    await card.dragTo(to);
    await expect(to.locator('.kcard')).toHaveCount(before + 1);
    await expect(page.locator('.toast-ok')).toContainText('moved to Contacted');
  });
});

test('quotation to shipment to invoice to receipt', async ({ page }) => {
  const problems = watch(page);
  await login(page);
  const validUntil = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);

  // --- quotation with live totals ---
  await page.goto('/e/quotation/new');
  await pick(page, page.locator('#f-quotation-customer_id'), 'Zenith', 'Zenith Textiles');
  await page.locator('#f-quotation-valid_until').fill(validUntil);
  await pick(page, page.locator('#f-quotation-origin_id'), 'INNSA', 'Nhava Sheva');
  await pick(page, page.locator('#f-quotation-destination_id'), 'DEHAM', 'Hamburg');
  await page.locator('#f-quotation-containers').fill('1 x 40HC');
  await page.getByRole('button', { name: 'Add line' }).click();
  await pick(page, await cell(page, 'Charges', 0, 'Charge'), 'OFR', 'Ocean Freight');
  await (await cell(page, 'Charges', 0, 'Sell Rate')).fill('150000');
  await (await cell(page, 'Charges', 0, 'Cost Rate')).fill('120000');
  await pick(page, await cell(page, 'Charges', 0, 'Vendor'), 'Maersk', /Maersk/);
  await page.getByRole('button', { name: 'Add line' }).click();
  await pick(page, await cell(page, 'Charges', 1, 'Charge'), 'BLF', 'Bill of Lading');
  await (await cell(page, 'Charges', 1, 'Sell Rate')).fill('4500');
  await expect(page.locator('#f-quotation-revenue_total')).toHaveText('1,54,500.00'); // computed in the browser before saving
  await expect(page.locator('#f-quotation-profit')).toHaveText('34,500.00');
  await action(page, 'Save').click();
  await expect(page).toHaveURL(/\/e\/quotation\/\d+/);
  await expect(page.locator('.formbar h1')).toContainText(/QT\d\d-\d+/);
  await expect(page.locator('#f-quotation-revenue_total')).toHaveText('1,54,500.00'); // and confirmed by the server

  await action(page, 'Mark as Sent').click();
  await expect(status(page)).toHaveText('Sent');
  await expect(page.getByText('can no longer be edited')).toBeVisible();
  await action(page, 'Customer Accepted').click();
  await expect(status(page)).toHaveText('Accepted');
  await action(page, 'Convert to Shipment').click();
  await page.locator('.modal').getByRole('button', { name: 'Convert to Shipment' }).click();

  // --- shipment ---
  await expect(page).toHaveURL(/\/e\/shipment\/\d+/);
  const shipmentUrl = page.url();
  await expect(page.locator('.formbar h1')).toContainText(/SE\d\d-\d+/);
  await expect(status(page)).toHaveText('Draft');
  await page.locator('.tabs .tab', { hasText: 'Charges' }).click();
  await expect(page.locator('.lines tbody tr')).toHaveCount(2);
  await action(page, 'Confirm Booking').click();
  await expect(status(page)).toHaveText('Booked');
  await page.locator('.tabs .tab', { hasText: 'Tracking' }).click();
  expect(await page.locator('.lines tbody tr').count()).toBeGreaterThan(3);

  // --- customer invoice ---
  await action(page, 'Create Customer Invoice').click();
  await expect(page).toHaveURL(/\/e\/invoice\/\d+/);
  const invoiceUrl = page.url();
  await expect(status(page)).toHaveText('Draft');
  await action(page, 'Post').click();
  await expect(status(page)).toHaveText('Posted');
  const total = Number((await (await page.request.get(`/api/e/invoice/${invoiceUrl.split('/').pop()}`)).json()).total);
  expect(total).toBeGreaterThanOrEqual(154500);

  // --- receipt ---
  await action(page, 'Record Payment').click();
  await expect(page).toHaveURL(/\/e\/payment\/\d+/);
  await action(page, 'Post').click();
  await expect(status(page)).toHaveText('Posted');
  await page.goto(invoiceUrl);
  await expect(status(page)).toHaveText('Paid');

  // --- vendor bill and job profit ---
  await page.goto(shipmentUrl);
  await action(page, 'Create Vendor Bills').click();
  await expect(page).toHaveURL(/\/e\/invoice\/\d+/);
  await page.locator('#f-invoice-vendor_ref').fill('MAEU-INV-7781');
  await action(page, 'Save').click();
  await expect(page.getByText('Unsaved changes')).toHaveCount(0);
  await action(page, 'Post').click();
  await expect(status(page)).toHaveText('Posted');
  await page.goto(shipmentUrl);
  await page.locator('.tabs .tab', { hasText: 'Charges' }).click();
  await expect(page.locator('.stat', { hasText: 'Actual profit' }).locator('.v')).toHaveText('34,500.00');
  await page.locator('.tabs .tab', { hasText: 'Invoices & Bills' }).click();
  await expect(page.locator('table.grid tbody tr')).toHaveCount(2);

  // the ledger still balances after all of that
  const tb = await (await page.request.get('/api/reports/trial_balance')).json();
  const last = tb.rows[tb.rows.length - 1];
  expect(last.debit).toBe(last.credit);
  expect(problems).toEqual([]);
});

test.describe('rates', () => {
  test('rate finder builds a quotation from selected rates', async ({ page }) => {
    await login(page, 'sales@navigatorsealand.com');
    const rate = (await (await page.request.get('/api/e/freight_rate?size=1&sort=id:asc')).json()).rows[0];
    await page.goto('/rates');
    await pick(page, page.locator('.toolbar .ref input').nth(0), rate.origin_id__label.split(' - ')[0], rate.origin_id__label);
    await pick(page, page.locator('.toolbar .ref input').nth(1), rate.destination_id__label.split(' - ')[0], rate.destination_id__label);
    await page.locator('.toolbar label', { hasText: 'Mode' }).locator('select').selectOption(rate.mode);
    await page.getByRole('button', { name: 'Find rates' }).click();
    await expect(page.locator('table.grid tbody tr').first()).toBeVisible();
    await page.locator('table.grid tbody tr input[type=checkbox]').first().check();
    await pick(page, page.locator('.toolbar').last().locator('.ref input'), 'Zenith', 'Zenith Textiles');
    await page.getByRole('button', { name: 'Create quotation' }).click();
    await expect(page).toHaveURL(/\/e\/quotation\/\d+/);
    await expect(page.locator('.lines tbody tr')).toHaveCount(1);
    await expect(status(page)).toHaveText('Draft');
  });
});

test.describe('access control', () => {
  test('an HR user only sees HR and cannot open finance', async ({ page }) => {
    await login(page, 'hr@navigatorsealand.com');
    await expect(page.locator('.nav-group')).toHaveCount(1);
    await expect(page.locator('.nav-group button')).toContainText('HR');
    await page.goto('/e/invoice');
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.locator('table.grid tbody tr')).toHaveCount(0);
    expect((await page.request.get('/api/e/invoice')).status()).toBe(403);
    expect((await page.request.get('/api/reports/trial_balance')).status()).toBe(403);
  });

  test('a manager can read but not change', async ({ page }) => {
    await login(page, 'manager@navigatorsealand.com');
    await page.goto('/e/shipment/1');
    await expect(page.locator('.formbar h1')).toBeVisible();
    await expect(action(page, 'Save')).toHaveCount(0);
    await expect(action(page, 'Mark Arrived')).toHaveCount(0);
    await expect(page.locator('#f-shipment-customer_ref')).toBeDisabled();
    expect((await page.request.put('/api/e/shipment/1', { data: { customer_ref: 'x' } })).status()).toBe(403);
  });

  test('a customer portal user sees only their own jobs and no costs', async ({ page }) => {
    const problems = watch(page);
    await login(page, 'customer@zenithtextiles.example');
    await expect(page.locator('.nav-group')).toHaveCount(1);
    await page.goto('/e/shipment');
    const rows = page.locator('table.grid tbody tr');
    await expect(rows.first()).toBeVisible();
    const all = await (await page.request.get('/api/e/shipment')).json();
    expect(all.total).toBeLessThan(9);
    for (const r of all.rows) { expect(r.customer_id__label).toBe('Zenith Textiles Pvt Ltd'); expect(r.cost_total).toBeUndefined(); expect(r.profit).toBeUndefined(); }
    await rows.first().locator('a').click();
    await expect(page.locator('.formbar h1')).toBeVisible();
    // the customer may see what they are charged, never the cost side or the charge lines
    await page.locator('.tabs .tab', { hasText: 'Charges' }).click();
    await expect(page.locator('#f-shipment-revenue_total')).toBeVisible();
    await expect(page.locator('#f-shipment-cost_total')).toHaveCount(0);
    await expect(page.locator('#f-shipment-profit')).toHaveCount(0);
    await expect(page.locator('.lines')).toHaveCount(0);
    await expect(page.locator('.tabs .tab', { hasText: 'History' })).toHaveCount(0);
    await expect(action(page, 'Save')).toHaveCount(0);
    // only the customer's own documents can be printed: no bill of lading, delivery order or costing sheet
    await page.getByRole('button', { name: /Print/ }).click();
    await expect(page.locator('.pop .pop-item')).toHaveText(['Booking Confirmation', 'Cargo Arrival Notice']);
    await page.keyboard.press('Escape');
    await page.locator('.tabs .tab', { hasText: 'Files' }).click();
    await expect(page.getByText('No files have been shared on this record.')).toBeVisible();
    await expect(page.locator('.files .share')).toHaveCount(0);
    await page.goto('/e/account');
    await expect(page.getByText('Nothing here')).toBeVisible();
    expect((await page.request.get('/api/e/journal')).status()).toBe(403);
    expect((await page.request.get('/api/shipments/1/profit')).status()).toBe(403);
    // a shipment that belongs to another customer is not reachable
    const admin = await page.request.get('/api/e/shipment/2');
    expect([403, 404]).toContain(admin.status());
    expect(problems).toEqual([]);
  });
});

test('an invoice shows the tax and total it will be saved with, before saving', async ({ page }) => {
  const problems = watch(page);
  await login(page);
  await page.goto('/e/invoice/new?view=ar');
  await pick(page, page.locator('#f-invoice-party_id'), 'Zenith', 'Zenith Textiles');
  await page.getByRole('button', { name: 'Add line' }).click();
  await pick(page, await cell(page, 'Lines', 0, 'Charge'), 'DOC', 'Documentation');
  await (await cell(page, 'Lines', 0, 'Rate')).fill('1000');
  // the charge brings its tax code, and the tax code brings its rate
  await expect(page.locator('#f-invoice-tax_total')).toHaveText('180.00');
  await expect(page.locator('#f-invoice-total')).toHaveText('1,180.00');
  // clearing the tax takes the tax off straight away
  await expect(page.locator('#f-invoice-base_total')).toHaveText('1,180.00');
  const tax = (await cell(page, 'Lines', 0, 'Tax')).locator('xpath=..');
  await tax.hover();
  await tax.getByRole('button', { name: 'Clear' }).click();
  await expect(page.locator('#f-invoice-total')).toHaveText('1,000.00');
  await pick(page, await cell(page, 'Lines', 0, 'Tax'), 'GST5', 'GST5');
  await expect(page.locator('#f-invoice-total')).toHaveText('1,050.00');
  await action(page, 'Save').click();
  await expect(page).toHaveURL(/\/e\/invoice\/\d+/);
  await expect(page.locator('#f-invoice-total')).toHaveText('1,050.00'); // the server agrees
  expect(problems).toEqual([]);
});

test('a portal customer raises an enquiry for their own company', async ({ page }) => {
  const problems = watch(page);
  await login(page, 'customer@zenithtextiles.example');
  await page.goto('/e/enquiry');
  await page.getByRole('link', { name: /New Enquiry/ }).click();
  await expect(page.locator('#f-enquiry-customer_id')).toHaveValue('Zenith Textiles Pvt Ltd');
  await pick(page, page.locator('#f-enquiry-origin_id'), 'INMAA', 'Chennai');
  await pick(page, page.locator('#f-enquiry-destination_id'), 'NLRTM', 'Rotterdam');
  await page.locator('#f-enquiry-commodity').fill('Knitted garments');
  await action(page, 'Save').click();
  await expect(page).toHaveURL(/\/e\/enquiry\/\d+/);
  await expect(page.locator('.formbar h1')).toContainText(/ENQ/);
  await expect(status(page)).toHaveText('New');
  await expect(page.locator('#f-enquiry-assigned_to_id')).toHaveCount(0); // internal field
  expect(problems).toEqual([]);
});

test('records are imported from a CSV file', async ({ page }) => {
  await login(page);
  await page.goto('/e/port');
  const csv = 'Code,Name,Country,Type\nXXTS1,Test Harbour One,India,SEA\nXXTS2,Test Harbour Two,India,SEA\nXXTS3,Broken Row,Atlantis,SEA\n';
  await page.locator('.pagehead input[type=file]').setInputFiles({ name: 'ports.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.locator('.modal')).toContainText('2 records created, 1 row skipped');
  await expect(page.locator('.modal')).toContainText('Country');
  await page.locator('.modal').getByRole('button', { name: 'Done' }).click();
  await page.getByRole('searchbox', { name: 'Search Ports' }).fill('Test Harbour');
  await expect(page.locator('table.grid tbody tr')).toHaveCount(2);
});

test.describe('public tracking', () => {
  test('tracks by bill of lading without signing in', async ({ page }) => {
    await page.goto('/track');
    await page.getByLabel('Tracking number').fill('nslbom 2600147');
    await page.getByRole('button', { name: 'Track' }).click();
    await expect(page.locator('.panel h1')).toHaveText(/^SE\d\d-\d{5}$/);
    const job = (await page.locator('.panel h1').textContent()) as string;
    await expect(page.locator('.steps li.done').first()).toBeVisible();
    await expect(page.locator('body')).not.toContainText(/profit|revenue|cost/i);
    // job numbers run in sequence and could be guessed, so they do not work here
    for (const ref of [job, 'NOPE-000000']) {
      await page.getByLabel('Tracking number').fill(ref);
      await page.getByRole('button', { name: 'Track' }).click();
      await expect(page.getByRole('alert')).toContainText(`could not find a shipment for “${ref}”`);
    }
  });
});
