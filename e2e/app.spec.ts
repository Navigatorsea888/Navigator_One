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
      if (p === '/m' || p.startsWith('/m/')) {
        await expect(page.getByRole('link', { name: /Home|Desktop screens/ }).or(page.getByRole('button', { name: /Home|Desktop screens/ })).first(), p).toBeVisible();
        await expect(page.locator('.alert.error'), p).toHaveCount(0);
        visited.push(p);
        continue;
      }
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
    expect(reports.length).toBeGreaterThanOrEqual(22);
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
    await page.locator('.pagehead a.btn.primary').click();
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
    const count = async (query = '') => (await (await page.request.get(`/api/e/shipment${query}`)).json()).total as number;
    const jobs = await count(), air = await count('?f.mode=AIR');
    expect(jobs).toBeGreaterThanOrEqual(10);
    expect(air).toBeGreaterThanOrEqual(2);
    await page.goto('/e/shipment');
    await expect(page.locator('table.grid tbody tr')).toHaveCount(jobs);
    await page.locator('.toolbar label', { hasText: 'Mode' }).locator('select').selectOption('AIR');
    await expect(page.locator('table.grid tbody tr')).toHaveCount(air);
    await expect(page).toHaveURL(/f\.mode=AIR/);
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await page.locator('.tabs .tab', { hasText: 'Sea Export' }).click();
    await expect(page).toHaveURL(/view=sea-export/);
    await expect(page.locator('table.grid tbody tr')).toHaveCount(await count('?f.mode=SEA&f.direction=EXPORT'));
    // the first column is the tick box for a bulk update, then Job No., Status, Mode
    for (const t of await page.locator('table.grid tbody tr td:nth-child(4)').allTextContents()) expect(t).toBe('SEA');
    await page.goto('/e/shipment');
    await page.locator('th', { hasText: 'Job No.' }).click();
    await expect(page.locator('th[aria-sort="ascending"]')).toContainText('Job No.');
    await expect.poll(async () => {
      const asc = await page.locator('table.grid tbody tr td.mono').allTextContents();
      return asc.length === jobs && asc.every((x) => /^[A-Z]{2}\d\d-\d{5}$/.test(x)) && asc.join() === [...asc].sort().join();
    }).toBe(true);
    const csv = await page.request.get('/api/e/shipment?format=csv');
    expect(csv.headers()['content-type']).toContain('text/csv');
    expect((await csv.text()).split('\r\n').length).toBe(jobs + 1);
    // switching to another saved view starts with an empty search box, so the box and the rows always agree
    await page.goto('/e/shipment?view=sea-export');
    await page.locator('.toolbar input[type=search]').fill('zzz-no-such-job');
    await expect(page.locator('table.grid tbody tr')).toHaveCount(0);
    await page.locator('.tabs .tab', { hasText: 'Air Export' }).click();
    await expect(page).toHaveURL(/view=air-export/);
    await expect(page.locator('.toolbar input[type=search]')).toHaveValue('');
    await expect(page.locator('table.grid tbody tr').first()).toBeVisible();
  });

  test('the record header stays on one row when there are unsaved changes', async ({ page }) => {
    // A draft shipment has four step buttons, Print, More, Delete and Save. With "Unsaved changes" beside the title they no longer
    // fit, and Save used to drop to a row of its own. The steps that do not fit now move under More instead.
    await login(page);
    const draft = (await (await page.request.get('/api/e/shipment?f.status=Draft')).json()).rows[0];
    await page.goto(`/e/shipment/${draft.id}`);
    await settled(page);
    const sameRow = async () => {
      const h1 = (await page.locator('.formbar h1').boundingBox())!; const save = (await action(page, 'Save').boundingBox())!;
      return save.y < h1.y + h1.height && save.y + save.height > h1.y;
    };
    expect(await sameRow()).toBe(true);
    const inlineBefore = await page.locator('.formbar .pagehead > button.btn:not(.icon):not(.primary)').count();
    await page.locator('#f-shipment-customer_ref').fill('PO 4411');
    await expect(page.locator('.formbar .badge', { hasText: 'Unsaved changes' })).toBeVisible();
    expect(await sameRow()).toBe(true);
    expect(await page.locator('.formbar .pagehead > button.btn:not(.icon):not(.primary)').count()).toBeLessThanOrEqual(inlineBefore);
    for (const size of [{ width: 1180, height: 800 }, { width: 1440, height: 900 }]) { // a smaller window, then back
      await page.setViewportSize(size);
      await expect.poll(sameRow).toBe(true);
    }
    // every step is still reachable: inline or under More
    await action(page, 'More').click();
    const all = await page.locator('.formbar .pagehead > button.btn, .pop .pop-item').allTextContents();
    for (const step of ['Confirm Booking', 'Cancel', 'Fetch Rates', 'Create Shipping Bill / Bill of Entry']) expect(all.map((x) => x.trim())).toContain(step);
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
    // HR, and the tools every member of staff has (the assistant and the report builder read with the user's own access)
    await expect(page.locator('.nav-group > button').filter({ hasText: /^\s*HR\s*$/ })).toBeVisible();
    await expect(page.locator('.nav-group > button').filter({ hasText: 'Tools' })).toBeVisible();
    for (const closed of ['Finance', 'Sales & CRM', 'Operations', 'Customs', 'Warehouse', 'Masters', 'Administration'])
      await expect(page.locator('.nav-group > button').filter({ hasText: new RegExp(`^\\s*${closed}\\s*$`) }), closed).toHaveCount(0);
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
    await expect(page.locator('.nav-group > button').first()).toContainText('My Account');
    for (const g of await page.locator('.nav-group > button').allTextContents()) expect(g.trim()).toMatch(/^(My Account|Purchase Orders|Help & Support|Self Service)$/);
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

test.describe('prospects and credit checks', () => {
  const NAME = 'Coral Reef Marine Services Pvt Ltd';
  const notice = (page: Page) => page.locator('.content > .notice');

  test('a prospect is created with every mandatory field, checked by Finance and becomes an account', async ({ page, browser }) => {
    test.setTimeout(240_000);
    const problems = watch(page);
    await login(page, 'sales@navigatorsealand.com');
    await page.locator('.nav-group button', { hasText: 'Sales & CRM' }).click();
    await page.locator('.nav-items a', { hasText: /^Prospects$/ }).click();
    await expect(page.locator('.pagehead h1')).toHaveText('My Prospects'); // the list opens on the user's own prospects
    await expect(page.locator('table.grid tbody tr')).toHaveCount(4);
    await page.getByRole('link', { name: 'New Prospect' }).click();

    // what the system fills in is locked; the business unit, currency, language and owner are already there
    await expect(page.locator('#f-prospect-branch_id')).toHaveValue('HQ - Head Office');
    await expect(page.locator('#f-prospect-currency_id')).toHaveValue('INR');
    await expect(page.locator('#f-prospect-language')).toHaveValue('English (United Kingdom)');
    await expect(page.locator('#f-prospect-owner_id')).toHaveValue('Arjun Mehta');
    await expect(page.locator('.field', { has: page.locator('#f-prospect-number') }).locator('.lock')).toBeVisible();
    await expect(page.locator('div#f-prospect-number.ro')).toBeVisible();
    await expect(page.locator('#f-prospect-sub_segment_id')).toHaveCount(0); // appears once a segment is chosen

    // saving with gaps counts them, lists them, and takes the cursor to the one chosen
    await action(page, 'Save').click();
    await expect(notice(page)).toHaveText('You have 7 notifications. Select to view.');
    await notice(page).getByRole('button').click();
    await expect(notice(page).locator('li')).toHaveText(['Prospect Name', 'Street', 'City', 'Country', 'Telephone Number', 'ABC Code', 'Segment'].map((l) => `${l}: Required fields must be filled in.`));
    await expect(page.locator('.field.invalid .err').first()).toHaveText('Prospect Name: Required fields must be filled in.');
    await notice(page).getByRole('button', { name: 'Telephone Number: Required fields must be filled in.' }).click();
    await expect(page.locator('#f-prospect-phone')).toBeFocused();
    await page.keyboard.type('+91 44 5550 0188');
    await expect(notice(page).getByRole('button').first()).toHaveText('You have 6 notifications. Select to view.');
    await page.locator('#f-prospect-name').fill(NAME);
    await page.locator('#f-prospect-street').fill('17 Harbour Estate Road, Royapuram');
    await page.locator('#f-prospect-city').fill('Chennai');
    await pick(page, page.locator('#f-prospect-country_id'), 'India', /^IN - India$/);
    await page.locator('#f-prospect-abc_code').selectOption('A');
    await expect(notice(page)).toHaveText('Segment: Required fields must be filled in.'); // with one left, the bar names it
    await pick(page, page.locator('#f-prospect-segment_id'), 'Oil', 'Oil & Gas');
    await expect(notice(page)).toHaveCount(0);
    await page.locator('#f-prospect-sub_segment_id').click();
    await expect(page.locator('.pop .pop-item')).toHaveText(['Maintenance work', 'New build projects', 'Offshore', 'Others']); // only this segment's
    await page.locator('.pop .pop-item', { hasText: 'Offshore' }).click();
    // changing the currency empties a price list of the old currency
    await pick(page, page.locator('#f-prospect-price_list_id'), 'PL', 'PL-INR - INR Price List');
    await pick(page, page.locator('#f-prospect-currency_id'), 'USD');
    await expect(page.locator('#f-prospect-price_list_id')).toHaveValue('');
    await page.locator('#f-prospect-price_list_id').click();
    await expect(page.locator('.pop .pop-item')).toHaveText(['PL-USD - USD Price List']);
    await page.locator('.pop .pop-item').first().click();
    await action(page, 'Save').click();
    await expect(page).toHaveURL(/\/e\/prospect\/\d+$/);
    await expect(page.locator('.toast-ok')).toContainText(`Prospect ${NAME} saved`);
    await expect(status(page)).toHaveText('Active');
    await expect(page.locator('#f-prospect-number')).toHaveText(/^PRS\d\d-00005$/);
    const url = page.url();

    // a contact, then an opportunity, each from a side panel without leaving the prospect
    await page.locator('.tabs .tab', { hasText: 'Contacts' }).click();
    await page.getByRole('button', { name: 'New Contact' }).click();
    const contactPanel = page.getByRole('dialog', { name: 'Quick Create: Contact' });
    await expect(contactPanel.locator('#f-contact-prospect_id')).toHaveValue(NAME);
    await contactPanel.getByRole('button', { name: 'Save and Close' }).click();
    await expect(contactPanel.locator('.notice')).toHaveText('You have 2 notifications. Select to view.');
    await contactPanel.locator('#f-contact-first_name').fill('Nisha');
    await contactPanel.locator('#f-contact-last_name').fill('Thomas');
    await contactPanel.locator('#f-contact-job_title').selectOption('Procurement Manager');
    await contactPanel.locator('#f-contact-email').fill('nisha.thomas@coralreef.example');
    await contactPanel.getByRole('button', { name: 'Save and Close' }).click();
    await expect(contactPanel).toHaveCount(0);
    await expect(page.locator('table.grid tbody tr')).toContainText(['Nisha Thomas']);

    await page.locator('.tabs .tab', { hasText: 'Opportunities' }).click();
    await expect(page.getByText('No opportunities linked to this record yet.')).toBeVisible();
    await page.getByRole('button', { name: 'New Opportunity' }).click();
    const panel = page.getByRole('dialog', { name: 'Quick Create: Opportunity' });
    // the prospect and what follows from it are already filled in
    await expect(panel.locator('#f-opportunity-prospect_id')).toHaveValue(NAME);
    await expect(panel.locator('#f-opportunity-currency_id')).toHaveValue('USD');
    await expect(panel.locator('#f-opportunity-price_list_id')).toHaveValue('PL-USD - USD Price List');
    await expect(panel.locator('#f-opportunity-segment_id')).toHaveValue('Oil & Gas');
    await expect(panel.locator('#f-opportunity-sub_segment_id')).toHaveValue('Offshore');
    await expect(panel.locator('#f-opportunity-branch_id')).toHaveValue('HQ - Head Office');
    await expect(panel.locator('#f-opportunity-language')).toHaveValue('English (United Kingdom)');
    await expect(panel.locator('#f-opportunity-stage')).toHaveValue('Prospecting');
    await panel.getByRole('button', { name: 'Save and Close' }).click();
    await expect(panel.locator('.notice')).toHaveText('You have 9 notifications. Select to view.');
    await panel.locator('#f-opportunity-bid_type').selectOption('Bid for Work');
    await panel.locator('#f-opportunity-title').fill('Coral Reef: supply base cargo to Ras Laffan');
    await panel.locator('#f-opportunity-start_date').fill('2027-02-01');
    await panel.locator('#f-opportunity-end_date').fill('2027-12-31');
    // the contact list holds only this prospect's people, and a new one can be added on the spot
    await panel.locator('#f-opportunity-contact_id').click();
    await expect(page.locator('.pop .pop-item')).toHaveText(['Nisha Thomas', 'New Contact']);
    await page.locator('.pop .pop-new').click();
    const inner = page.getByRole('dialog', { name: 'Quick Create: Contact' });
    await expect(inner.locator('#f-contact-prospect_id')).toHaveValue(NAME);
    await inner.locator('#f-contact-first_name').fill('Farid');
    await inner.locator('#f-contact-last_name').fill('Qureshi');
    await inner.locator('#f-contact-mobile').fill('+91 98400 11223');
    await inner.getByRole('button', { name: 'Save and Close' }).click();
    await expect(inner).toHaveCount(0);
    await expect(panel.locator('#f-opportunity-contact_id')).toHaveValue('Farid Qureshi');
    await panel.locator('#f-opportunity-execution_street').fill('Berth 4, Kamarajar Port');
    await panel.locator('#f-opportunity-execution_city').fill('Ennore');
    await panel.locator('#f-opportunity-decision_date').fill('2027-01-15');
    await expect(panel.locator('.notice')).toHaveText('Class: Required fields must be filled in.');
    await panel.locator('#f-opportunity-service_class').selectOption('Project Cargo');
    await panel.getByRole('button', { name: 'Save and Close' }).click();
    await expect(panel).toHaveCount(0);
    const row = page.locator('table.grid tbody tr');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('Coral Reef: supply base cargo to Ras Laffan');
    await expect(row).toContainText('Bid for Work');
    await page.goto('/e/opportunity?view=mine');
    await expect(page.locator('table.grid tbody tr').first()).toContainText('Coral Reef: supply base cargo to Ras Laffan'); // and in the opportunities list
    await page.locator('table.grid tbody tr td a').first().click();
    await expect(page.locator('#f-opportunity-relation')).toHaveValue('New business relation');

    // credit check request: the results belong to Finance and are locked here
    await page.goto(url);
    await page.locator('.tabs .tab', { hasText: 'Credit Check Details' }).click();
    for (const f of ['credit_rating', 'obtained_credit_limit', 'obtained_limit_expiry', 'management_limit', 'notify_kam']) await expect(page.locator(`#f-prospect-${f}`), f).toBeDisabled();
    await expect(action(page, 'Convert to Account')).toHaveCount(0);
    await page.locator('#f-prospect-notify_finance').check();
    await page.locator('.tabs .tab', { hasText: /^Prospect$/ }).click();
    await action(page, 'Save').click();
    await expect(notice(page)).toHaveText('You have 4 notifications. Select to view.');
    await notice(page).getByRole('button').click();
    await notice(page).getByRole('button', { name: 'VAT Number: Required fields must be filled in.' }).click(); // on another tab: it is opened
    await expect(page.locator('#f-prospect-vat_no')).toBeFocused();
    await page.keyboard.type('33AAHCC5521K1Z9');
    await page.locator('#f-prospect-registration_no').fill('U61100TN2015PTC099812');
    await page.locator('#f-prospect-requested_credit_limit').fill('80000');
    await page.locator('#f-prospect-requested_limit_expiry').fill('2027-12-31');
    await expect(notice(page)).toHaveCount(0);
    await page.locator('#f-prospect-finance_recipient_id').click();
    await expect(page.locator('.pop .pop-item')).toHaveText(['Fatima Khan']); // finance users only
    await page.locator('.pop .pop-item').first().click();
    await action(page, 'Save').click();
    await expect(status(page)).toHaveText('Credit Check Requested');

    // Finance is told, opens the prospect from the bell, enters the results and converts it
    const finance = await (await browser.newContext({ baseURL: new URL(url).origin, viewport: { width: 1440, height: 900 } })).newPage();
    const financeProblems = watch(finance);
    await login(finance, 'finance@navigatorsealand.com');
    await expect(finance.locator('.bell .dot')).toHaveText(/^\d+$/);
    const unread = Number(await finance.locator('.bell .dot').textContent());
    expect(unread).toBeGreaterThanOrEqual(3);
    await finance.getByRole('button', { name: `Notifications, ${unread} unread` }).click();
    await expect(finance.locator('.note').first()).toContainText(`Credit check requested: ${NAME}`);
    await expect(finance.locator('.note').first()).toContainText('Arjun Mehta asks for a credit check on prospect');
    await expect(finance.locator('.note').first()).toContainText('Requested limit USD 80,000.00, until 2027-12-31.');
    await finance.locator('.note').first().click();
    await expect(finance).toHaveURL(url);
    await expect(finance.locator('.bell .dot')).toHaveText(String(unread - 1));
    await expect(finance.locator('#f-prospect-name')).toBeDisabled(); // the prospect itself stays with sales
    await finance.locator('.tabs .tab', { hasText: 'Credit Check Details' }).click();
    await expect(finance.locator('#f-prospect-registration_no')).toBeDisabled();
    await expect(action(finance, 'Convert to Account')).toBeEnabled();
    await action(finance, 'Convert to Account').click();
    await finance.locator('.modal').getByRole('button', { name: 'Convert to Account' }).click();
    await expect(finance.locator('.content > .notice')).toHaveText('You have 3 notifications. Select to view.'); // the results come first
    await finance.locator('#f-prospect-credit_rating').fill('A1');
    await finance.locator('#f-prospect-obtained_credit_limit').fill('60000');
    await finance.locator('#f-prospect-obtained_limit_expiry').fill('2027-12-31');
    await finance.locator('#f-prospect-credit_remarks').fill('Limit set at 75% of the request for the first year.');
    await action(finance, 'Save').click();
    await expect(finance.locator('.toast-ok').last()).toContainText('saved');
    await action(finance, 'Convert to Account').click();
    await finance.locator('.modal').getByRole('button', { name: 'Convert to Account' }).click();
    await expect(status(finance)).toHaveText('Converted');
    await expect(finance.locator('.toast-ok').last()).toContainText(/Account ORG\d+ created for Coral Reef Marine Services Pvt Ltd\. Arjun Mehta has been notified\./);
    await expect(finance.locator('#f-prospect-organization_id')).toHaveText(NAME);
    await finance.goto('/e/prospect?view=credit');
    await expect(finance.locator('.pagehead h1')).toHaveText('Credit Check Requests');
    await expect(finance.locator('table.grid tbody tr')).toHaveCount(1); // only the demo request is still waiting
    expect(financeProblems.filter((x) => !/status of 400/.test(x))).toEqual([]); // converting before the results were in was refused, as meant
    await finance.context().close();

    // the owner is told, and the account is a customer with the limit and the contacts
    await page.reload();
    await page.getByRole('button', { name: /Notifications, \d+ unread/ }).click();
    await expect(page.locator('.note').first()).toContainText(`${NAME} is now an account`);
    await expect(page.locator('.note').first()).toContainText('Credit limit USD 60,000.00, until 2027-12-31.');
    await page.locator('.note').first().click();
    await expect(status(page)).toHaveText('Converted');
    await expect(page.getByText('This prospect is Converted and can no longer be edited.')).toBeVisible();
    await expect(page.locator('#f-prospect-account_number')).toHaveText(/^ORG\d+$/);
    await page.goto('/e/organization?view=customers');
    await page.getByRole('searchbox', { name: 'Search Organizations' }).fill('Coral Reef');
    await expect(page.locator('table.grid tbody tr')).toHaveCount(1);
    await page.locator('table.grid tbody tr td a').first().click();
    await expect(page.locator('#f-organization-name')).toHaveValue(NAME);
    await expect(page.locator('#f-organization-credit_limit')).toHaveValue(String(60000 * 88)); // kept in the base currency
    await expect(page.locator('.lines tbody tr')).toHaveCount(2);
    await page.locator('.tabs .tab', { hasText: 'Opportunities' }).click();
    await expect(page.locator('table.grid tbody tr')).toContainText(['Coral Reef: supply base cargo to Ras Laffan']);
    expect(problems).toEqual([]);
  });

  test('a prospect of the same name is questioned before it is saved', async ({ page }) => {
    const problems = watch(page);
    await login(page, 'sales@navigatorsealand.com');
    await page.goto('/e/prospect/new');
    await page.locator('#f-prospect-name').fill('Sahyadri Wind Components Ltd');
    await page.locator('#f-prospect-street').fill('Plot 9');
    await page.locator('#f-prospect-city').fill('Pune');
    await pick(page, page.locator('#f-prospect-country_id'), 'India', /^IN - India$/);
    await page.locator('#f-prospect-phone').fill('+91 20 5550 0100');
    await page.locator('#f-prospect-abc_code').selectOption('C');
    await pick(page, page.locator('#f-prospect-segment_id'), 'Power', 'Power & Energy');
    await action(page, 'Save').click();
    await expect(page.locator('.modal')).toContainText('A prospect named "Sahyadri Wind Components Ltd" already exists in Pune. Save this one as well?');
    await page.locator('.modal').getByRole('button', { name: 'Go back' }).click();
    await expect(page).toHaveURL(/\/e\/prospect\/new$/);
    await action(page, 'Save').click();
    await page.locator('.modal').getByRole('button', { name: 'Ignore and save' }).click();
    await expect(page).toHaveURL(/\/e\/prospect\/\d+$/);
    expect(problems.filter((x) => !/409/.test(x))).toEqual([]);
  });

  test('someone outside sales and finance can look but not change', async ({ page }) => {
    await login(page, 'manager@navigatorsealand.com');
    await page.goto('/e/prospect?view=credit');
    await page.locator('table.grid tbody tr td a').first().click();
    await expect(action(page, 'Save')).toHaveCount(0);
    await expect(action(page, 'Convert to Account')).toHaveCount(0);
    await page.locator('.tabs .tab', { hasText: 'Credit Check Details' }).click();
    await expect(page.locator('#f-prospect-credit_rating')).toBeDisabled();
    await expect(page.locator('#f-prospect-notify_finance')).toBeDisabled();
  });
});

test.describe('tools that save typing', () => {
  const EMAIL = `From: Anita Rao <contact@zenithtextiles.example>
Subject: Rate request

Dear team,
Please quote for 2 x 40HC from Nhava Sheva to Hamburg, cotton fabric, about 38,000 kg, ready by 20 Jan 2027. FOB terms.

Regards,
Anita Rao`;

  test('a customer email becomes an enquiry and a draft quotation with the agreed rates', async ({ page }) => {
    const problems = watch(page);
    await login(page, 'sales@navigatorsealand.com');
    await page.goto('/e/enquiry');
    await page.getByRole('link', { name: 'From email', exact: true }).click();
    await expect(page.locator('.pagehead h1')).toHaveText('Enquiry from Email');
    await page.locator('#mail-text').fill(EMAIL);
    await page.getByRole('button', { name: 'Create enquiry and quotation' }).click();
    await expect(page.locator('.steps li').nth(1)).toContainText(/Enquiry ENQ\d\d-\d{5} created for Zenith Textiles/);
    await expect(page.locator('.steps')).toContainText(/Draft quotation QT\d\d-\d{5} created/);
    await page.getByRole('link', { name: /Open quotation QT/ }).click();
    await expect(status(page)).toHaveText('Draft');
    await expect(page.locator('#f-quotation-customer_id')).toHaveValue('Zenith Textiles Pvt Ltd');
    // the charges come from the customer's contract for this route
    const charges = page.locator('.panel.section').filter({ has: page.locator('.sechead h3', { hasText: /^Charges$/ }) }).locator('.lines tbody tr');
    await expect(charges.first()).toBeVisible();
    expect(await charges.count()).toBeGreaterThanOrEqual(3);
    expect(problems).toEqual([]);
  });

  test('a document is read into a new shipment, and nothing is saved until Save', async ({ page }) => {
    const problems = watch(page);
    await login(page, 'ops@navigatorsealand.com');
    const before = (await (await page.request.get('/api/e/shipment')).json()).total;
    await page.goto('/e/shipment/new');
    await action(page, 'Read from document').click();
    await page.locator('#cap-text').fill('Booking confirmation\nPOL: Nhava Sheva\nPOD: Hamburg\nETD 22 Jan 2027\nGross weight 38,400 kg, 2 x 40HC\nBooking no: MAEU99887766');
    await page.locator('.modal').getByRole('button', { name: 'Read', exact: true }).click();
    await expect(page.locator('.modal table.grid')).toContainText('38,400');
    await expect(page.locator('.modal table.grid')).toContainText('Nhava Sheva');
    await page.locator('.modal').getByRole('button', { name: 'Fill the form' }).click();
    await expect(page.locator('.alert.info')).toContainText('Read from the document. Check before saving');
    await expect(page.locator('#f-shipment-mode')).toHaveValue('SEA');
    await page.locator('.tabs .tab', { hasText: 'Routing' }).click();
    await expect(page.locator('#f-shipment-origin_id')).toHaveValue(/Nhava Sheva/);
    await expect(page.locator('#f-shipment-destination_id')).toHaveValue(/Hamburg/);
    expect((await (await page.request.get('/api/e/shipment')).json()).total).toBe(before);
    expect(problems).toEqual([]);
  });

  test('a shipment is tracked with the carrier, given a custom field and copied to a new job', async ({ page }) => {
    const problems = watch(page);
    await login(page);
    await page.goto('/e/shipment/1');
    await settled(page);
    const job = await page.locator('.formbar h1 .mono').textContent();
    // steps beyond the first few are under More
    await action(page, 'More').click();
    await page.locator('.pop .pop-item', { hasText: 'Track with Carrier' }).click();
    await expect(page.locator('.modal h2')).toContainText('Track with');
    await expect(page.locator('.modal .reveal a').first()).toHaveAttribute('href', /^https:\/\/.+MSKU\d{7}/);
    await page.locator('.modal').getByRole('button', { name: 'Close' }).click();
    // a field added by an administrator is kept with the record
    await page.locator('#f-shipment-custom-cargo_insured_by').selectOption('Customer');
    await action(page, 'Save').click();
    await expect(page.locator('.toast-ok')).toContainText('saved');
    await page.reload();
    await expect(page.locator('#f-shipment-custom-cargo_insured_by')).toHaveValue('Customer');
    await page.locator('.tabs .tab', { hasText: 'History' }).click();
    await expect(page.locator('.timeline')).toContainText('Cargo Insured By');
    // copy: same parties and cargo, no document numbers, its own job number once saved
    await action(page, 'More').click();
    await page.locator('.pop .pop-item', { hasText: 'Copy to a new shipment' }).click();
    await expect(page).toHaveURL(/\/e\/shipment\/new$/);
    await expect(page.locator('.alert.info')).toContainText('This is a copy');
    await expect(page.locator('#f-shipment-customer_id')).toHaveValue('Zenith Textiles Pvt Ltd');
    await expect(page.locator('#f-shipment-hbl_no')).toHaveValue('');
    await expect(page.locator('#f-shipment-number')).toHaveText(/^\s*$/);
    await action(page, 'Save').click();
    await expect(page).toHaveURL(/\/e\/shipment\/\d+$/);
    await expect(status(page)).toHaveText('Draft');
    await expect(page.locator('.formbar h1 .mono')).not.toHaveText(job as string);
    await page.locator('.tabs .tab', { hasText: 'Charges' }).click();
    expect(await page.locator('.lines tbody tr').count()).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });

  test('several records are changed in one go', async ({ page }) => {
    const problems = watch(page);
    await login(page, 'ops@navigatorsealand.com');
    await page.goto('/e/shipment?f.status=Draft');
    await settled(page);
    const rows = page.locator('table.grid tbody tr');
    const n = await rows.count();
    expect(n).toBeGreaterThan(1);
    await page.getByLabel('Select every row on this page').check();
    await page.getByRole('button', { name: `Bulk Update (${n})` }).click();
    const update = page.locator('.modal').getByRole('button', { name: `Update ${n}` });
    await expect(update).toBeDisabled();
    await page.locator('#bulk-field').selectOption({ label: 'Customer Reference' });
    await page.locator('#bulk-value').fill('PO BULK-77');
    await update.click();
    await expect(page.locator('.toast-ok')).toContainText(`${n} Shipments updated`);
    await expect(page.locator('.modal')).toHaveCount(0);
    const after = (await (await page.request.get('/api/e/shipment?f.status=Draft')).json()).rows;
    expect(after.map((r: any) => r.customer_ref)).toEqual(Array(n).fill('PO BULK-77'));
    // a status cannot be set this way: it is not on offer
    await page.getByLabel('Select every row on this page').check();
    await page.getByRole('button', { name: /Bulk Update/ }).click();
    await expect(page.locator('#bulk-field option', { hasText: /^Status$/ })).toHaveCount(0);
    expect(problems).toEqual([]);
  });

  test('each user chooses the language of the menus and buttons', async ({ page }) => {
    const problems = watch(page);
    await login(page, 'warehouse@navigatorsealand.com');
    await page.locator('.userbtn').click();
    await page.locator('.pop .pop-item', { hasText: 'Hindi' }).click();
    await expect(page.locator('.nav-top').first()).toContainText('डैशबोर्ड');
    await expect(page.locator('html')).toHaveAttribute('lang', 'hi');
    await page.reload(); // kept for the user, not just for this page
    await expect(page.locator('.nav-top').first()).toContainText('डैशबोर्ड');
    await page.locator('.userbtn').click();
    await page.locator('.pop .pop-item', { hasText: 'Arabic' }).click();
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await page.locator('.userbtn').click();
    await page.locator('.pop .pop-item', { hasText: 'English' }).click();
    await expect(page.locator('.nav-top').first()).toContainText('Dashboard');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    expect(problems).toEqual([]);
  });
});

test.describe('connections to other systems', () => {
  test('the integrations page shows what is connected, sends the outbox and exports the books', async ({ page }) => {
    const problems = watch(page);
    await login(page);
    await page.goto('/integrations');
    const rows = page.locator('.panel.section').first().locator('tbody tr');
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(0)).toContainText(/Email\s*Not connected/);
    await expect(rows.nth(2)).toContainText('ANTHROPIC_API_KEY');
    await page.getByRole('button', { name: 'Send now' }).click();
    await expect(page.locator('.toast').last()).toContainText(/\d+ sent, \d+ failed, \d+ waiting for a connection/);
    await page.locator('#exp-from').fill('2020-01-01');
    for (const [format, ext] of [['tally', 'xml'], ['csv', 'csv']]) {
      await page.locator('#exp-format').selectOption(format);
      const download = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Download posted journals' }).click();
      expect((await download).suggestedFilename()).toMatch(new RegExp(`^journals_2020-01-01_\\d{4}-\\d\\d-\\d\\d.*\\.${ext}$`));
    }
    const api = await (await page.request.get('/api/openapi.json')).json();
    expect(api.openapi).toMatch(/^3\./);
    expect(Object.keys(api.paths).length).toBeGreaterThan(50);
    expect(problems).toEqual([]);
  });

  test('the assistant says how to connect it when no AI account is set', async ({ page }) => {
    await login(page, 'ops@navigatorsealand.com');
    await page.goto('/assistant');
    await expect(page.locator('.content')).toContainText('The assistant is not connected yet.');
    await expect(page.locator('.content')).toContainText('ANTHROPIC_API_KEY');
    expect((await page.request.post('/api/ai/chat', { data: { messages: [{ role: 'user', content: 'How many shipments are open?' }] } })).status()).toBe(400);
  });

  test('the app can be installed on a phone or desktop and never keeps business data offline', async ({ page }) => {
    await login(page);
    const manifest = await (await page.request.get('/manifest.webmanifest')).json();
    expect(manifest.name).toBe('Navigator One');
    expect(manifest.display).toBe('standalone');
    for (const icon of manifest.icons) expect((await page.request.get(icon.src)).status(), icon.src).toBe(200);
    expect(await page.evaluate(async () => !!(await navigator.serviceWorker.ready).active)).toBe(true);
    await page.goto('/e/shipment');
    await settled(page);
    const kept = await page.evaluate(async () => { const out: string[] = []; for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) out.push(new URL(r.url).pathname); return out; });
    expect(kept.filter((p) => p.startsWith('/api/'))).toEqual([]);
  });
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
