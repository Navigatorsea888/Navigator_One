// The film: what is said and what happens on screen, chapter by chapter.
// Each segment has `say` (the narration, also used for subtitles) and `run` (what the presenter does while it is spoken).
// Inside `run`, `await h.at(0.5)` waits until half of that segment's narration has been spoken.
// A segment with `sync: 12` measures those fractions against 12 seconds instead, so the steps keep their pace
// when the narration is longer than that.

const ADMIN = 'admin@navigatorsealand.com';
const CUSTOMER = 'customer@zenithtextiles.example';
const PASSWORD = process.env.ADMIN_PASSWORD || 'Navigator@2026';
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

/** A container number with a correct ISO 6346 check digit. */
function containerNo(prefix, serial) {
  const body = prefix + serial;
  const val = (ch) => (/\d/.test(ch) ? Number(ch) : [10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 34, 35, 36, 37, 38][ch.charCodeAt(0) - 65]);
  const sum = [...body].reduce((s, ch, i) => s + val(ch) * 2 ** i, 0);
  return body + ((sum % 11) % 10);
}

const TOTAL = 9;
const part = (n, title, sub, chips) => ({ kicker: `Part ${n} of ${TOTAL}`, title, sub, chips });

export const chapters = [
  // ------------------------------------------------------------------------------------------------ introduction
  {
    id: '00-intro', title: 'Introduction',
    card: { kicker: 'Complete walkthrough', title: 'Navigator One', sub: 'Freight forwarding for sea, air and land: one shipment, followed end to end.', chips: ['Sales', 'Operations', 'Customs', 'Transport', 'Warehouse', 'Finance', 'HR', 'Administration', 'Customer portal'], foot: 'Navigator Sea Land' },
    cardSay: 'Welcome to Navigator One, the freight forwarding system for sea, air and land. In this walkthrough, we follow one shipment from the first enquiry to the money in the bank. Then we tour customs, transport, the warehouse, the accounts, H R and administration.',
    segments: [],
  },

  // ------------------------------------------------------------------------------------------------ 1 getting around
  {
    id: '01-basics', title: 'Signing in and getting around',
    card: part(1, 'Signing in and getting around', 'The dashboard, the menu, lists, search and records.', ['Sign in', 'Dashboard', 'Menu', 'Lists', 'Search', 'Records']),
    cardSay: 'Part one. Signing in, and finding your way around.',
    open: async (h) => { await h.page.goto('/'); await h.page.locator('#email').waitFor(); },
    segments: [
      { id: 'signin', say: 'Open Navigator One in your browser, and sign in with your work email and password.',
        run: async (h) => {
          await h.type('#email', ADMIN);
          await h.type('#password', PASSWORD);
          await h.click(h.page.getByRole('button', { name: 'Sign in' }));
          await h.page.locator('.kpis .kpi').first().waitFor();
        } },
      { id: 'dashboard', say: 'The dashboard opens first. Across the top are today\'s key figures: active shipments, new jobs, revenue, and what customers and vendors owe. Below are revenue and cost by month, shipments by mode, and the jobs departing and arriving in the next two weeks.',
        run: async (h) => {
          await h.at(0.12); await h.ring('.kpis', 5200);
          await h.at(0.52); await h.ring(h.page.locator('.chart').nth(0).locator('xpath=ancestor::*[contains(@class,"panel")][1]'), 2200);
          await h.ring(h.page.locator('.chart').nth(1).locator('xpath=ancestor::*[contains(@class,"panel")][1]'), 1900);
          await h.at(0.8); await h.point(h.page.getByText('Departing in 14 days')); await h.pause(700); await h.point(h.page.getByText('Arriving in 14 days'));
        } },
      { id: 'menu', say: 'Every module lives in the menu on the left: sales, operations, transport, customs, warehouse, finance, H R, master data and administration. Click a heading to open it.',
        run: async (h) => {
          const groups = h.page.locator('.nav-group > button');
          const n = await groups.count();
          await h.at(0.2);
          for (let i = 0; i < n; i++) { await h.point(groups.nth(i), { x: 0.4 }); await h.pause(330); }
          await h.at(0.82);
          await h.menu('Operations', 'All Shipments');
        } },
      { id: 'lists', say: 'Every list works the same way. The tabs across the top are saved views. Filter with the drop-downs, search for any text, and click a column heading to sort. Export downloads what you see as a spreadsheet file, and Import loads records from one.',
        run: async (h) => {
          await h.at(0.1); await h.click(h.page.locator('.tabs .tab', { hasText: 'Sea Export' })); await h.settled(); await h.pause(500);
          await h.click(h.page.locator('.tabs .tab', { hasText: 'Air Import' })); await h.settled(); await h.pause(400);
          await h.click(h.page.locator('.tabs .tab', { hasText: /^All$/ })); await h.settled();
          await h.at(0.28); await h.select(h.page.locator('.toolbar label', { hasText: 'Status' }).locator('select'), 'Arrived'); await h.pause(700);
          await h.click(h.page.getByRole('button', { name: 'Clear filters' }));
          await h.at(0.42); await h.type('.toolbar input[type=search]', 'Zenith'); await h.pause(700);
          await h.click(h.page.getByRole('button', { name: 'Clear filters' }));
          await h.at(0.56); await h.click(h.page.locator('th', { hasText: 'Job No.' })); await h.pause(400);
          await h.at(0.68); await h.ring(h.page.locator('.pagehead').getByRole('button', { name: 'Export' }).or(h.page.locator('.pagehead a', { hasText: 'Export' })).first(), 1300);
          await h.ring(h.page.locator('.pagehead label, .pagehead button', { hasText: 'Import' }).first(), 1300);
        } },
      { id: 'search', say: 'The search box at the top finds anything, from anywhere: a job number, a bill of lading, a container number, a customer or an invoice.',
        run: async (h) => {
          await h.at(0.1); await h.type('.topbar .search input', 'MSKU7411251', { delay: 85 });
          await h.page.locator('.topbar .pop-item').first().waitFor();
          await h.at(0.72); await h.click(h.page.locator('.topbar .pop-item').first()); await h.settled();
        } },
      { id: 'record', say: 'A record opens as a form. Its sections are tabs. The status sits beside the number, and the buttons at the top right show only the next steps that status allows. Files holds the attachments, and History shows who changed what, and when.',
        run: async (h) => {
          await h.at(0.1); await h.ring('.tabs', 2200, 4);
          await h.at(0.3); await h.ring(['.formbar h1', '.formbar .badge'], 2200);
          await h.at(0.46); await h.ring([h.action('Mark Arrived'), h.action('Mark Delivered'), h.action('Create Customer Invoice'), h.action('Create Vendor Bills')], 2600, 4);
          await h.at(0.7); await h.tab('Files'); await h.pause(900);
          await h.at(0.84); await h.tab('History');
        } },
    ],
  },

  // ------------------------------------------------------------------------------------------------ 2 sales
  {
    id: '02-sales', title: 'Sales: lead to accepted quotation', login: ADMIN,
    card: part(2, 'Sales and CRM', 'From a lead to an accepted quotation.', ['Leads', 'Enquiries', 'Rate Finder', 'Quotations']),
    cardSay: 'Part two. Sales: from a lead, to an accepted quotation.',
    open: async (h) => { await h.page.goto('/e/lead?board=1'); await h.page.locator('.board .kcard').first().waitFor(); },
    segments: [
      { id: 'leads', say: 'Sales starts with leads. On the board, each column is a stage. Drag a card to move a lead forward. When a lead is ready to trade, open it and convert it into a customer with one click.',
        run: async (h) => {
          const col = (name) => h.page.locator('.board .col').filter({ has: h.page.locator('h4', { hasText: name }) });
          await h.at(0.16); await h.ring([col('New').locator('h4'), col('Contacted').locator('h4'), col('Qualified').locator('h4')], 1800, 5);
          await h.at(0.36); await h.drag(col('New').locator('.kcard').first(), col('Contacted')); await h.pause(900);
          await h.at(0.62); await h.click(col('Qualified').locator('.kcard').first()); await h.settled();
          await h.at(0.82); await h.ring(h.action('Convert to Customer'), 2000);
        } },
      { id: 'enquiry', say: 'When a customer asks for a price, record it as an enquiry. Choose the customer: start typing, and pick from the list. Add the contact, the origin and destination ports, the commodity, the containers and the weight. Then save, and the enquiry gets its own number. The quotation, and later the shipment, both link back to it.',
        run: async (h) => {
          await h.menu('Sales & CRM', 'Enquiries');
          await h.click(h.page.getByRole('link', { name: /New Enquiry/ }));
          await h.pick('#f-enquiry-customer_id', 'Zenith', 'Zenith Textiles');
          await h.type('#f-enquiry-contact_name', 'Lakshmi Raman');
          await h.pick('#f-enquiry-origin_id', 'INNSA', 'Nhava Sheva');
          await h.pick('#f-enquiry-destination_id', 'DEHAM', 'Hamburg');
          await h.type('#f-enquiry-commodity', 'Cotton garments');
          await h.type('#f-enquiry-containers', '1 x 40HC');
          await h.type('#f-enquiry-gross_weight', '18500');
          await h.click(h.action('Save'));
          await h.page.waitForURL(/\/e\/enquiry\/\d+/);
          await h.pause(600);
        } },
      { id: 'rates', say: 'Rate Finder compares what the carriers charge on that lane. Pick the origin and the destination, and every valid rate lines up side by side, with its buying rate, selling rate and margin. Tick the ones you want, and they can go straight into a quotation.',
        run: async (h, st) => {
          st.enquiryUrl = h.page.url();
          await h.menu('Sales & CRM', 'Rate Finder');
          await h.pick(h.page.locator('.toolbar .ref input').nth(0), 'INNSA', 'Nhava Sheva');
          await h.pick(h.page.locator('.toolbar .ref input').nth(1), 'DEHAM', 'Hamburg');
          await h.click(h.page.getByRole('button', { name: 'Find rates' }));
          await h.page.locator('table.grid tbody tr').first().waitFor();
          await h.pause(500);
          await h.ring('table.grid', 2600, 2);
          await h.at(0.74); await h.point(h.page.locator('table.grid tbody tr input[type=checkbox]').nth(1)); await h.pause(500);
          await h.ring(h.page.getByRole('button', { name: 'Create quotation' }), 1600);
        } },
      { id: 'quote-create', say: 'Back on the enquiry, Create Quotation carries the customer, the route and the cargo across, so nothing is typed twice.',
        run: async (h) => {
          await h.menu('Sales & CRM', 'Enquiries');
          await h.click(h.page.locator('table.grid tbody tr td a').first()); await h.settled();
          await h.at(0.3); await h.click(h.action('Create Quotation'));
          await h.page.waitForURL(/\/e\/quotation\/\d+/); await h.settled();
          await h.at(0.6); await h.ring(['#f-quotation-customer_id', '#f-quotation-origin_id', '#f-quotation-destination_id'], 2200, 4);
        } },
      { id: 'quote-lines', say: 'Now add the charges, line by line. Pick a charge code, such as ocean freight, and enter the selling rate. Then choose the vendor, and enter the cost. Each side can be in its own currency. Add as many lines as the job needs: terminal handling, the bill of lading fee, and so on. As you type, revenue, cost, profit and margin update straight away. So you know what the job will earn before the price ever reaches the customer.',
        run: async (h, st) => {
          st.quotationUrl = h.page.url();
          const add = h.page.getByRole('button', { name: 'Add line' });
          await h.click(add);
          await h.pick(await h.cell('Charges', 0, 'Charge'), 'OFR', 'Ocean Freight');
          await h.type(await h.cell('Charges', 0, 'Sell Rate'), '185000');
          await h.pick(await h.cell('Charges', 0, 'Vendor'), 'Maersk', /Maersk/);
          await h.type(await h.cell('Charges', 0, 'Cost Rate'), '158000');
          await h.click(add);
          await h.pick(await h.cell('Charges', 1, 'Charge'), 'THCO', 'Terminal Handling - Origin');
          await h.type(await h.cell('Charges', 1, 'Sell Rate'), '12500');
          await h.pick(await h.cell('Charges', 1, 'Vendor'), 'Maersk', /Maersk/);
          await h.type(await h.cell('Charges', 1, 'Cost Rate'), '9800');
          await h.click(add);
          await h.pick(await h.cell('Charges', 2, 'Charge'), 'BLF', 'Bill of Lading');
          await h.type(await h.cell('Charges', 2, 'Sell Rate'), '4500');
          await h.ring(['#f-quotation-revenue_total', '#f-quotation-cost_total', '#f-quotation-profit', '#f-quotation-margin_pct'], 2600, 5);
        } },
      { id: 'quote-send', say: 'Save, then mark the quotation as sent. From here it is locked against changes. If the customer wants a different price, use Revise. Print gives you the quotation on your own letterhead, ready to send. When the customer agrees, mark it accepted.',
        run: async (h) => {
          await h.click(h.action('Save')); await h.pause(700);
          await h.at(0.1); await h.click(h.action('Mark as Sent')); await h.pause(400);
          await h.ring('.formbar .badge', 1000);
          await h.at(0.3); await h.ring(h.action('Revise'), 1100);
          await h.at(0.44); await h.showDoc('Quotation', 3000, { linger: 500 });
          await h.at(0.86); await h.click(h.action('Customer Accepted')); await h.pause(400);
          await h.ring('.formbar .badge', 1500);
        } },
    ],
  },

  // ------------------------------------------------------------------------------------------------ 3 operations
  {
    id: '03-operations', title: 'Operations: running the shipment', login: ADMIN,
    card: part(3, 'Operations', 'Running the shipment: booking, cargo, documents and tracking.', ['Shipments', 'Routing', 'Containers', 'Documents', 'Milestones', 'Consolidation', 'Tasks']),
    cardSay: 'Part three. Operations: running the shipment.',
    open: async (h, st) => { await h.page.goto(st.quotationUrl); await h.action('Convert to Shipment').waitFor(); },
    segments: [
      { id: 'convert', say: 'An accepted quotation becomes a shipment with one button. The job gets its own number, and the quoted charges come across as the job\'s budget.',
        run: async (h, st) => {
          await h.at(0.1); await h.click(h.action('Convert to Shipment'));
          await h.click(h.page.locator('.modal').getByRole('button', { name: 'Convert to Shipment' }));
          await h.page.waitForURL(/\/e\/shipment\/\d+/); await h.settled();
          st.shipmentUrl = h.page.url();
          st.shipmentNo = (await h.page.locator('.formbar h1').innerText()).trim().split('\n').pop().trim();
          await h.at(0.45); await h.ring(['.formbar h1', '.formbar .badge'], 1800);
          await h.at(0.6); await h.tab('Charges'); await h.pause(400); await h.scroll(260);
        } },
      { id: 'parties', say: 'On the General tab, fill in the parties: the shipper, the consignee, the notify party and your overseas agent. Each one comes from your master data, so type a few letters and pick. Then enter the house and master bill of lading numbers.',
        run: async (h) => {
          await h.tab('General');
          await h.pick('#f-shipment-shipper_id', 'Zenith', 'Zenith Textiles');
          await h.pick('#f-shipment-consignee_id', 'Northwind', 'Northwind Retail');
          await h.pick('#f-shipment-notify_id', 'Northwind', 'Northwind Retail');
          await h.pick('#f-shipment-agent_id', 'Hanse', 'Hanse Logistik');
          await h.type('#f-shipment-hbl_no', 'NSLBOM2600201');
          await h.type('#f-shipment-mbl_no', 'MAEU240913377');
        } },
      { id: 'routing', say: 'Routing holds the carrier, the vessel and the voyage, the carrier\'s booking number, and the estimated dates of departure and arrival. These dates drive the dashboard, and the customer\'s tracking page.',
        run: async (h) => {
          await h.tab('Routing');
          await h.pick('#f-shipment-carrier_id', 'MAEU', /Maersk/);
          await h.pick('#f-shipment-vessel_id', 'Ocean', 'Ocean Meridian');
          await h.type('#f-shipment-voyage_no', '452W');
          await h.type('#f-shipment-booking_no', 'MAEU-BK-2608871');
          await h.fillDate('#f-shipment-etd', day(8));
          await h.fillDate('#f-shipment-eta', day(33));
        } },
      { id: 'cargo', say: 'On the Cargo tab, describe the goods and the number of packages. Then list each container, with its type, seal number and weight. Container numbers are checked against the international standard when you save.',
        run: async (h) => {
          await h.tab('Cargo');
          await h.type('#f-shipment-goods_description', "Men's cotton shirts, 1,150 cartons", { delay: 30 });
          await h.type('#f-shipment-pkgs', '1150');
          const panel = h.page.locator('.panel.section').filter({ has: h.page.locator('.sechead h3', { hasText: /^Containers$/ }) });
          await h.click(panel.getByRole('button', { name: 'Add line' }));
          await h.type(await h.cell('Containers', 0, 'Container No.'), containerNo('MSKU', '907032'), { delay: 70 });
          await h.pick(await h.cell('Containers', 0, 'Type'), '40HC', '40HC');
          await h.type(await h.cell('Containers', 0, 'Seal No.'), 'ML-IN482913');
          await h.type(await h.cell('Containers', 0, 'Gross (kg)'), '18500');
        } },
      { id: 'book', say: 'Save, then confirm the booking. The status moves to Booked, and Navigator One creates the checklist of tasks for the team, and the tracking milestones for the customer.',
        run: async (h) => {
          await h.click(h.action('Save')); await h.pause(900);
          await h.at(0.16); await h.click(h.action('Confirm Booking')); await h.pause(600);
          await h.ring('.formbar .badge', 1500);
          await h.at(0.5); await h.tab('Tasks'); await h.pause(1500);
          await h.at(0.76); await h.tab('Tracking');
        } },
      { id: 'documents', say: 'Print produces the documents for the job: the booking confirmation, the house bill of lading, the arrival notice, the delivery order, and a costing sheet for internal use.',
        run: async (h) => {
          await h.at(0.08); await h.showDoc('House Bill of Lading', 5200, { linger: 1500, scroll: 380 });
        } },
      { id: 'status', say: 'As the cargo moves, mark the job departed, arrived and delivered. Each step stamps its milestone with the date, and the dashboard and the customer\'s tracking page follow along.',
        run: async (h) => {
          await h.at(0.08); await h.click(h.action('Mark Departed')); await h.pause(500);
          await h.ring('.formbar .badge', 1500);
          await h.at(0.4); await h.tab('Tracking'); await h.pause(500);
          await h.ring('.panel.section table', 2400, 2);
        } },
      { id: 'consol', say: 'For groupage cargo, a consolidation ties several house shipments to one master bill of lading. Enter the master costs once, and Apportion spreads them across the houses, by weight or by volume.',
        run: async (h) => {
          await h.menu('Operations', 'Consolidations');
          await h.click(h.page.locator('table.grid tbody tr td a').first()); await h.settled();
          await h.at(0.3); await h.tab('House Shipments'); await h.pause(1400);
          await h.at(0.52); await h.tab('General'); await h.scroll(420);
          await h.ring(h.page.locator('.panel.section').filter({ has: h.page.locator('.sechead h3', { hasText: 'Master Costs' }) }), 2200, 2);
          await h.at(0.82); await h.ring(h.action('Apportion Costs to Houses'), 1800);
        } },
      { id: 'tasks', say: 'And the task board shows everyone what is due, across all jobs.',
        run: async (h) => {
          await h.menu('Operations', 'Tasks');
          await h.click(h.page.locator('.pagehead button', { hasText: 'Board' })); await h.settled();
          await h.pause(800);
        } },
    ],
  },

  // ------------------------------------------------------------------------------------------------ 4 customs and transport
  {
    id: '04-customs-transport', title: 'Customs and transport', login: ADMIN,
    card: part(4, 'Customs and transport', 'Declarations, duty, trucks and proof of delivery.', ['Declarations', 'Duty and tax', 'Transport orders', 'Vehicles', 'Drivers']),
    cardSay: 'Part four. Customs, and transport.',
    open: async (h) => { await h.page.goto('/e/customs_declaration'); await h.page.locator('table.grid tbody tr').first().waitFor(); },
    segments: [
      { id: 'customs', sync: 17.5, say: 'A customs declaration is raised against a shipment. Enter the items with their H S codes and values, and duty and tax are worked out line by line. Record the declaration number that customs gives you, then move the declaration through its stages: filed, assessed, duty paid and cleared. The duty payment reference and the clearance date are kept on the same record.',
        run: async (h) => {
          await h.at(0.06); await h.click(h.page.locator('table.grid tbody tr td a').first()); await h.settled();
          await h.at(0.26); await h.scroll(330);
          await h.ring(h.page.locator('.panel.section').filter({ has: h.page.locator('.sechead h3', { hasText: /^Items$/ }) }), 2600, 2);
          await h.at(0.5); await h.ring(['#f-customs_declaration-duty_total', '#f-customs_declaration-tax_total', '#f-customs_declaration-total_payable'], 2200, 5);
          await h.at(0.5); await h.scroll(-600, 500);
          await h.type('#f-customs_declaration-declaration_no', 'BE 4471295');
          await h.fillDate('#f-customs_declaration-declaration_date', day(0));
          await h.click(h.action('Save')); await h.pause(700);
          await h.at(0.78); await h.click(h.action('Mark Filed')); await h.pause(400);
          await h.ring('.formbar .badge', 1500);
        } },
      { id: 'transport', say: 'Transport orders cover pickup and delivery by road. Choose the transporter, the vehicle and the driver. Dispatch the truck, and when the goods arrive, confirm delivery with the name of the person who received them.',
        run: async (h) => {
          await h.menu('Transport', 'Transport Orders');
          await h.click(h.page.locator('table.grid tbody tr', { hasText: 'Planned' }).locator('td a').first()); await h.settled();
          await h.at(0.28); await h.ring(['#f-transport_order-transporter_id', '#f-transport_order-vehicle_id', '#f-transport_order-driver_id'], 2400, 4);
          await h.at(0.52); await h.click(h.action('Dispatch')); await h.pause(400);
          await h.ring('.formbar .badge', 1400);
          await h.at(0.76); await h.ring(h.action('Confirm Delivery'), 1800);
        } },
    ],
  },

  // ------------------------------------------------------------------------------------------------ 5 warehouse
  {
    id: '05-warehouse', title: 'Warehouse', login: ADMIN,
    card: part(5, 'Warehouse', 'Stock in, stock out, and what is on the shelf.', ['Goods receipts', 'Dispatches', 'Adjustments', 'Stock on hand', 'Stock ledger']),
    cardSay: 'Part five. The warehouse.',
    open: async (h) => { await h.page.goto('/e/wh_receipt'); await h.page.locator('table.grid tbody tr').first().waitFor(); },
    segments: [
      { id: 'receipt', say: 'The warehouse keeps stock for each customer. A goods receipt brings items in, each line to its own location and lot.',
        run: async (h) => {
          await h.at(0.1); await h.click(h.page.locator('table.grid tbody tr td a').first()); await h.settled();
          await h.at(0.45); await h.ring(h.page.locator('.panel.section').first(), 2600, 2);
        } },
      { id: 'dispatch', say: 'A dispatch sends them out again. Confirming it checks there is enough stock in that location, and takes it off the shelf. The delivery note prints from the same screen.',
        run: async (h) => {
          await h.menu('Warehouse', 'Dispatches');
          await h.click(h.page.locator('table.grid tbody tr', { hasText: 'Draft' }).locator('td a').first()); await h.settled();
          await h.at(0.4); await h.ring(h.page.locator('.panel.section').first(), 1800, 2);
          await h.at(0.62); await h.click(h.action('Confirm')); await h.pause(500);
          await h.click(h.page.locator('.modal').getByRole('button', { name: 'Confirm' })); await h.pause(500);
          await h.ring('.formbar .badge', 1400);
        } },
      { id: 'stock', say: 'Stock on Hand shows what is where at any moment, and every movement in or out is kept in the stock ledger.',
        run: async (h) => {
          await h.menu('Warehouse', 'Stock on Hand');
          await h.page.locator('table.grid').first().waitFor(); await h.pause(400);
          await h.ring('table.grid', 2200, 2);
          await h.at(0.5); await h.menu('Warehouse', 'Stock Movements'); await h.pause(700);
        } },
    ],
  },

  // ------------------------------------------------------------------------------------------------ 6 finance
  {
    id: '06-finance', title: 'Finance: billing, payments and the books', login: ADMIN,
    card: part(6, 'Finance', 'Billing the job, getting paid, and the books behind it.', ['Customer invoices', 'Receipts', 'Vendor bills', 'Job profit', 'Ledger', 'Reports']),
    cardSay: 'Part six. Finance: billing the job, getting paid, and the books behind it.',
    open: async (h, st) => { await h.page.goto(st.shipmentUrl); await h.action('Create Customer Invoice').waitFor(); },
    segments: [
      { id: 'invoice', say: 'Back on our shipment, Create Customer Invoice turns the job\'s selling charges into a draft invoice, with the tax worked out from each charge code.',
        run: async (h, st) => {
          await h.at(0.14); await h.click(h.action('Create Customer Invoice'));
          await h.page.waitForURL(/\/e\/invoice\/\d+/); await h.settled();
          st.invoiceUrl = h.page.url();
          await h.at(0.36); await h.scroll(300);
          await h.ring(h.page.locator('.panel.section').filter({ has: h.page.locator('.sechead h3', { hasText: /^Lines$/ }) }), 2000, 2);
          await h.ring(['#f-invoice-subtotal', '#f-invoice-tax_total', '#f-invoice-total'], 1600, 5);
        } },
      { id: 'post', say: 'Post it. The invoice takes its final number, and the entry goes into the ledger.',
        run: async (h) => {
          await h.scroll(-600, 400);
          await h.at(0.1); await h.click(h.action('Post')); await h.pause(500);
          await h.ring(['.formbar h1', '.formbar .badge'], 2200);
        } },
      { id: 'receipt', say: 'When the customer pays, Record Payment opens a receipt that is already matched to this invoice. Post the receipt, and the invoice shows as paid.',
        run: async (h, st) => {
          await h.at(0.1); await h.click(h.action('Record Payment'));
          await h.page.waitForURL(/\/e\/payment\/\d+/); await h.settled();
          await h.at(0.3); await h.ring(h.page.locator('.panel.section').first(), 1500, 2);
          await h.at(0.5); await h.click(h.action('Post')); await h.pause(400);
          await h.ring('.formbar .badge', 1000);
          await h.at(0.68); await h.curtain(true); await h.page.goto(st.invoiceUrl); await h.settled(); await h.curtain(false);
          await h.ring('.formbar .badge', 1800);
        } },
      { id: 'bills', sync: 9.4, say: 'Costs work the same way. Create Vendor Bills raises a bill for each vendor from the cost side of the job. Enter the vendor\'s own invoice number, save, and post. Posting puts the amount into accounts payable.',
        run: async (h, st) => {
          await h.curtain(true); await h.page.goto(st.shipmentUrl); await h.settled(); await h.curtain(false);
          await h.at(0.18); await h.click(h.action('Create Vendor Bills'));
          await h.page.waitForURL(/\/e\/invoice\/\d+/); await h.settled();
          await h.at(0.42); await h.type('#f-invoice-vendor_ref', 'MAEU-INV-778104');
          await h.click(h.action('Save')); await h.pause(700);
          await h.at(0.8); await h.click(h.action('Post')); await h.pause(400);
          await h.ring('.formbar .badge', 1300);
        } },
      { id: 'profit', say: 'Now the Charges tab on the job shows the actual profit, taken from posted invoices and bills, beside the estimate.',
        run: async (h, st) => {
          await h.curtain(true); await h.page.goto(st.shipmentUrl); await h.settled(); await h.curtain(false);
          await h.tab('Charges');
          await h.at(0.3); await h.ring(h.page.locator('.stat').first().locator('xpath=ancestor::*[contains(@class,"panel")][1]'), 3600, 2);
        } },
      { id: 'ledger', say: 'Everything you post lands in the general ledger automatically, as a balanced journal. Finance also has credit and debit notes, payments to vendors, manual journals, the chart of accounts, purchase orders and fixed assets.',
        run: async (h) => {
          await h.menu('Finance', 'Journals');
          await h.at(0.1); await h.click(h.page.locator('table.grid tbody tr td a').first()); await h.settled(); await h.pause(400);
          await h.ring(h.page.locator('.panel.section').first(), 2000, 2);
          await h.at(0.42);
          const g = h.page.locator('.nav-group').filter({ has: h.page.locator('> button', { hasText: 'Finance' }) }).locator('.nav-items a');
          for (const name of ['Credit Notes', 'Debit Notes', 'Payments', 'Journals', 'Chart of Accounts', 'Purchase Orders', 'Fixed Assets']) { await h.point(g.filter({ hasText: new RegExp(`^${name}$`) }), { x: 0.4 }); await h.pause(300); }
          await h.menu('Finance', 'Chart of Accounts'); await h.pause(700);
        } },
      { id: 'reports', sync: 18.1, say: 'Reports brings it all together: trial balance, profit and loss, balance sheet, receivables and payables aging, statements of account, tax summary and job profitability. Job profitability lists every job, with its estimated and its actual profit. The trial balance always balances, because every posting is a balanced journal. Choose the dates, run the report, and export it to a spreadsheet or print it.',
        run: async (h) => {
          await h.click(h.page.locator('.nav-top', { hasText: 'Reports' })); await h.pause(900);
          const open = async (name) => { await h.click(h.page.getByRole('link', { name }).first()); await h.page.locator('table.grid').first().waitFor(); await h.pause(400); };
          await h.at(0.14); await open(/Receivables Aging/);
          await h.at(0.3); await h.click(h.page.locator('.nav-top', { hasText: 'Reports' })); await open(/Job Profitability/);
          await h.at(0.48); await h.click(h.page.locator('.nav-top', { hasText: 'Reports' })); await open(/Trial Balance/);
          await h.scroll(900, 800); await h.ring('table.grid tr.r-total', 2000, 2);
          await h.at(0.84); await h.scroll(-1200, 500);
          await h.ring([h.page.locator('.pagehead').getByText('Export').first(), h.page.locator('.pagehead').getByText('Print').first()], 1600, 6);
        } },
    ],
  },

  // ------------------------------------------------------------------------------------------------ 7 HR
  {
    id: '07-hr', title: 'HR', login: ADMIN,
    card: part(7, 'HR', 'People, leave and expenses.', ['Employees', 'Departments', 'Leave requests', 'Expense claims']),
    cardSay: 'Part seven. H R.',
    open: async (h) => { await h.page.goto('/e/employee'); await h.page.locator('table.grid tbody tr').first().waitFor(); },
    segments: [
      { id: 'hr', sync: 11.9, say: 'H R keeps your employees and departments, their leave requests and their expense claims. A manager opens a leave request, and approves or rejects it. Once approved, it can no longer be edited. An expense claim lists what was spent, and can name the job it was spent on. Approve it, and it can then be marked as paid.',
        run: async (h) => {
          await h.at(0.08); await h.ring('table.grid', 1800, 2);
          await h.at(0.2); await h.menu('HR', 'Leave Requests');
          await h.click(h.page.locator('table.grid tbody tr', { hasText: 'Pending' }).locator('td a').first()); await h.settled();
          await h.at(0.4); await h.click(h.action('Approve')); await h.pause(400);
          await h.ring('.formbar .badge', 1000);
          await h.at(0.56); await h.menu('HR', 'Expense Claims');
          await h.click(h.page.locator('table.grid tbody tr td a').first()); await h.settled();
          await h.click(h.action('Approve')); await h.pause(400);
          await h.ring(h.action('Mark Paid'), 1500);
        } },
    ],
  },

  // ------------------------------------------------------------------------------------------------ 8 masters and administration
  {
    id: '08-setup', title: 'Master data and administration', login: ADMIN,
    card: part(8, 'Master data and administration', 'Set up once, used everywhere.', ['Customers and vendors', 'Ports', 'Charge codes', 'Currencies', 'Users', 'Roles', 'Audit log', 'Company settings']),
    cardSay: 'Part eight. Master data, and administration.',
    open: async (h) => { await h.page.goto('/e/organization'); await h.page.locator('table.grid tbody tr').first().waitFor(); },
    segments: [
      { id: 'masters', sync: 10.9, say: 'Master data is set up once and used everywhere: customers, vendors and agents; ports and airports; carriers and vessels; charge codes and tax codes; currencies and exchange rates. Add to any of them whenever you need.',
        run: async (h) => {
          await h.at(0.14); await h.click(h.page.locator('.tabs .tab', { hasText: 'Customers' })); await h.settled(); await h.pause(350);
          await h.click(h.page.locator('.tabs .tab', { hasText: 'Vendors' })); await h.settled(); await h.pause(350);
          await h.click(h.page.locator('.tabs .tab', { hasText: 'Agents' })); await h.settled();
          await h.at(0.42); await h.menu('Masters', 'Ports & Airports'); await h.pause(600);
          await h.at(0.62); await h.menu('Masters', 'Charge Codes'); await h.pause(600);
          await h.at(0.82); await h.menu('Masters', 'Currencies'); await h.pause(500);
        } },
      { id: 'users', say: 'Under Administration, create your users and give each one a role. A role decides, module by module, whether someone has full access, can only view, or has no access at all.',
        run: async (h) => {
          await h.menu('Administration', 'Users'); await h.pause(900);
          await h.at(0.3); await h.menu('Administration', 'Roles & Permissions');
          await h.click(h.page.locator('table.grid tbody tr td a', { hasText: 'Operations' }).first()); await h.settled();
          await h.at(0.5); await h.scroll(260);
          await h.ring(h.page.locator('th', { hasText: 'Access' }).locator('xpath=ancestor::table[1]'), 2800, 2);
        } },
      { id: 'audit', say: 'The audit log records every change. Company Settings holds your company details, base currency, default accounts, and the terms printed on your documents.',
        run: async (h) => {
          await h.menu('Administration', 'Audit Log'); await h.pause(1400);
          await h.at(0.3); await h.menu('Administration', 'Company Settings'); await h.pause(600);
          await h.at(0.6); await h.scroll(700, 1400);
        } },
    ],
  },

  // ------------------------------------------------------------------------------------------------ 9 portal and tracking
  {
    id: '09-portal', title: 'Customer portal and public tracking', login: ADMIN,
    card: part(9, 'Customer portal and tracking', 'What your customers see.', ['Own shipments only', 'Shared documents', 'New enquiries', 'Public tracking']),
    cardSay: 'Part nine. The customer portal, and public tracking.',
    open: async (h) => { await h.page.goto('/'); await h.page.locator('.kpis .kpi').first().waitFor(); },
    segments: [
      { id: 'portal-in', say: 'Customers can have their own sign-in. It is an ordinary user with the Customer Portal role, linked to the customer\'s company. Sign out, and sign in as a customer, to see what they see.',
        run: async (h) => {
          await h.click('.userbtn'); await h.click(h.page.getByRole('button', { name: 'Sign out' }));
          await h.page.locator('#email').waitFor();
          await h.type('#email', CUSTOMER, { delay: 38 });
          await h.type('#password', PASSWORD, { delay: 38 });
          await h.click(h.page.getByRole('button', { name: 'Sign in' }));
          await h.page.locator('.topbar').waitFor(); await h.settled();
        } },
      { id: 'portal-see', say: 'A customer sees only their own shipments, quotations and invoices. They see what they are charged, but never your costs, your profit, or another customer\'s data.',
        run: async (h) => {
          await h.menu('My Account', 'My Shipments'); await h.pause(600);
          await h.at(0.2); await h.ring('table.grid', 1800, 2);
          await h.at(0.42); await h.click(h.page.locator('table.grid tbody tr td a', { hasText: 'SE26-00001' }).first()); await h.settled();
          await h.at(0.6); await h.tab('Charges'); await h.pause(500);
          await h.ring('#f-shipment-revenue_total', 2200, 5);
        } },
      { id: 'portal-do', sync: 7.2, say: 'They can follow the milestones, download the documents you have chosen to share with them, and send you a new enquiry themselves. It arrives in your enquiry list, with their company already filled in.',
        run: async (h) => {
          await h.tab('Tracking'); await h.pause(1300);
          await h.at(0.3); await h.tab('Files'); await h.pause(800);
          await h.at(0.55); await h.menu('My Account', 'Enquiries');
          await h.click(h.page.getByRole('link', { name: /New Enquiry/ })); await h.settled();
          await h.ring('#f-enquiry-customer_id', 1500, 4);
        } },
      { id: 'tracking', say: 'And anyone holding a bill of lading number, or a container number, can follow a shipment on the public tracking page, with no sign-in at all. It shows the route, the vessel and the milestones, and nothing about prices.',
        run: async (h) => {
          await h.click('.userbtn'); await h.click(h.page.getByRole('button', { name: 'Sign out' }));
          await h.page.locator('#email').waitFor();
          await h.click(h.page.getByRole('link', { name: /Track a shipment/ }));
          await h.type(h.page.getByLabel('Tracking number'), 'NSLBOM2600147', { delay: 75 });
          await h.click(h.page.getByRole('button', { name: 'Track' }));
          await h.page.locator('.steps li').first().waitFor(); await h.pause(500);
          await h.ring('.steps', 2600, 6);
        } },
    ],
  },

  // ------------------------------------------------------------------------------------------------ close
  {
    id: '10-outro', title: 'Try it yourself',
    card: { kicker: 'Try it yourself', title: 'Up and running in three commands',
      steps: [['1', 'npm install', true], ['2', 'npm run build', true], ['3', 'npm start', true], ['Open', 'http://127.0.0.1:4000', true], ['Sign in', ADMIN, true], ['Password', 'in the README, under “Demo users”', false]],
      foot: 'Navigator One · open source' },
    cardSay: 'That is Navigator One, end to end: enquiry, quotation, shipment, documents, invoice and payment, with customs, transport, warehouse, accounts and H R around it. To try it yourself, run N P M install, N P M run build, and N P M start. Open the address it prints, and sign in with the demo administrator account listed in the read me file. Thanks for watching.',
    segments: [],
  },
];

/** Narration as written for the eye: the speech spells a few abbreviations out so they are pronounced properly. */
export const caption = (say) => say.replace(/\bH R\b/g, 'HR').replace(/\bH S\b/g, 'HS').replace(/\bN P M\b/g, 'npm').replace(/read me file/g, 'README file');
