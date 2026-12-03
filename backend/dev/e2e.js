/**
 * End-to-end backend scenarios against the in-memory Apps Script mock.
 * Run: node backend/dev/e2e.js
 */
const { createEnv } = require("./mock-gas");

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
    if (cond) passed++;
    else {
        failed++;
        console.log("FAIL:", name, extra !== undefined ? JSON.stringify(extra) : "");
    }
}
function ok(res, name) {
    check(name + " → " + (res.message || ""), res.success, res);
    return res.data;
}
// same values, keys in any order
function sameData(a, b) {
    const canon = (v) =>
        Array.isArray(v) ? v.map(canon)
            : v && typeof v === "object" ? Object.keys(v).sort().reduce((o, k) => ((o[k] = canon(v[k])), o), {})
                : v;
    return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

const env = createEnv();
const { ctx, call } = env;

// ---- setup + self tests ----
ctx.setupSheets();
const setupMsg = env.alerts.pop();
const pwd = /Password: (\S+)/.exec(setupMsg)[1];
check("setup created the owner", !!pwd, setupMsg);
ctx.setupSheets(); // idempotent
check("setup rerun ok", /already existed/.test(env.alerts.pop()));
const testMsg = ctx.runTests();
check("unit tests", /All \d+ tests passed/.test(testMsg), testMsg);

// ---- auth ----
check("no token rejected", call("getCatalog", {}).code === "AUTH_EXPIRED");
check("bad password", !call("login", { email: "owner@groovy.test", password: "nope" }).success);
const login = ok(call("login", { email: "OWNER@groovy.test", password: pwd }), "owner login");
const T = login.token;
check("owner role", login.user.role === "owner");

// ---- users ----
ok(call("saveUser", { name: "Sameer", email: "sameer@x.in", role: "salesperson", password: "shop-pass-1" }, T), "add salesperson");
ok(call("saveUser", { name: "Ayesha", email: "ayesha@x.in", role: "salesperson", password: "shop-pass-2" }, T), "add salesperson 2");
ok(call("saveUser", { name: "Imran", email: "imran@x.in", role: "manager", password: "shop-pass-3" }, T), "add manager");
const S1 = ok(call("login", { email: "sameer@x.in", password: "shop-pass-1" }), "salesperson login").token;
const S2 = ok(call("login", { email: "ayesha@x.in", password: "shop-pass-2" }), "salesman2 login").token;
const M = ok(call("login", { email: "imran@x.in", password: "shop-pass-3" }), "manager login").token;
check("salesperson cannot list users", call("listUsers", {}, S1).code === "FORBIDDEN");
check("salesperson cannot add product", call("saveProduct", {}, S1).code === "FORBIDDEN");

// ---- catalog ----
const boot = ok(call("bootstrap", {}, T), "bootstrap");
const cat = (n) => boot.catalog.categories.find((c) => c.name === n).id;
const bc = ok(call("generateBarcode", {}, T), "gen barcode").barcode;
check("barcode format", /^GF\d{6}$/.test(bc), bc);
const asad = ok(
    call("saveProduct", {
        name: "Asad EDP", brand_name: "Lattafa", category_id: cat("Eau De Parfum"), gender: "men", hsn: "3303", gst_rate: 18,
        variants: [{ size_label: "100ml", size_ml: 100, barcode: "0628113420084", mrp: 3500, sell_price: 1950, cost: 1400, opening_stock: 2 }],
    }, T),
    "add product with leading-zero barcode",
);
check("dup barcode rejected", !call("saveProduct", {
    name: "X", category_id: cat("Eau De Parfum"), variants: [{ size_label: "5ml", sell_price: 10, barcode: "0628113420084" }],
}, T).success);
check("price above MRP rejected", !call("saveProduct", {
    name: "Y", category_id: cat("Eau De Parfum"), variants: [{ size_label: "5ml", mrp: 100, sell_price: 110 }],
}, T).success);
ok(call("saveProduct", {
    name: "White Musk (Loose)", brand_name: "Groovy", category_id: cat("Loose Attar"), sale_type: "loose", hsn: "3303", gst_rate: 18,
    variants: [{ size_label: "", mrp: 30, sell_price: 25, cost: 12, opening_stock: 100, barcode: bc }],
}, T), "add loose attar");
ok(call("saveProduct", {
    name: "Crystal Bottle", brand_name: "Groovy", category_id: cat("Fancy Bottles"), gst_rate: 18,
    variants: [{ size_label: "6ml", mrp: 60, sell_price: 50, cost: 20, opening_stock: 10, barcode: "GF900001" }],
}, T), "add bottle");
let catg = ok(call("getCatalog", {}, T), "catalog");
const vAsad = catg.variants.find((v) => v.barcode === "0628113420084");
const vMusk = catg.variants.find((v) => v.barcode === bc);
const vBottle = catg.variants.find((v) => v.barcode === "GF900001");
check("leading zero kept", !!vAsad, catg.variants.map((v) => v.barcode));
check("loose unit ml", vMusk.unit === "ml" && vMusk.size_label === "Loose (per ml)");
check("salesperson catalog hides cost", call("getCatalog", {}, S1).data.variants.every((v) => v.avg_cost === undefined));

// ---- stock in (repeat scans merge) ----
const si = ok(call("stockIn", {
    supplier_note: "Lattafa distributor", bill_ref: "B-77",
    lines: [{ variant_id: vAsad.id, qty: 1, unit_cost: 1500 }, { variant_id: vAsad.id, qty: 1, unit_cost: 1500 }, { variant_id: vAsad.id, qty: 1, unit_cost: 1500 }],
}, M), "stock in x3 same item");
check("stock in merged to 5", si.stock.find((s) => s.id === vAsad.id).stock_qty === 5, si);
catg = ok(call("getCatalog", {}, T), "catalog after stock in");
check("weighted avg cost", catg.variants.find((v) => v.id === vAsad.id).avg_cost === 1460, catg.variants.find((v) => v.id === vAsad.id));
check("salesperson cannot stock in", call("stockIn", { lines: [{ variant_id: vAsad.id, qty: 1 }] }, S1).code === "FORBIDDEN");

// ---- sale: scanned twice + loose 6ml + bottle, bill discount, split cash+upi ----
const saleReq = {
    client_ref: "abc-1",
    lines: [
        { variant_id: vAsad.id, qty: 1 }, { variant_id: vAsad.id, qty: 1 },
        { variant_id: vMusk.id, qty: 6 }, { variant_id: vBottle.id, qty: 1 },
    ],
    bill_disc: 100,
    customer: { phone: "+91 98765 43210", name: "Rahul" },
    payments: [{ method: "cash", amount: 1000 }, { method: "upi", amount: 3100, reference: "UPI123" }],
    // tampered client price must be ignored
    price_hack: 1,
};
saleReq.lines[0].price = 1;
const sale = ok(call("completeSale", saleReq, S1), "sale by salesperson");
const s = sale.sale;
check("invoice format", /^GF\/\d\d-\d\d\/00001$/.test(s.invoice_no), s.invoice_no);
check("gross = 1950*2 + 25*6 + 50", s.gross === 4100, s);
check("grand = 4000", s.grand_total === 4000, s);
check("salesperson attributed", s.salesman_name === "Sameer");
check("change 100 from cash", s.change === 100, s);
check("merged into 3 lines", sale.items.length === 3 && sale.items[0].qty === 2);
check("payments cash net of change", sale.payments.find((p) => p.method === "cash").amount === 900, sale.payments);
check("tax adds up", Math.abs(s.cgst + s.sgst + s.taxable - s.grand_total + s.round_off) < 0.02, s);
// the reply is built from the rows just written, not read back — it must match a fresh read exactly
const saleRead = ok(call("getSale", { id: s.id }, S1), "bill read back");
check("sale reply equals the bill read back (salesperson)", sameData(sale, saleRead), { reply: sale, read: saleRead });
const again = ok(call("completeSale", saleReq, S1), "retry same client_ref");
check("idempotent retry", again.sale.id === s.id);
catg = ok(call("getCatalog", {}, T), "catalog after sale");
check("stock reduced", catg.variants.find((v) => v.id === vAsad.id).stock_qty === 3);
check("loose ml reduced", catg.variants.find((v) => v.id === vMusk.id).stock_qty === 94);

// ---- salesperson rules ----
const sArgs = (o) => Object.assign({ client_ref: "x" + Math.random(), lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }, o);
check("salesperson cannot sell as another", !call("completeSale", sArgs({ salesman_id: 3 }), S1).success);
check("salesperson discount cap", /Discount limit/.test(call("completeSale", sArgs({ bill_disc: 20, payments: [{ method: "cash", amount: 30 }] }), S1).message));
check("short payment rejected", /short/.test(call("completeSale", sArgs({ payments: [{ method: "cash", amount: 40 }] }), S1).message));
check("upi over bill rejected", !call("completeSale", sArgs({ payments: [{ method: "upi", amount: 60 }] }), S1).success);
check("out of stock rejected", /in stock/.test(call("completeSale", sArgs({ lines: [{ variant_id: vAsad.id, qty: 9 }], payments: [{ method: "cash", amount: 99999 }] }), S1).message));
const users = ok(call("listSellers", {}, M), "sellers");
const ayesha = users.find((u) => u.name === "Ayesha");
const mSale = ok(call("completeSale", sArgs({ salesman_id: ayesha.id }), M), "manager bills for Ayesha").sale;
check("manager sold-by other", mSale.salesman_name === "Ayesha" && mSale.created_by !== ayesha.id);

// ---- visibility ----
const s1List = ok(call("listSales", {}, S1), "salesperson list").sales;
check("salesperson sees only own", s1List.length === 1 && s1List[0].salesman_name === "Sameer", s1List);
check("salesperson cannot open other bill", !call("getSale", { id: mSale.id }, S1).success);
check("the owner sees all", ok(call("listSales", {}, T), "owner list").sales.length === 2);

// ---- returns + void ----
const vAsadItem = sale.items.find((i) => i.variant_id === vAsad.id);
check("a salesperson is refused above the refund cap", /Refund limit/.test(call("returnItems", { sale_id: s.id, items: [{ sale_item_id: vAsadItem.id, qty: 2 }], refund_method: "cash", reason: "Wrong size" }, S1).message));
const ret = ok(call("returnItems", { sale_id: s.id, items: [{ sale_item_id: vAsadItem.id, qty: 1, restock: true }], refund_method: "cash", reason: "Wrong size" }, M), "partial return");
check("credit note no", /^GF\/CN\/\d\d-\d\d\/0001$/.test(ret.returns[0].credit_note_no), ret.returns[0]);
check("status part_returned", ret.sale.status === "part_returned");
check("over-return rejected", !call("returnItems", { sale_id: s.id, items: [{ sale_item_id: vAsadItem.id, qty: 2 }], refund_method: "cash", reason: "x" }, M).success);
const voided = ok(call("voidSale", { id: mSale.id, reason: "Customer changed mind" }, M), "void");
check("voided", voided.sale.status === "voided");
check("void twice rejected", !call("voidSale", { id: mSale.id, reason: "x" }, M).success);
catg = ok(call("getCatalog", {}, T), "catalog after return/void");
check("asad restocked", catg.variants.find((v) => v.id === vAsad.id).stock_qty === 4);
check("bottle restored by void", catg.variants.find((v) => v.id === vBottle.id).stock_qty === 9);

// ---- reports ----
const dash = ok(call("dashboard", {}, T), "dashboard");
check("dash today net = 4000 - refund", Math.abs(dash.today.net - (4000 - ret.returns[0].total)) < 0.01, dash.today);
check("leaderboard has Sameer", dash.leaderboard.today.some((r) => r.name === "Sameer"));
// items sold + new customers per salesperson. Sameer's bill: Asad x2 (pcs) + 6ml loose (counts 1) + 1 bottle = 4.
// Rahul was a brand-new customer on it; Ayesha's walk-in bill was voided, so she is in nobody's figures.
const lbS = dash.leaderboard.today.find((r) => r.name === "Sameer");
check("leaderboard items as billed", lbS.items === 4, lbS);
check("new customer credited to the first bill's salesperson", lbS.new_customers === 1, lbS);
check("dashboard today items + new customers", dash.today.items === 4 && dash.today.new_customers === 1, dash.today);
check("voided bill is in nobody's figures", !dash.leaderboard.today.some((r) => r.name === "Ayesha"), dash.leaderboard.today);
const lsSum = ok(call("listSales", {}, T), "owner list summary").summary;
check("list summary counts the same, voided bill excluded", lsSum.items === 4 && lsSum.new_customers === 1, lsSum);
const dc = ok(call("report", { type: "day_close" }, T), "day close");
// items sold (for refilling): net of returns, voided bills excluded, current stock shown
const dcItem = (id) => dc.items.find((i) => i.variant_id === id);
check("day close lists Asad net of return", dcItem(vAsad.id) && dcItem(vAsad.id).qty === 1 && dcItem(vAsad.id).stock_left === 4, dcItem(vAsad.id));
check("day close lists loose ml", dcItem(vMusk.id) && dcItem(vMusk.id).qty === 6 && dcItem(vMusk.id).unit === "ml", dcItem(vMusk.id));
check("voided bill items excluded", dcItem(vBottle.id) && dcItem(vBottle.id).qty === 1, dcItem(vBottle.id));
check("salesperson day close items own only", call("report", { type: "day_close" }, S2).data.items.length === 0);
const payNet = Object.values(dc.methods).reduce((a, m) => a + m.net, 0);
check("day close payments = net", Math.abs(payNet - dc.net) < 0.01, dc);
check("salesperson day close own only", ok(call("report", { type: "day_close" }, S2), "salesman2 day close").bills === 0);
check("salesperson no gst report", call("report", { type: "gst_summary" }, S1).success === false);
const gst = ok(call("report", { type: "gst_summary" }, T), "gst");
check("gst totals", Math.abs(gst.totals.total - 4000) < 0.01, gst.totals);
const pr = ok(call("report", { type: "profit" }, T), "profit");
check("profit computed", pr.revenue_ex_gst > 0 && pr.cost_of_goods > 0, pr);
check("day close items is still the list of products sold", Array.isArray(dc.items) && dc.by_salesman[0].items === 4 && dc.by_salesman[0].new_customers === 1, dc.by_salesman);

// ---- new customers: repeats, walk-ins, hand-added, and a voided first bill ----
const perfRows = () => ok(call("report", { type: "salesman_performance", from: "2020-01-01" }, T), "salesperson perf").rows;
const perfFor = (name) => perfRows().find((r) => r.name === name) || { items: 0, new_customers: 0 };
check("salesman_performance carries both", perfFor("Sameer").items === 4 && perfFor("Sameer").new_customers === 1, perfFor("Sameer"));

// a second bill for the same phone: items add up, the customer is not new again
ok(call("completeSale", sArgs({ client_ref: "nc-repeat", customer: { phone: "9876543210" }, salesman_id: ayesha.id }), M), "second bill for Rahul");
check("a repeat customer is new only once", perfFor("Sameer").new_customers === 1 && perfFor("Ayesha").new_customers === 0, perfRows());
check("the repeat bill's item is counted", perfFor("Ayesha").items === 1, perfFor("Ayesha"));

// walk-in (no phone) and a customer added on the Customers page but never billed: neither is new
const ncBefore = ok(call("dashboard", {}, T), "dash before walk-in").today.new_customers;
ok(call("completeSale", sArgs({ client_ref: "nc-walkin", customer: { name: "No phone" } }), M), "walk-in bill");
ok(call("saveCustomer", { name: "Never Billed", phone: "9800000001" }, T), "customer added by hand");
check("walk-ins and unbilled customers are not new customers", ok(call("dashboard", {}, T), "dash after walk-in").today.new_customers === ncBefore);
// …until someone bills them, and then it is that salesperson's
ok(call("completeSale", sArgs({ client_ref: "nc-hand", customer: { phone: "9800000001" }, salesman_id: ayesha.id }), M), "Ayesha bills the hand-added customer");
check("a hand-added customer counts on their first bill", perfFor("Ayesha").new_customers === 1, perfFor("Ayesha"));

// a voided first bill credits nobody, and the customer's next bill counts instead
const nb1 = ok(call("completeSale", sArgs({ client_ref: "nc-void-1", customer: { phone: "9811111111", name: "Nisha" } }), S1), "Sameer bills a new customer").sale;
ok(call("voidSale", { id: nb1.id, reason: "Rang up by mistake" }, M), "void that first bill");
check("a voided first bill credits nobody", perfFor("Sameer").new_customers === 1, perfFor("Sameer"));
ok(call("completeSale", sArgs({ client_ref: "nc-void-2", customer: { phone: "9811111111" }, salesman_id: ayesha.id }), M), "Ayesha bills her next");
check("after a voided first bill the next one counts", perfFor("Ayesha").new_customers === 2, perfFor("Ayesha"));

// the three screens must agree: Home tiles = sum of the leaderboard = the Sales page summary
const dash2 = ok(call("dashboard", {}, T), "dashboard after the new bills");
const rows2 = perfRows();
const sumOf = (f) => rows2.reduce((a, r) => a + r[f], 0);
check("Home tiles = sum of the per-salesman rows", Math.abs(dash2.today.items - sumOf("items")) < 0.001 && dash2.today.new_customers === sumOf("new_customers"), [dash2.today, rows2]);
const sum2 = ok(call("listSales", {}, T), "list summary again").summary;
check("Sales page summary = Home tiles", sum2.items === dash2.today.items && sum2.new_customers === dash2.today.new_customers, [sum2, dash2.today]);
const sumA = ok(call("listSales", { salesman_id: ayesha.id }, T), "list filtered by salesperson").summary;
check("the summary follows the salesperson filter", sumA.items === perfFor("Ayesha").items && sumA.new_customers === perfFor("Ayesha").new_customers, [sumA, perfFor("Ayesha")]);
const s1Dash = ok(call("dashboard", {}, S1), "salesperson's own dashboard");
check("a salesperson sees only their own figures", s1Dash.today.items === perfFor("Sameer").items && s1Dash.today.new_customers === 1, s1Dash.today);
const dcA = ok(call("report", { type: "day_close" }, S2), "ayesha day close").by_salesman;
check("a salesperson's day close has only their own row", dcA.length === 1 && dcA[0].name === "Ayesha" && dcA[0].new_customers === perfFor("Ayesha").new_customers, dcA);
ok(call("report", { type: "salesman_performance", from: "2020-01-01" }, T), "salesperson perf");
ok(call("report", { type: "product_sales", group: "brand" }, T), "product sales");
ok(call("report", { type: "stock_valuation" }, T), "stock valuation");
ok(call("report", { type: "sales_register" }, T), "register");
ok(call("saveExpense", { title: "Tea", amount: 60, category: "Tea & Snacks", method: "cash" }, M), "expense");
check("day close expected cash", ok(call("report", { type: "day_close" }, T), "day close 2").cash_expenses === 60);

// ---- GST hidden on bill: same totals/tax, still in GST report ----
const gstBefore = ok(call("report", { type: "gst_summary" }, T), "gst before").totals;
const hid = ok(call("completeSale", sArgs({ gst_hidden: true, lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }), M), "sale with GST hidden").sale;
check("gst_hidden stored", hid.gst_hidden === 1, hid);
check("gst hidden: total unchanged", hid.grand_total === 50 && hid.taxable === 42.37 && Math.abs(hid.cgst + hid.sgst - 7.63) < 0.001, hid);
const gstAfter = ok(call("report", { type: "gst_summary" }, T), "gst after").totals;
check("gst hidden sale still in GST report", Math.abs(gstAfter.total - gstBefore.total - 50) < 0.01, { gstBefore, gstAfter });
check("default gst shown", mSale.gst_hidden === 0 && s.gst_hidden === 0);

// ---- A) day-close email from the app ----
env.mails.length = 0;
let em = call("emailDayClose", {}, S1);
check("salesperson can email day close", em.success, em);
let mail = env.mails.pop();
check("no list → goes to the owner", mail && mail.to === "owner@groovy.test", mail && mail.to);
check("salesperson mail is own figures", /\(Sameer\)/.test(mail.subject) && /Your sales/.test(mail.htmlBody) && !/Cash in drawer/.test(mail.htmlBody), mail.subject);
check("reply-to is the sender", mail.replyTo === "sameer@x.in");
ok(call("emailDayClose", { copy_me: true }, M), "manager emails whole shop with copy");
mail = env.mails.pop();
check("manager mail is whole shop", /Whole shop/.test(mail.htmlBody) && /Cash in drawer/.test(mail.htmlBody) && mail.cc === "imran@x.in", mail.cc);
check("mail lists items sold with stock left", /Items sold/.test(mail.htmlBody) && /Asad EDP/.test(mail.htmlBody) && /Stock left/.test(mail.htmlBody) && /Items sold:/.test(mail.body), mail.body);
// per salesperson: under the name, worded so it can't be mistaken for the per-product 'Items sold' table
check("mail shows items billed and new customers per salesperson", /items billed · \d+ new customer/.test(mail.htmlBody) && /bills, \d+ items, \d+ new customers?,/.test(mail.body), mail.htmlBody.slice(0, 200));
check("bad report email rejected", !call("saveSettings", { settings: { report_emails: "owner@x.in, not-an-email" } }, T).success);
check("salesperson cannot see report emails", call("getSettings", {}, S1).data.report_emails === undefined);
for (let i = 0; i < 4; i++) call("emailDayClose", {}, S1);
check("manual emails limited per day", /already sent 5/.test(call("emailDayClose", {}, S1).message));

// ---- B) nightly email on/off ----
ok(call("saveSettings", { settings: { report_emails: "Owner@X.in; accountant@x.in", nightly_report: "yes", nightly_report_hour: "22" } }, T), "turn nightly on");
const nightlyTriggers = () => env.triggers.filter((x) => x.fn === "sendNightlyReport");
check("one trigger at 22:00 IST", nightlyTriggers().length === 1 && nightlyTriggers()[0].hour === 22 && nightlyTriggers()[0].tz === "Asia/Kolkata", nightlyTriggers());
check("emails normalised", call("getSettings", {}, T).data.report_emails === "owner@x.in, accountant@x.in");
ok(call("saveSettings", { settings: { nightly_report_hour: "21" } }, T), "change hour");
check("still one trigger, new hour", nightlyTriggers().length === 1 && nightlyTriggers()[0].hour === 21);
// Setup recreates it too — made from the sheet menu, the timer runs the latest code, not the app's version
const otherTimers = () => JSON.stringify(env.triggers.filter((x) => x.fn !== "sendNightlyReport").map((x) => [x.fn, x.days, x.hour, x.minutes, x.monthDay]).sort());
const timersBefore = otherTimers();
env.alerts.length = 0;
ctx.setupSheets();
check("Setup re-makes the nightly email timer: one, same hour, IST", nightlyTriggers().length === 1 && nightlyTriggers()[0].hour === 21 && nightlyTriggers()[0].tz === "Asia/Kolkata", nightlyTriggers());
check("Setup says when the nightly email goes out", env.alerts.some((a) => /Nightly email: scheduled for 9 PM – 10 PM/.test(a)), env.alerts);
check("Setup leaves the other timers as they were", otherTimers() === timersBefore, { before: timersBefore, after: otherTimers() });
env.mails.length = 0;
check("nightly sends when on", /: sent$/.test(ctx.sendNightlyReport()) && env.mails.length === 1 && env.mails[0].to === "owner@x.in,accountant@x.in");
const offRes = call("saveSettings", { settings: { nightly_report: "no" } }, T);
check("turn nightly off", offRes.success && /OFF/.test(offRes.message), offRes.message);
check("trigger removed when off", nightlyTriggers().length === 0);
check("nightly does nothing when off", ctx.sendNightlyReport() === "disabled" && env.mails.length === 1);
check("unrelated save keeps trigger state", ok(call("saveSettings", { settings: { tagline: "Smell Of Perfection" } }, T), "unrelated save") !== undefined && nightlyTriggers().length === 0);
env.alerts.length = 0;
ctx.setupSheets();
check("Setup with nightly email off: no timer, no message", nightlyTriggers().length === 0 && !env.alerts.some((a) => /Nightly email/.test(a)));

// ---- held bills, customers, logs ----
const held = ok(call("holdBill", { label: "Rahul", cart: { lines: [{ variant_id: vAsad.id, qty: 1 }] } }, S1), "hold");
check("held listed", ok(call("listHeld", {}, S1), "list held").length === 1);
ok(call("deleteHeld", { id: held.id }, S1), "delete held");
check("customer created", ok(call("findCustomer", { phone: "9876543210" }, S2), "find cust").name === "Rahul");
check("logs owner only", call("listLogs", {}, M).code === "FORBIDDEN" && ok(call("listLogs", {}, T), "logs").length > 5);

// ---- deactivate kills session ----
ok(call("toggleUser", { id: ayesha.id }, T), "deactivate ayesha");
check("deactivated session rejected", call("getCatalog", {}, S2).code === "AUTH_EXPIRED");
check("cannot delete user with sales", !call("deleteUser", { id: 2 }, T).success);

// ---- password reset via OTP ----
// "Forgot password?" starts switched off: nothing is sent, and no code can be used
const fpMails = env.mails.length;
const fpOff = call("forgotPassword", { email: "sameer@x.in" });
check("forgot password is off until the owner switches it on", !fpOff.success && /switched off/.test(fpOff.message) && env.mails.length === fpMails, fpOff);
check("...and so is resetting with a code", /switched off/.test(call("resetPassword", { email: "sameer@x.in", otp: "00000000", password: "newpass1" }).message));
check("the login screen is told it is off", call("loginOptions", {}).data.forgot_password === false);
check("only the owner can switch it", call("saveSettings", { settings: { forgot_password: "yes" } }, M).code === "FORBIDDEN" && !call("saveSettings", { settings: { forgot_password: "maybe" } }, T).success);
ok(call("saveSettings", { settings: { forgot_password: "yes" } }, T), "forgot password switched on");
check("the login screen is told it is on, without a login", call("loginOptions", {}).data.forgot_password === true);
ok(call("forgotPassword", { email: "sameer@x.in" }), "forgot");
const otp = /code is: (\d{8})\n/.exec(env.mails[env.mails.length - 1].body)[1];
check("wrong otp", !call("resetPassword", { email: "sameer@x.in", otp: "00000000", password: "newpass1" }).success);
ok(call("resetPassword", { email: "sameer@x.in", otp, password: "newpass1" }), "reset");
check("old session ended", call("getCatalog", {}, S1).code === "AUTH_EXPIRED");
ok(call("login", { email: "sameer@x.in", password: "newpass1" }), "login new pwd");

// The reply must never reveal whether an address is a real account, and neither must the limits:
// if they only fired for real accounts, the error itself would be the giveaway.
const cacheClear = () => require("vm").runInContext("CacheService.getScriptCache().removeAll(['otp_sent_nobody@x.in','otp_day_nobody@x.in','otp_sent_sameer@x.in','otp_day_sameer@x.in'])", ctx);
cacheClear();
const mailsBefore = env.mails.length;
const unknown1 = call("forgotPassword", { email: "nobody@x.in" });
const known1 = call("forgotPassword", { email: "sameer@x.in" });
check("unknown address gets the same answer as a real one", unknown1.success && unknown1.message === known1.message, { unknown: unknown1.message, known: known1.message });
check("no email is sent for an unknown address", env.mails.length === mailsBefore + 1, env.mails.length - mailsBefore);
const unknown2 = call("forgotPassword", { email: "nobody@x.in" });
const known2 = call("forgotPassword", { email: "sameer@x.in" });
check("the wait message is identical for both, so it gives nothing away",
    !unknown2.success && !known2.success && unknown2.message === known2.message, { unknown: unknown2.message, known: known2.message });
// the burst cap stops the send quota being drained — and it applies to unknown addresses too,
// so it cannot be used to tell a real account from a made-up one
cacheClear();
let capped = null;
for (let i = 0; i < 12 && !capped; i++) {
    require("vm").runInContext("CacheService.getScriptCache().remove('otp_sent_nobody@x.in')", ctx); // skip the 60s spacing
    const r = call("forgotPassword", { email: "nobody@x.in" });
    if (!r.success) capped = { at: i + 1, message: r.message };
}
check("a burst of requests is capped at 10, even for an unknown address", capped && capped.at === 11, capped);
require("vm").runInContext("CacheService.getScriptCache().removeAll(['otp_sent_sameer@x.in','otp_day_sameer@x.in'])", ctx);
check("the cap is per address — someone else is unaffected", call("forgotPassword", { email: "sameer@x.in" }).success);

// ---- the Sheet's own password reset: the way back in when email is no help ----
// its own account, so resetting it cannot disturb the tokens the rest of the suite is using
ok(call("saveUser", { name: "Reset Me", email: "resetme@x.in", role: "salesperson", password: "shop-pass-7" }, T), "add the account to reset");
const S3 = ok(call("login", { email: "resetme@x.in", password: "shop-pass-7" }), "that account logs in").token;
const otherStillValid = ok(call("getCatalog", {}, M), "manager token before the reset");
const rsp = ctx.resetStaffPassword_("RESETME@x.in"); // matched whatever the case
check("it returns a password and who it belongs to", /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/.test(rsp.password) && rsp.name === "Reset Me", rsp);
check("the old password no longer works", !call("login", { email: "resetme@x.in", password: "shop-pass-7" }).success);
ok(call("login", { email: "resetme@x.in", password: rsp.password }), "login with the new password");
check("that person is signed out everywhere", call("getCatalog", {}, S3).code === "AUTH_EXPIRED");
check("nobody else is signed out", !!otherStillValid && call("getCatalog", {}, M).success);
check("a pending reset code is cleared", require("vm").runInContext('resetReqCache_(); (findBy_("Users","email","resetme@x.in").otp || "") === ""', ctx));
check("an unknown address is refused", (() => { try { ctx.resetStaffPassword_("ghost@x.in"); return false; } catch (e) { return /No staff member/.test(e.message); } })());
check("the new password is never written to the log",
    require("vm").runInContext('resetReqCache_(); rows_("Activity_Logs").every((l) => String(l.details).indexOf(' + JSON.stringify(rsp.password) + ") < 0)", ctx));

// ---- lost replies: retries with the same req_id never save twice ----
const rqStock = () => call("getCatalog", {}, T, 1).data.variants.find((v) => v.id === vBottle.id).stock_qty;
const rq0 = rqStock();
// a saved reply is filed under the request id and the session that made it
const rqKey = (id) => "rq_" + id + "_" + T.slice(0, 24);
const rqA = call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 2, unit_cost: 40 }] }, T, 1, "req-test-0001");
const rqA2 = call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 2, unit_cost: 40 }] }, T, 1, "req-test-0001");
check("retry with same req_id: saved once", rqA.success && rqStock() === rq0 + 2, { rq0, now: rqStock() });
check("retry with same req_id: same reply", JSON.stringify(rqA2) === JSON.stringify(rqA));
call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 2, unit_cost: 40 }] }, T, 1, "req-test-0002");
check("new req_id: saved again", rqStock() === rq0 + 4);
env.cache.set(rqKey("req-test-0003"), "PENDING");
check("still running → IN_PROGRESS", call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 1 }] }, T, 1, "req-test-0003").code === "IN_PROGRESS" && rqStock() === rq0 + 4);
const rqBad = call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 0 }] }, T, 1, "req-test-0004");
const rqBad2 = call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 3 }] }, T, 1, "req-test-0004");
check("failed try is not remembered", !rqBad.success && rqBad2.success && rqStock() === rq0 + 7, { rqBad, rqBad2 });
// a retried read (same req_id, because Google lost the first reply) is answered from the saved
// reply instead of running the whole query again — that retry used to cost another full read
const rqR1 = call("getCatalog", {}, T, 1, "req-test-0005");
call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 1 }] }, T, 1, "req-test-0006");
const rqStockNow = () => rqStock();
const rqR2 = call("getCatalog", {}, T, 1, "req-test-0005");
const qty = (r) => r.data.variants.find((v) => v.id === vBottle.id).stock_qty;
check("a retried read replays its saved reply", qty(rqR2) === qty(rqR1), { first: qty(rqR1), retry: qty(rqR2), now: rqStockNow() });
// a fresh request (its own req_id) always sees the new figures
const rqR3 = call("getCatalog", {}, T, 1, "req-test-0007");
check("a new read sees the change", qty(rqR3) === qty(rqR1) + 1, { first: qty(rqR1), fresh: qty(rqR3) });
check("no req_id works as before", call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 1 }] }, T, 1).success && rqStock() === rq0 + 9);
check("bad req_id ignored", call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 1 }] }, T, 1, "x").success && rqStock() === rq0 + 10);
// a phone locked mid-save retries when it wakes, maybe much later: seen live-like in the stress test,
// a transfer retried 3 hours on was saved twice because its reply was kept for only 10 minutes
check("a save's reply is kept 6 hours, a read's 2 minutes", env.cacheTtl.get(rqKey("req-test-0001")) === 21600 && env.cacheTtl.get(rqKey("req-test-0005")) === 120,
    { save: env.cacheTtl.get(rqKey("req-test-0001")), read: env.cacheTtl.get(rqKey("req-test-0005")) });
env.expireCache(11 * 60);
const rqLate = call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 2, unit_cost: 40 }] }, T, 1, "req-test-0001");
check("a retry 11 minutes later is not saved again", JSON.stringify(rqLate) === JSON.stringify(rqA) && rqStock() === rq0 + 10, { now: rqStock(), expected: rq0 + 10 });
const rqRLate = call("getCatalog", {}, T, 1, "req-test-0005");
check("a read retried 11 minutes later is answered fresh", qty(rqRLate) === rqStock(), { replayed: qty(rqRLate), now: rqStock() });

// ---- CSV import ----
const imp = ok(call("importCatalog", { rows: [
    { brand: "Armaf", product: "Club De Nuit", category: "Eau De Parfum", size_label: "105ml", mrp: 3300, sell_price: 2499, cost: 1800, opening_stock: 3, barcode: "6294015152225" },
    { brand: "Armaf", product: "Club De Nuit", category: "Eau De Parfum", size_label: "30ml", mrp: 1200, sell_price: 899, opening_stock: 2 },
    { brand: "X", product: "", category: "EDP", size_label: "1", sell_price: 1 },
    { brand: "Y", product: "Dup", category: "Eau De Parfum", size_label: "5ml", sell_price: 5, barcode: "6294015152225" },
] }, T), "import");
check("import grouped sizes", imp.products === 1 && imp.variants === 2, imp);
check("import errors reported", imp.errors.length === 2, imp.errors);
// re-upload = update, never duplicate
const cdnRows = () => [
    { brand: "Armaf", product: "Club De Nuit", category: "Eau De Parfum", size_label: "105ml", mrp: 3300, sell_price: 2499, cost: 1800, opening_stock: 3, barcode: "6294015152225" },
    { brand: "Armaf", product: "Club De Nuit", category: "Eau De Parfum", size_label: "30ml", mrp: 1200, sell_price: 899, opening_stock: 2 },
];
const cdnSizes = () => call("getCatalog", {}, T).data.variants.filter((v) => /^(105ml|30ml)$/.test(v.size_label) && call("getCatalog", {}, T).data.products.find((x) => x.id === v.product_id).name === "Club De Nuit");
const cdn105 = () => cdnSizes().find((v) => v.size_label === "105ml");
const cdn30 = () => cdnSizes().find((v) => v.size_label === "30ml");
const stock105 = cdn105().stock_qty;
const reImp = ok(call("importCatalog", { rows: cdnRows() }, T), "re-import same file");
check("re-import: nothing added or updated", reImp.variants === 0 && reImp.products === 0 && reImp.updated === 0 && reImp.unchanged === 2, reImp);
check("re-import: no duplicate sizes", cdnSizes().length === 2, cdnSizes().map((v) => v.size_label));
check("re-import: opening stock ignored + reported", cdn105().stock_qty === stock105 && reImp.stock_ignored === 2, reImp);
const impUpd = ok(call("importCatalog", { rows: [{ brand: "armaf", product: "club de nuit", size_label: "105 ML", sell_price: 2399, opening_stock: 9 }] }, T), "import price change");
check("import update: price saved", impUpd.updated === 1 && cdn105().sell_price === 2399, impUpd);
check("import update: blank cells kept", cdn105().mrp === 3300 && cdn105().stock_qty === stock105);
ok(call("importCatalog", { rows: [{ brand: "Armaf", product: "Club De Nuit", size_label: "30ml", barcode: "6294015100001" }] }, T), "import adds barcode");
check("import update: barcode set on existing size", cdn30().barcode === "6294015100001" && cdnSizes().length === 2);
const clash2 = ok(call("importCatalog", { rows: [
    { brand: "Armaf", product: "Club De Nuit", size_label: "30ml", barcode: "6294015199999" },
    { brand: "Someone", product: "Else", category: "Eau De Parfum", size_label: "10ml", sell_price: 100, barcode: "6294015152225" },
    { brand: "Armaf", product: "Club De Nuit", size_label: "30ml", sale_type: "loose" },
    { brand: "Armaf", product: "Club De Nuit", category: "Eau De Parfum", size_label: "200ml", sell_price: 3999 },
    { brand: "Armaf", product: "Club De Nuit", category: "Eau De Parfum", size_label: "200ml", sell_price: 3999 },
] }, T), "import conflicts");
const impMsgs = clash2.errors.map((e) => e.row + ":" + e.message).join(" | ");
check("import: size already has other barcode", /2:Size 30ml already has barcode/.test(impMsgs), impMsgs);
check("import: barcode of another product", /3:Barcode 6294015152225 belongs to Armaf Club De Nuit/.test(impMsgs), impMsgs);
check("import: packed/loose change refused", /4:Can't change packed\/loose/.test(impMsgs), impMsgs);
check("import: new size added once, repeat refused", clash2.variants === 1 && /6:Repeats an earlier row/.test(impMsgs), clash2);

// SKU works as a key like the barcode (website exports carry SKU-0001 …)
const skuVar = (sku) => call("getCatalog", {}, T).data.variants.find((v) => String(v.sku).toUpperCase() === sku.toUpperCase());
const prodNameOf = (v) => call("getCatalog", {}, T).data.products.find((x) => x.id === v.product_id).name;
const skuNew = ok(call("importCatalog", { rows: [
    { brand: "Groovy Fragrances", product: "Flora Inspired Perfume | Unisex", new_category: "Eau De Parfum", size_label: "30ml", size_ml: 30, sell_price: 350, mrp: 350, sku: "SKU-0001", barcode: "2220631", opening_stock: 47, gst_rate: 18 },
    { brand: "Groovy Fragrances", product: "Chocolate Musk Roll-On Attar", new_category: "Packed Attar", size_label: "12ml", sell_price: 400, sku: "SKU-0020", barcode: "800006" },
] }, T, 1), "import with SKUs and new_category");
check("new products use new_category", skuNew.products === 2 && call("getCatalog", {}, T).data.categories.find((c) => c.id === call("getCatalog", {}, T).data.products.find((x) => x.name === "Chocolate Musk Roll-On Attar").category_id).name === "Packed Attar");
check("SKU stored, opening stock for the new size", skuVar("SKU-0001") && skuVar("SKU-0001").stock_qty === 47);
// rename in the app, then re-import by SKU with the website name and a new price
const floraVar = skuVar("SKU-0001");
const floraProd = call("getCatalog", {}, T).data.products.find((x) => x.id === floraVar.product_id);
ok(call("saveProduct", Object.assign({}, floraProd, { name: "Flora 30", brand_name: "Groovy Fragrances", variants: [{ id: floraVar.id, size_label: "30ml", barcode: floraVar.barcode, sell_price: 350, mrp: 350 }] }), T, 1), "rename product in app (old app: no sku sent)");
check("saving without sku keeps the SKU", skuVar("SKU-0001") && skuVar("SKU-0001").id === floraVar.id);
const bySkuUpd = ok(call("importCatalog", { rows: [
    { brand: "Groovy Fragrances", product: "Flora Inspired Perfume | Unisex", size_label: "30ML", sell_price: 375, mrp: 400, sku: "sku-0001", opening_stock: 999, new_category: "Packed Attar" },
] }, T, 1), "re-import by SKU, other name");
check("SKU match updates price, keeps app name, ignores stock", bySkuUpd.updated === 1 && skuVar("SKU-0001").sell_price === 375 && prodNameOf(skuVar("SKU-0001")) === "Flora 30" && skuVar("SKU-0001").stock_qty === 47, bySkuUpd);
check("new_category never changes an existing product", call("getCatalog", {}, T).data.products.find((x) => x.id === floraVar.product_id).category_id === floraProd.category_id);
// SKU filled in on a size found by brand + product + size
ok(call("importCatalog", { rows: [{ brand: "Armaf", product: "Club De Nuit", size_label: "105ml", sku: "SKU-CDN-105" }] }, T), "fill SKU by name+size");
check("SKU filled on matched size", skuVar("SKU-CDN-105") && prodNameOf(skuVar("SKU-CDN-105")) === "Club De Nuit");
const skuConf = ok(call("importCatalog", { rows: [
    { brand: "Armaf", product: "Club De Nuit", size_label: "105ml", sku: "SKU-OTHER" },
    { brand: "X", product: "Y", size_label: "30ml", sell_price: 5, barcode: "2220631", sku: "SKU-0020" },
    { brand: "Nope", product: "Wrong Name", size_label: "30ml", sell_price: 5, barcode: "6294015152225" },
    { brand: "Nope", product: "Wrong Name", size_label: "12ml", sell_price: 410, mrp: 450, barcode: "800006", sku: "SKU-0020" },
] }, T, 1), "SKU conflicts");
const skuMsgs = skuConf.errors.map((e) => e.row + ":" + e.message).join(" | ");
check("size already has another SKU", /2:Size 105ml already has SKU SKU-CDN-105/.test(skuMsgs), skuMsgs);
check("barcode and SKU of different items", /3:Barcode 2220631 and SKU SKU-0020 belong to different items/.test(skuMsgs), skuMsgs);
check("barcode + other name without SKU still refused", /4:Barcode 6294015152225 belongs to/.test(skuMsgs), skuMsgs);
check("barcode + other name allowed when SKU agrees", skuConf.updated === 1 && skuVar("SKU-0020").sell_price === 410 && prodNameOf(skuVar("SKU-0020")) === "Chocolate Musk Roll-On Attar", skuConf);
const skuAgain = ok(call("importCatalog", { rows: [{ brand: "Groovy Fragrances", product: "Flora Inspired Perfume | Unisex", size_label: "30ML", sell_price: 375, mrp: 400, sku: "SKU-0001" }] }, T, 1), "same SKU row again");
check("same SKU file again: unchanged, no duplicate", skuAgain.unchanged === 1 && skuAgain.variants === 0 && call("getCatalog", {}, T).data.variants.filter((v) => String(v.sku).toUpperCase() === "SKU-0001").length === 1);
// saveProduct: duplicate SKU refused, explicit SKU edit saved
const dupSku = call("saveProduct", { name: "Dup Sku", brand_name: "X", category_id: cat("Eau De Parfum"), gst_rate: 18, variants: [{ size_label: "10ml", sell_price: 100, sku: "sku-0001" }] }, T, 1);
check("saveProduct refuses a duplicate SKU", !dupSku.success && /SKU sku-0001 already belongs to/.test(dupSku.message), dupSku);
ok(call("saveProduct", Object.assign({}, floraProd, { name: "Flora 30", brand_name: "Groovy Fragrances", variants: [{ id: floraVar.id, size_label: "30ml", barcode: floraVar.barcode, sell_price: 375, mrp: 400, sku: "SKU-0001-B" }] }), T, 1), "edit SKU in app");
check("SKU edited in app", skuVar("SKU-0001-B") && skuVar("SKU-0001-B").id === floraVar.id);

// website export: a row with no barcode gets its Product Id, so the size can still be scanned
const varById = (id) => call("getCatalog", {}, T).data.variants.find((v) => v.id === id);
const fbNew = ok(call("importCatalog", { rows: [
    { brand: "Groovy Fragrances", product: "Real Rose Perfume", new_category: "Eau De Parfum", size_label: "30ml", size_ml: 30, sell_price: 200, mrp: 400, sku: "SKU-RR-30", barcode: "", barcode_fallback: "900101" },
    { brand: "Groovy Fragrances", product: "Real Rose Perfume", size_label: "60ml", size_ml: 60, sell_price: 300, mrp: 600, sku: "SKU-RR-60", barcode: "", barcode_fallback: "900102" },
] }, T, 1), "website rows without a barcode");
check("blank barcode filled from Product Id", skuVar("SKU-RR-30") && skuVar("SKU-RR-30").barcode === "900101" && skuVar("SKU-RR-60").barcode === "900102", fbNew);
check("fills are counted for the import summary", fbNew.barcodes_filled === 2, fbNew);
const rr30 = skuVar("SKU-RR-30");
// the same file again: found by SKU, nothing duplicated, no second fill counted
const fbAgain = ok(call("importCatalog", { rows: [
    { brand: "Groovy Fragrances", product: "Real Rose Perfume", size_label: "30ml", sell_price: 200, mrp: 400, sku: "SKU-RR-30", barcode: "", barcode_fallback: "900101" },
] }, T, 1), "same website file again");
check("re-upload: no duplicate, no error, nothing refilled", fbAgain.variants === 0 && fbAgain.unchanged === 1 && !fbAgain.errors.length && fbAgain.barcodes_filled === 0 && skuVar("SKU-RR-30").id === rr30.id, fbAgain);
// found by the filled barcode alone, even when the row carries no SKU
const fbByCode = ok(call("importCatalog", { rows: [
    { brand: "Groovy Fragrances", product: "Real Rose Perfume", size_label: "30ml", sell_price: 210, barcode: "", barcode_fallback: "900101" },
] }, T, 1), "row matched by the filled Product Id");
check("filled Product Id identifies the size later", fbByCode.updated === 1 && varById(rr30.id).sell_price === 210 && call("getCatalog", {}, T).data.variants.filter((v) => v.barcode === "900101").length === 1, fbByCode);
// a real barcode saved in the app is never replaced, and the row still updates
ok(call("saveProduct", Object.assign({}, call("getCatalog", {}, T).data.products.find((x) => x.id === rr30.product_id), {
    brand_name: "Groovy Fragrances",
    variants: [{ id: rr30.id, size_label: "30ml", barcode: "8901234567890", sku: "SKU-RR-30", sell_price: 210, mrp: 400 }],
}), T, 1), "shop scans a real barcode onto the size");
const fbKeep = ok(call("importCatalog", { rows: [
    { brand: "Groovy Fragrances", product: "Real Rose Perfume", size_label: "30ml", sell_price: 225, sku: "SKU-RR-30", barcode: "", barcode_fallback: "900101" },
] }, T, 1), "website row over a real barcode");
check("real barcode kept, row still updates, no error", !fbKeep.errors.length && varById(rr30.id).barcode === "8901234567890" && varById(rr30.id).sell_price === 225, fbKeep);
// a Product Id that is already someone else's barcode is ignored rather than failing
const fbTaken = ok(call("importCatalog", { rows: [
    { brand: "Groovy Fragrances", product: "Rose Attar Mini", new_category: "Packed Attar", size_label: "3ml", sell_price: 50, sku: "SKU-RR-3", barcode: "", barcode_fallback: "8901234567890" },
] }, T, 1), "Product Id already used as a barcode");
check("taken Product Id ignored, size still created", !fbTaken.errors.length && fbTaken.variants === 1 && skuVar("SKU-RR-3").barcode === "" && fbTaken.barcodes_filled === 0, fbTaken);
// two rows in one file carrying the same Product Id: the first fills, the second is left blank
const fbDup = ok(call("importCatalog", { rows: [
    { brand: "Groovy Fragrances", product: "Twin A", new_category: "Eau De Parfum", size_label: "10ml", sell_price: 90, sku: "SKU-TW-A", barcode: "", barcode_fallback: "900777" },
    { brand: "Groovy Fragrances", product: "Twin B", new_category: "Eau De Parfum", size_label: "10ml", sell_price: 90, sku: "SKU-TW-B", barcode: "", barcode_fallback: "900777" },
] }, T, 1), "repeated Product Id in one file");
check("repeated Product Id: first fills, second blank, no error", !fbDup.errors.length && fbDup.variants === 2 && skuVar("SKU-TW-A").barcode === "900777" && skuVar("SKU-TW-B").barcode === "" && fbDup.barcodes_filled === 1, fbDup);
// a hand-made CSV (no fallback field) behaves exactly as before
const noFb = ok(call("importCatalog", { rows: [{ brand: "Groovy Fragrances", product: "Plain Row", new_category: "Eau De Parfum", size_label: "5ml", sell_price: 20 }] }, T, 1), "template CSV row");
check("template CSV unaffected: size created without a barcode", noFb.variants === 1 && noFb.barcodes_filled === 0 && call("getCatalog", {}, T).data.products.some((x) => x.name === "Plain Row"), noFb);
check("template CSV unaffected: reorder level left at 0", skuVar("SKU-RR-3") && varById(skuVar("SKU-RR-3").id).reorder_level === 0);

// the website exports Min Quantity as 0 on every row, so a size would never warn when it runs low:
// a reorder level of 2 is filled in — but only where none is set
const webRow = (o) => Object.assign({ brand: "Groovy Fragrances", new_category: "Eau De Parfum", barcode: "", reorder_fallback: 2 }, o);
const rlNew = ok(call("importCatalog", { rows: [
    webRow({ product: "Reorder One", size_label: "30ml", sell_price: 200, sku: "SKU-RL-1", reorder_level: "" }),
    webRow({ product: "Reorder Two", size_label: "30ml", sell_price: 200, sku: "SKU-RL-2", reorder_level: 5 }),
] }, T, 1), "website rows with and without a minimum");
check("blank minimum becomes a reorder level of 2", skuVar("SKU-RL-1").reorder_level === 2, rlNew);
check("a minimum in the file wins over the fallback", skuVar("SKU-RL-2").reorder_level === 5);
// re-uploading the same file changes nothing
const rlAgain = ok(call("importCatalog", { rows: [webRow({ product: "Reorder One", size_label: "30ml", sell_price: 200, sku: "SKU-RL-1", reorder_level: "" })] }, T, 1), "same website file again");
check("re-upload: reorder level unchanged, nothing to update", rlAgain.unchanged === 1 && skuVar("SKU-RL-1").reorder_level === 2, rlAgain);
// a level set in the app survives the next upload — the regression this fallback design exists to prevent
const rl1 = skuVar("SKU-RL-1");
ok(call("saveProduct", Object.assign({}, call("getCatalog", {}, T).data.products.find((x) => x.id === rl1.product_id), {
    brand_name: "Groovy Fragrances",
    variants: [{ id: rl1.id, size_label: "30ml", sell_price: 200, sku: "SKU-RL-1", reorder_level: 6 }],
}), T, 1), "shop sets its own reorder level");
const rlKeep = ok(call("importCatalog", { rows: [webRow({ product: "Reorder One", size_label: "30ml", sell_price: 190, sku: "SKU-RL-1", reorder_level: "" })] }, T, 1), "website row over a level set here");
check("a reorder level set in the app is never replaced", !rlKeep.errors.length && skuVar("SKU-RL-1").reorder_level === 6 && skuVar("SKU-RL-1").sell_price === 190, rlKeep);
// a size still sitting at 0 (imported before this) is backfilled by the next upload
const rlOld = ok(call("importCatalog", { rows: [{ brand: "Groovy Fragrances", product: "Reorder Old", new_category: "Eau De Parfum", size_label: "30ml", sell_price: 200, sku: "SKU-RL-3" }] }, T, 1), "size created with no reorder level");
check("older size starts at 0", rlOld.variants === 1 && skuVar("SKU-RL-3").reorder_level === 0);
ok(call("importCatalog", { rows: [webRow({ product: "Reorder Old", size_label: "30ml", sell_price: 200, sku: "SKU-RL-3", reorder_level: "" })] }, T, 1), "website re-upload backfills it");
check("a level still at 0 is backfilled to 2", skuVar("SKU-RL-3").reorder_level === 2);

// ---- setup upgrades an older sheet that lacks a newly added trailing column ----
const salesSh = env.ss.getSheetByName("Sales");
const lastCol = require("vm").runInContext("Object.keys(SCHEMA.Sales).length", ctx);
salesSh.getRange(1, lastCol).setValue(""); // simulate sheet created before gst_hidden existed
salesSh.deleteColumns(lastCol, 1);
ctx.setupSheets();
const upMsg = env.alerts.pop();
const lastKey = require("vm").runInContext("Object.keys(SCHEMA.Sales).pop()", ctx);
check("setup migration adds column", salesSh.getRange(1, lastCol).getValues()[0][0] === lastKey && upMsg.indexOf(lastKey) >= 0, upMsg);
check("sales readable after migration", ok(call("listSales", {}, T), "list after migration").sales.length > 0);

// ================= multiple branches =================
const branchesErr = (r) => r.code === "BRANCH";
check("prefix+code over 4 chars rejected", !call("saveBranch", { name: "X", code: "KNX" }, T).success);
check("second blank code rejected", !call("saveBranch", { name: "Blank" }, T).success);
const KN = ok(call("saveBranch", { name: "Kalyani Nagar", code: "kn", report_emails: "kn@x.in" }, T), "add branch KN").id;
ok(call("saveBranch", { id: 1, name: "Kondhwa", code: "" }, T), "rename branch 1");
check("code with bills can't change", !call("saveBranch", { id: 1, name: "Kondhwa", code: "KD" }, T).success);

// staff: Ravi works anywhere (home Kondhwa), Kiran only at KN, Meena manages KN only
ok(call("saveUser", { name: "Ravi", email: "ravi@x.in", role: "salesperson", password: "shop-pass-4", branch_id: 1 }, T), "add Ravi");
ok(call("saveUser", { name: "Kiran", email: "kiran@x.in", role: "salesperson", password: "shop-pass-5", branch_id: KN, branch_ids: [KN] }, T), "add Kiran");
ok(call("saveUser", { name: "Meena", email: "meena@x.in", role: "manager", password: "shop-pass-6", branch_id: KN, branch_ids: [KN] }, T), "add Meena");
const RAVI = ok(call("login", { email: "ravi@x.in", password: "shop-pass-4" }), "Ravi login");
const KIRAN = ok(call("login", { email: "kiran@x.in", password: "shop-pass-5" }), "Kiran login");
const MEENA = ok(call("login", { email: "meena@x.in", password: "shop-pass-6" }), "Meena login").token;
check("Ravi may use both branches", RAVI.user.branch_ids.length === 2 && RAVI.user.home_branch_id === 1, RAVI.user);
check("Kiran limited to KN", KIRAN.user.branch_ids.join() === String(KN) && KIRAN.user.home_branch_id === KN, KIRAN.user);

// transfer Kondhwa → KN
const stockAt = (b, vid) => call("getCatalog", {}, T, b).data.variants.find((v) => v.id === vid).stock_qty;
const kdBottleBefore = stockAt(1, vBottle.id);
const tr = ok(call("transferStock", { to_branch_id: KN, lines: [{ variant_id: vBottle.id, qty: 2 }, { variant_id: vBottle.id, qty: 1 }] }, T, 1), "transfer 3 to KN");
check("transfer no", /^TR\d{5}$/.test(tr.transfer_no), tr);
check("stock moved out of Kondhwa", stockAt(1, vBottle.id) === kdBottleBefore - 3);
check("stock moved into KN", stockAt(KN, vBottle.id) === 3);
check("all-branches total", stockAt(0, vBottle.id) === kdBottleBefore);
check("stock_by_branch in catalog", call("getCatalog", {}, T, KN).data.variants.find((v) => v.id === vBottle.id).stock_by_branch[KN] === 3);
check("over-transfer rejected", /Only/.test(call("transferStock", { to_branch_id: KN, lines: [{ variant_id: vBottle.id, qty: 999 }] }, T, 1).message));
check("salesperson cannot transfer", call("transferStock", { to_branch_id: 1, lines: [{ variant_id: vBottle.id, qty: 1 }] }, KIRAN.token).code === "FORBIDDEN");
check("KN manager cannot transfer out of Kondhwa", branchesErr(call("transferStock", { to_branch_id: KN, lines: [{ variant_id: vBottle.id, qty: 1 }] }, MEENA, 1)));
check("transfer listed", ok(call("listTransfers", {}, MEENA), "transfers at KN").some((t) => t.id === tr.id && t.items.length === 1 && t.items[0].qty === 3));

// sales per branch
const sellArgs = (o) => Object.assign({ client_ref: "br" + Math.random(), lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }, o);
const kSale = ok(call("completeSale", sellArgs({}), KIRAN.token), "Kiran sells at KN (home)").sale;
check("KN bill series", /^GFKN\/\d\d-\d\d\/00001$/.test(kSale.invoice_no) && kSale.branch_id === KN, kSale.invoice_no);
check("sale took KN stock only", stockAt(KN, vBottle.id) === 2 && stockAt(1, vBottle.id) === kdBottleBefore - 3);
check("Kiran can't sell at Kondhwa", branchesErr(call("completeSale", sellArgs({}), KIRAN.token, 1)));
const rKN = ok(call("completeSale", sellArgs({}), RAVI.token, KN), "Ravi sells at KN").sale;
const rKD = ok(call("completeSale", sellArgs({}), RAVI.token, 1), "Ravi switches to Kondhwa and sells").sale;
check("Ravi KN bill in KN series", /^GFKN\/\d\d-\d\d\/00002$/.test(rKN.invoice_no), rKN.invoice_no);
check("Ravi Kondhwa bill in main series", /^GF\/\d\d-\d\d\/\d{5}$/.test(rKD.invoice_no) && rKD.branch_id === 1, rKD.invoice_no);
const raviList = ok(call("listSales", {}, RAVI.token, 1), "Ravi's sales").sales;
check("salesperson sees own bills from both branches", raviList.length === 2 && raviList.some((x) => x.branch_name === "Kalyani Nagar") && raviList.some((x) => x.branch_name === "Kondhwa"), raviList);
const sellersKN = ok(call("listSellers", {}, T, KN), "sellers at KN");
const sellersKD = ok(call("listSellers", {}, T, 1), "sellers at KD");
check("sold-by list is per branch", sellersKN.some((u) => u.name === "Kiran") && sellersKN.some((u) => u.name === "Sameer") && sellersKD.every((u) => u.name !== "Kiran" && u.name !== "Meena"));
check("seller must work at the branch", /does not work at/.test(call("completeSale", sellArgs({ salesman_id: KIRAN.user.id }), T, 1).message));

// returns & voids only at the selling branch
const kItem = ok(call("getSale", { id: kSale.id }, MEENA), "KN manager opens KN bill").items[0];
check("return refused at another branch", /made at Kalyani Nagar/.test(call("returnItems", { sale_id: kSale.id, items: [{ sale_item_id: kItem.id, qty: 1 }], refund_method: "cash", reason: "x" }, T, 1).message));
const kRet = ok(call("returnItems", { sale_id: kSale.id, items: [{ sale_item_id: kItem.id, qty: 1 }], refund_method: "cash", reason: "Leaked" }, MEENA), "return at KN");
check("KN credit note series", /^GFKNC\/\d\d-\d\d\/0001$/.test(kRet.returns[0].credit_note_no), kRet.returns[0].credit_note_no);
check("returned stock back at KN", stockAt(KN, vBottle.id) === 2);
check("void refused at another branch", /made at Kalyani Nagar/.test(call("voidSale", { id: rKN.id, reason: "x" }, T, 1).message));
ok(call("voidSale", { id: rKN.id, reason: "Test" }, T, KN), "void at KN");
check("KN manager can't open a Kondhwa bill", !call("getSale", { id: rKD.id }, MEENA).success);

// the owner's "All branches"
check("no selling on All branches", branchesErr(call("completeSale", sellArgs({}), T, 0)));
check("no stock in on All branches", branchesErr(call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 1 }] }, T, 0)));
const dashAll = ok(call("dashboard", {}, T, 0), "dashboard all branches");
check("dashboard per-branch rows", dashAll.by_branch && dashAll.by_branch.length === 2 && dashAll.by_branch.some((b) => b.name === "Kalyani Nagar" && b.bills >= 1), dashAll.by_branch);
const dcKN = ok(call("report", { type: "day_close" }, T, KN), "day close KN");
check("KN day close only KN bills", dcKN.bills === 1 && dcKN.branch_name === "Kalyani Nagar", { bills: dcKN.bills });
const dcAll = ok(call("report", { type: "day_close" }, T, 0), "day close all");
check("all-branches day close has breakdown", dcAll.by_branch.length === 2 && Math.abs(dcAll.by_branch.reduce((a, b) => a + b.net, 0) - dcAll.net) < 0.01, dcAll.by_branch);
// a customer belongs to the branch that billed them first, so the branches add up to the whole shop
const sumBr = (f) => dcAll.by_branch.reduce((a, b) => a + b[f], 0);
check("per-branch items add up to the whole shop", Math.abs(sumBr("items") - dcAll.by_salesman.reduce((a, r) => a + r.items, 0)) < 0.001, dcAll.by_branch);
check("a new customer is counted at one branch only", sumBr("new_customers") === dcAll.by_salesman.reduce((a, r) => a + r.new_customers, 0), dcAll.by_branch);
// the same customer billed at a second branch is not new there
const crossArgs = { client_ref: "cross-1", lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }], customer: { phone: "9822200011", name: "Cross Branch" } };
ok(call("completeSale", crossArgs, T, 1), "new customer's first bill at Kondhwa");
const knNewBefore = ok(call("dashboard", {}, T, KN), "KN dashboard before the cross-branch bill").today.new_customers;
ok(call("completeSale", Object.assign({}, crossArgs, { client_ref: "cross-2" }), KIRAN.token, KN), "same customer later at KN");
check("a customer is new to the shop once, not once per branch", ok(call("dashboard", {}, T, KN), "KN dash after").today.new_customers === knNewBefore, { knNewBefore });
check("and they count at the branch that billed them first", ok(call("dashboard", {}, T, 0), "all dash").by_branch.find((b) => b.branch_id === 1).new_customers >= 1);
check("salesperson can't use All", branchesErr(call("dashboard", {}, RAVI.token, 999)));

// expenses & held bills stay with their branch
ok(call("saveExpense", { title: "KN tea", amount: 40, method: "cash" }, MEENA), "KN expense");
check("KN expense not in Kondhwa list", !ok(call("listExpenses", {}, T, 1), "KD expenses").expenses.some((e) => e.title === "KN tea"));
check("KN expense in KN list", ok(call("listExpenses", {}, T, KN), "KN expenses").expenses.some((e) => e.title === "KN tea" && e.branch_name === "Kalyani Nagar"));
ok(call("holdBill", { label: "KN hold", cart: { lines: [{ variant_id: vBottle.id, qty: 1 }] } }, KIRAN.token), "hold at KN");
check("held bill not visible at Kondhwa", !ok(call("listHeld", {}, T, 1), "held KD").some((h) => h.label === "KN hold"));

// nightly email: one per branch, branch list + owner list
ok(call("saveSettings", { settings: { nightly_report: "yes", nightly_report_skip_empty: "no" } }, T), "nightly on for branch test");
env.mails.length = 0;
const nightly = ctx.sendNightlyReport();
check("one nightly email per branch", env.mails.length === 2 && /Kondhwa: sent/.test(nightly) && /Kalyani Nagar: sent/.test(nightly), nightly);
const knMail = env.mails.find((m) => /Kalyani Nagar/.test(m.subject));
check("KN email to KN list + owner list", knMail && knMail.to.split(",")[0] === "kn@x.in" && knMail.to.indexOf("owner@x.in") > 0, knMail && knMail.to);
ok(call("saveSettings", { settings: { nightly_report: "no" } }, T), "nightly off again");

// migration: stock counted before branches existed moves to branch 1
const envM = createEnv();
envM.ctx.setupSheets();
require("vm").runInContext(`appendRows_("Variants", [{ id: 1, product_id: 1, sku: "", barcode: "OLD1", size_label: "100ml", size_ml: 100, unit: "pcs", mrp: 10, sell_price: 10, avg_cost: 5, stock_qty: 7, reorder_level: 0, active: 1 }]);`, envM.ctx);
envM.ctx.setupSheets();
check("old stock moved to branch 1", require("vm").runInContext("stockOf_(1, 1)", envM.ctx) === 7);

// ================= final-review fixes =================
const vmRun = (code, c = ctx) => require("vm").runInContext(code, c);
// day close money is per branch
const methodsNet = (d) => Object.values(d.methods).reduce((a, m) => a + m.net, 0);
const dcKN2 = ok(call("report", { type: "day_close" }, T, KN), "day close KN (money)");
const dcKD2 = ok(call("report", { type: "day_close" }, T, 1), "day close KD (money)");
const dcAll2 = ok(call("report", { type: "day_close" }, T, 0), "day close all (money)");
check("KN money only KN", Math.abs(methodsNet(dcKN2) - dcKN2.net) < 0.01, { money: methodsNet(dcKN2), net: dcKN2.net });
check("KD money only KD", Math.abs(methodsNet(dcKD2) - dcKD2.net) < 0.01, { money: methodsNet(dcKD2), net: dcKD2.net });
check("branch money adds up to all", Math.abs(methodsNet(dcKN2) + methodsNet(dcKD2) - methodsNet(dcAll2)) < 0.01);
// cost prices hidden from salespeople in bill details
const rSale = ok(call("getSale", { id: rKD.id }, RAVI.token, 1), "salesperson opens own bill");
check("salesperson bill detail has no cost", rSale.items.every((i) => i.unit_cost === undefined));
check("manager bill detail keeps cost", ok(call("getSale", { id: kSale.id }, MEENA), "manager bill").items.every((i) => i.unit_cost !== undefined));
// expenses: KN-only manager can't touch a Kondhwa expense
const kdExp = ok(call("saveExpense", { title: "KD rent", amount: 100, method: "cash" }, T, 1), "KD expense").id;
check("KN manager can't delete KD expense", /another branch/.test(call("deleteExpense", { id: kdExp }, MEENA).message));
check("KN manager can't edit KD expense", /another branch/.test(call("saveExpense", { id: kdExp, title: "x", amount: 1 }, MEENA).message));
// staff whose only branch is closed can't fall into "all branches"
const TMP = ok(call("saveBranch", { name: "Temp", code: "TP" }, T), "temp branch").id;
ok(call("saveUser", { name: "Tina", email: "tina@x.in", role: "salesperson", password: "shop-pass-7", branch_id: TMP, branch_ids: [TMP] }, T), "add Tina");
const TINA = ok(call("login", { email: "tina@x.in", password: "shop-pass-7" }), "Tina login").token;
ok(call("saveBranch", { id: TMP, name: "Temp", code: "TP", active: 0 }, T), "close temp branch");
check("staff with no active branch refused", branchesErr(call("dashboard", {}, TINA)) && branchesErr(call("listSales", {}, TINA, 0)));
// old sessions are cleaned up at login
vmRun(`appendRows_("Sessions", [{ token: "x".repeat(64), user_id: ${RAVI.user.id}, created_at: "2020-01-01 00:00:00", expires_at: "2020-02-01 00:00:00", device: "old" }]);`);
ok(call("login", { email: "ravi@x.in", password: "shop-pass-4" }), "Ravi logs in again");
check("expired sessions removed", !vmRun(`resetReqCache_(); rows_("Sessions").some((s) => s.device === "old")`));
// sheet not upgraded after a code update → clear message, not a crash
envM.ss.getSheetByName("Sales").getRange(1, schemaColsOf("Sales", envM)).setValue("");
check("outdated sheet gives Setup message", vmRun(`resetReqCache_(); (() => { try { rows_("Sales"); return "no error"; } catch (e) { return e.code; } })()`, envM.ctx) === "SETUP");
envM.ctx.setupSheets(); // repairs it again
function schemaColsOf(name, e) {
    return require("vm").runInContext(`Object.keys(SCHEMA.${name}).length`, e.ctx);
}

// ---- setup never deletes the owner's own columns ----
const salesTab = env.ss.getSheetByName("Sales");
const schemaCols = require("vm").runInContext("Object.keys(SCHEMA.Sales).length", ctx);
const before = ok(call("listSales", { from: "2000-01-01" }, T, 0), "sales before own column").summary;
salesTab.insertColumnsAfter(salesTab.getMaxColumns(), 1);
salesTab.getRange(1, schemaCols + 1).setValue("Remarks");
salesTab.getRange(2, schemaCols + 1).setValue("VIP customer");
ctx.setupSheets();
const keptMsg = env.alerts.pop();
check("own column kept by setup", salesTab.getRange(2, schemaCols + 1).getValues()[0][0] === "VIP customer" && /Kept your extra columns in: Sales/.test(keptMsg), keptMsg);
const after = ok(call("listSales", { from: "2000-01-01" }, T, 0), "sales with own column").summary;
check("app unaffected by own column", after.bills === before.bills && after.net === before.net, { before, after });
check("empty spare columns still trimmed on new sheets", envM.ss.getSheetByName("Sales").getMaxColumns() === schemaCols);

// ---- delete a product added by mistake (owner, never used) ----
const mistake = ok(call("saveProduct", {
    name: "Typo Oud", brand_name: "Lattafa", category_id: cat("Eau De Parfum"), hsn: "3303", gst_rate: 18,
    variants: [{ size_label: "50ml", barcode: "DEL0001", mrp: 900, sell_price: 800, cost: 500, opening_stock: 3 }],
}, T, 1), "add mistaken product").id;
const mistakeVid = () => vmRun(`resetReqCache_(); (rows_("Variants").find((v) => v.barcode === "DEL0001") || {}).id || 0`);
const mVid = mistakeVid();
check("manager cannot delete product", call("deleteProduct", { id: mistake }, M, 1).code === "FORBIDDEN");
const RAVI2 = ok(call("login", { email: "ravi@x.in", password: "shop-pass-4" }), "Ravi login for delete test").token;
const sDel = call("deleteProduct", { id: mistake }, RAVI2, 1);
check("salesperson cannot delete product", sDel.code === "FORBIDDEN", sDel);
const heldDel = ok(call("holdBill", { label: "del test", cart: { lines: [{ variant_id: mVid, qty: 1 }] } }, T, 1), "hold mistaken product");
check("held bill blocks delete", /held bill/.test(call("deleteProduct", { id: mistake }, T, 1).message || ""));
ok(call("deleteHeld", { id: heldDel.id }, T, 1), "drop held bill");
ok(call("deleteProduct", { id: mistake }, T, 1), "owner deletes unused product");
check("product rows gone", vmRun(`resetReqCache_(); !rows_("Products").some((p) => p.id === ${mistake}) && !rows_("Variants").some((v) => v.id === ${mVid}) && !rows_("Branch_Stock").some((b) => b.variant_id === ${mVid}) && !rows_("Stock_Movements").some((m) => m.variant_id === ${mVid})`));
check("gone from catalog", !call("getCatalog", {}, T, 1).data.variants.some((v) => v.barcode === "DEL0001"));
check("delete logged", vmRun(`resetReqCache_(); rows_("Activity_Logs").some((l) => l.action === "DELETE" && l.entity === "Products" && /Typo Oud/.test(l.details))`));
ok(call("saveProduct", {
    name: "Real Oud", brand_name: "Lattafa", category_id: cat("Eau De Parfum"), hsn: "3303", gst_rate: 18,
    variants: [{ size_label: "50ml", barcode: "DEL0001", mrp: 900, sell_price: 800 }],
}, T, 1), "barcode reusable after delete");
const usedDel = call("deleteProduct", { id: asad.id }, T, 1);
check("sold product cannot be deleted", !usedDel.success && /hide it instead/.test(usedDel.message), usedDel);
check("sold product still there", call("getCatalog", {}, T, 1).data.variants.some((v) => v.barcode === "0628113420084"));

// ---- delete an empty category (owner) ----
const tempCat = ok(call("saveCategory", { name: "Temp Cat", default_hsn: "3307", default_gst: 18 }, T), "add temp category").id;
check("manager cannot delete category", call("deleteCategory", { id: tempCat }, M).code === "FORBIDDEN");
ok(call("deleteCategory", { id: tempCat }, T), "owner deletes empty category");
check("category gone from catalog", !call("getCatalog", {}, T, 1).data.categories.some((c) => c.id === tempCat));
check("category delete logged", vmRun(`resetReqCache_(); rows_("Activity_Logs").some((l) => l.action === "DELETE" && l.entity === "Categories" && l.details === "Temp Cat")`));
const usedCat = call("deleteCategory", { id: cat("Eau De Parfum") }, T);
check("category in use refused", !usedCat.success && /hide it instead/.test(usedCat.message), usedCat);
const hidCat = ok(call("saveCategory", { name: "Hidden Only", default_gst: 18 }, T), "add category for hidden product").id;
const hidProd = ok(call("saveProduct", { name: "Hidden Thing", brand_name: "Groovy", category_id: hidCat, hsn: "3307", gst_rate: 18,
    variants: [{ size_label: "1 pc", sell_price: 10 }] }, T, 1), "product in that category").id;
ok(call("toggleProduct", { id: hidProd }, T), "hide that product");
check("category with only a hidden product refused", /Used by 1 product /.test(call("deleteCategory", { id: hidCat }, T).message || ""));
const envC = createEnv();
envC.ctx.setupSheets();
const cPwd = /Password: (\S+)/.exec(envC.alerts.pop())[1];
const CT = envC.call("login", { email: "owner@groovy.test", password: cPwd }).data.token;
const allCats = envC.call("getCatalog", {}, CT).data.categories;
allCats.slice(1).forEach((c) => envC.call("deleteCategory", { id: c.id }, CT));
const lastCat = envC.call("deleteCategory", { id: allCats[0].id }, CT);
check("last category kept", !lastCat.success && /at least one/.test(lastCat.message) && envC.call("getCatalog", {}, CT).data.categories.length === 1, lastCat);

// ---- invoice PDFs in Drive ----
const gpFolder = env.drive.root.createFolder("Groovy Kiosk");
env.drive.sheetFile.parent = gpFolder; // the owner moved the Sheet into "Groovy Kiosk"
const pdfFiles = () => env.drive.files().filter((f) => !f.trashed && /\.pdf$/.test(f.name));
const pathOf = (f) => { const p = []; let x = f.parent; while (x) { p.unshift(x.name); x = x.parent; } return p.join("/"); };
check("PDF timer installed every night at 2 am (India time)", env.triggers.filter((x) => x.fn === "savePendingInvoicePdfs").length === 1 &&
    env.triggers.some((x) => x.fn === "savePendingInvoicePdfs" && x.days === 1 && x.hour === 2 && x.tz === "Asia/Kolkata" && !x.minutes), env.triggers);
const pdfSaleReq = { client_ref: "pdf-1", lines: [{ variant_id: vBottle.id, qty: 1 }], customer: { phone: "9876500001", name: "<b>Evil</b> & Co" }, payments: [{ method: "cash", amount: 50 }] };
const pdfSale = ok(call("completeSale", pdfSaleReq, T, 1), "sale for PDF").sale;
const pdf1 = ok(call("saveInvoicePdf", { id: pdfSale.id }, T, 1), "save PDF manually");
const pdfFile = pdfFiles().find((f) => f.name === pdfSale.invoice_no.replace(/\//g, "-") + ".pdf");
const fyDir = (d) => require("vm").runInContext("fyFolderName_(" + JSON.stringify(String(d)) + ")", ctx);
const monthDir = (d) => "My Drive/Groovy Kiosk/Sales_Invoices/" + fyDir(d) + "/" + String(d).slice(5, 7);
check("PDF saved in Sales_Invoices/FY yyyy-yy/MM/<kind>", !!pdfFile && pathOf(pdfFile) === monthDir(pdfSale.date) + "/Non-GST", pdfFile && pathOf(pdfFile));
check("FY folder names", fyDir("2026-09-19") === "FY 2026-27" && fyDir("2027-02-10") === "FY 2026-27" && fyDir("2026-03-31") === "FY 2025-26" && fyDir("2099-12-01") === "FY 2099-00");
const febFolder = require("vm").runInContext('invoiceFolder_("2026-02-15", false)', ctx);
check("Feb bill goes to FY 2025-26/02", pathOf({ parent: febFolder }) === "My Drive/Groovy Kiosk/Sales_Invoices/FY 2025-26/02/Non-GST", pathOf({ parent: febFolder }));

// GST bills go to the accountant's folder; bills without GST (or with no GSTIN set) go next door
ok(call("saveSettings", { settings: { gstin: "27ABCDE1234F1Z5" } }, T), "set GSTIN");
const gstSale = ok(call("completeSale", { client_ref: "pdf-gst", lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }, T, 1), "GST bill").sale;
ok(call("saveInvoicePdf", { id: gstSale.id }, T, 1), "save GST bill PDF");
const gstFile = pdfFiles().find((f) => f.name.startsWith(gstSale.invoice_no.replace(/[/]/g, "-")));
check("bill with GST → GST folder", gstFile && pathOf(gstFile) === monthDir(gstSale.date) + "/GST", gstFile && pathOf(gstFile));
const noGstSale = ok(call("completeSale", { client_ref: "pdf-nogst", gst_hidden: true, lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }, T, 1), "bill without GST shown").sale;
ok(call("saveInvoicePdf", { id: noGstSale.id }, T, 1), "save non-GST bill PDF");
const noGstFile = pdfFiles().find((f) => f.name.startsWith(noGstSale.invoice_no.replace(/[/]/g, "-")));
check("bill with GST hidden → Non-GST folder", noGstFile && pathOf(noGstFile) === monthDir(noGstSale.date) + "/Non-GST", noGstFile && pathOf(noGstFile));
// a credit note is filed with its bill
const gstDetail = ok(call("getSale", { id: gstSale.id }, T, 1), "GST bill detail");
ok(call("returnItems", { sale_id: gstSale.id, items: [{ sale_item_id: gstDetail.items[0].id, qty: 1, restock: true }], refund_method: "cash", reason: "test" }, T, 1), "return on the GST bill");
ctx.savePendingInvoicePdfs();
const cnFile = pdfFiles().filter((f) => /C-|CN-/.test(f.name)).pop();
check("credit note filed with its bill", cnFile && pathOf(cnFile).endsWith("/GST"), cnFile && pathOf(cnFile));
// "Show GST on bill" off: no GSTIN anywhere on the bill — not the shop's (nor its State), not the customer's —
// and its credit note follows it; a bill with GST shown keeps all of it
check("GST bill PDF shows the shop GSTIN and State", /GSTIN: 27ABCDE1234F1Z5 · State:/.test(gstFile.html) && /TAX INVOICE/.test(gstFile.html));
check("GST bill's credit note shows GST", /GSTIN: 27ABCDE1234F1Z5/.test(cnFile.html) && /Taxable/.test(cnFile.html) && /<td>GST<\/td>/.test(cnFile.html));
ok(call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 1, unit_cost: 40 }] }, T, 1), "stock for it (2 sold, 1 back: stock ends as before)");
const bizHidden = ok(call("completeSale", { client_ref: "pdf-nogst-biz", gst_hidden: true, lines: [{ variant_id: vBottle.id, qty: 2 }], customer: { name: "Biz Buyer", gstin: "27BBBBB2222B1Z2" }, payments: [{ method: "cash", amount: 100 }] }, T, 1), "GST-hidden bill for a business customer").sale;
ok(call("saveInvoicePdf", { id: bizHidden.id }, T, 1), "its PDF");
const bizFile = pdfFiles().find((f) => f.name === bizHidden.invoice_no.replace(/[/]/g, "-") + ".pdf");
check("GST hidden: PDF names no GSTIN (shop or customer) and no State", !!bizFile && !/GSTIN|27ABCDE1234F1Z5|27BBBBB2222B1Z2|State:/.test(bizFile.html), bizFile && bizFile.html.match(/GSTIN[^<]*|State:[^<]*/g));
check("GST hidden: PDF is a plain INVOICE with its items and total", !!bizFile && />INVOICE</.test(bizFile.html) && !/TAX INVOICE|CGST|HSN/.test(bizFile.html) && /Biz Buyer/.test(bizFile.html) && /Grand Total/.test(bizFile.html));
const bizDetail = ok(call("getSale", { id: bizHidden.id }, T, 1), "its detail");
ok(call("returnItems", { sale_id: bizHidden.id, items: [{ sale_item_id: bizDetail.items[0].id, qty: 1, restock: true }], refund_method: "cash", reason: "test" }, T, 1), "return on it");
ctx.savePendingInvoicePdfs();
const bizCn = pdfFiles().filter((f) => /C-|CN-/.test(f.name)).pop();
check("GST hidden: its credit note has no GSTIN, State, Taxable or GST", !!bizCn && bizCn !== cnFile && !/GSTIN|State:|Taxable|<td>GST<\/td>|>GST</.test(bizCn.html), bizCn && bizCn.html.match(/GSTIN|State:|Taxable|>GST</g));
check("GST hidden: its credit note still shows the item, amount and refund", !!bizCn && /CREDIT NOTE/.test(bizCn.html) && /Refund/.test(bizCn.html) && /Amount/.test(bizCn.html) && /pdf-nogst-biz|Biz Buyer/.test(bizCn.html));
ok(call("saveSettings", { settings: { gstin: "" } }, T), "clear GSTIN again");
check("pdf_url stored on the bill", !!pdf1.pdf_url && ok(call("getSale", { id: pdfSale.id }, T, 1), "bill detail").sale.pdf_url === pdf1.pdf_url);
check("PDF html escapes customer name", pdfFile && pdfFile.html.includes("&lt;b&gt;Evil&lt;/b&gt; &amp; Co") && !pdfFile.html.includes("<b>Evil"));
// the savings line is worded like the receipt, and the whole page uses one sans face
check("savings line says 'You saved ₹X on MRP!'", pdfFile && /You saved [^<]+ on MRP!/.test(pdfFile.html), pdfFile && (/You saved[^<]*/.exec(pdfFile.html) || [])[0]);
check("no mixed serif font in the PDF", pdfFiles().every((f) => !/Georgia/.test(f.html) && !/[^-]serif/.test(f.html)));
// the document's name heads the page in a full-width centred band, not a block beside the letterhead
check("title band is full width and centred", pdfFile && /text-align:center[^>]*>INVOICE</.test(pdfFile.html) && !/width:150px/.test(pdfFile.html));
// Google's PDF converter paints text, borders and images but never a background, so nothing may rely on
// a fill to be readable: white text came out as near-invisible grey on the real PDF
pdfFiles().forEach((f) => check("no white text to vanish on (" + f.name + ")", !/#ffffff|#fff\b/i.test(f.html), (/color:\s*#f{3,6}/i.exec(f.html) || [])[0]));
check("title reads as brown text between rules", pdfFile && /border-top:2px solid #654321[^"]*color:#654321[^"]*text-align:center">INVOICE</.test(pdfFile.html));
check("items header is brown over a brown rule", pdfFile && /\.items th\{[^}]*color:#654321;border-bottom:2px solid #654321/.test(pdfFile.html));
// every total shares one table, which is what keeps Grand Total's divider in line with CGST/SGST
const totTables = (h) => (h.match(/<table class="tot"/g) || []).length;
check("totals are a single table", pdfFile && totTables(pdfFile.html) === 1 && /<tr class="grand"><td>Grand Total<\/td>/.test(pdfFile.html), totTables(pdfFile && pdfFile.html));
check("credit note totals are one table too", pdfFiles().some((f) => /CREDIT NOTE/.test(f.html) && totTables(f.html) === 1 && /<tr class="grand"><td>Refund</.test(f.html)));
const pdfCount = pdfFiles().length;
const pdf2 = ok(call("saveInvoicePdf", { id: pdfSale.id }, T, 1), "save PDF again");
check("second press: already saved, no duplicate file", pdf2.already === true && pdfFiles().length === pdfCount);
const RAVI3 = ok(call("login", { email: "ravi@x.in", password: "shop-pass-4" }), "Ravi login for PDF").token;
check("salesperson can't save someone else's bill PDF", call("saveInvoicePdf", { id: pdfSale.id }, RAVI3, 1).code === "FORBIDDEN");
// GST hidden → plain INVOICE without HSN/GST columns
const hidSale = ok(call("completeSale", Object.assign({}, pdfSaleReq, { client_ref: "pdf-2", gst_hidden: true, customer: {} }), T, 1), "gst-hidden sale").sale;
ok(call("saveInvoicePdf", { id: hidSale.id }, T, 1), "save gst-hidden PDF");
const hidFile = pdfFiles().find((f) => f.name.startsWith(hidSale.invoice_no.replace(/\//g, "-")));
check("GST hidden: no HSN / tax columns", hidFile && !hidFile.html.includes(">HSN<") && !hidFile.html.includes("TAX INVOICE") && hidFile.html.includes("INVOICE"));
// void after the PDF exists → timer renames it -VOID
ok(call("voidSale", { id: pdfSale.id, reason: "test" }, T, 1), "void PDF sale");
require("vm").runInContext("resetReqCache_()", ctx);
const jobDone = ctx.savePendingInvoicePdfs();
check("timer: renames voided bill's PDF", pdfFile.name === pdfSale.invoice_no.replace(/\//g, "-") + "-VOID.pdf", pdfFile.name);
const pdfLeft = require("vm").runInContext('resetReqCache_(); rows_("Sales").filter((s) => !s.pdf_url).length + rows_("Returns").filter((r) => !r.pdf_url).length', ctx);
check("timer: every bill and credit note now has a PDF", jobDone > 0 && pdfLeft === 0, { jobDone, pdfLeft });
check("credit notes saved as PDFs", require("vm").runInContext('rows_("Returns").every((r) => r.pdf_url)', ctx) &&
    pdfFiles().some((f) => /C-|CN-/.test(f.name) && f.html.includes("CREDIT NOTE")));
// the lock only looks at the bill's own row — if rows moved in between, it finds the bill the old way
const shiftSale = ok(call("completeSale", { client_ref: "pdf-shift", lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }, T, 1), "bill for the row-shift PDF").sale;
const neighbour = ok(call("completeSale", { client_ref: "pdf-shift-2", lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }, T, 1), "bill after it").sale;
const shiftRow = vmRun(`resetReqCache_(); globalThis.__shiftS = rows_("Sales").find((s) => s.id === ${shiftSale.id}); __shiftS._r`);
env.ss.getSheetByName("Sales").deleteRow(shiftRow - 1); // someone deletes the row above by hand: every row moves up one
const shifted = vmRun(`resetReqCache_(); savePdfForSale_(__shiftS)`);
const afterShift = ok(call("getSale", { id: shiftSale.id }, T, 1), "row-shift bill").sale;
const nbAfter = ok(call("getSale", { id: neighbour.id }, T, 1), "its neighbour").sale;
check("rows moved: PDF link still lands on the right bill", !!shifted.pdf_url && afterShift.pdf_url === shifted.pdf_url, { shifted, got: afterShift.pdf_url });
check("rows moved: the bill below is not touched", !nbAfter.pdf_url, nbAfter.pdf_url);
// another save got there first while this PDF was being made: keep the first link, bin the new file
const raceSale = vmRun(`resetReqCache_(); globalThis.__raceS = rows_("Sales").find((s) => s.id === ${neighbour.id}); __raceS.id`);
vmRun(`resetReqCache_(); const f = findBy_("Sales", "id", ${raceSale}); f.pdf_url = "https://drive.google.com/file/d/FIRST/view"; updateFields_("Sales", f, ["pdf_url"]);`);
const filesBefore = pdfFiles().length;
const raced = vmRun(`resetReqCache_(); savePdfForSale_(__raceS)`);
check("saved meanwhile: first link kept, reported as already saved", raced.already === true && raced.pdf_url === "https://drive.google.com/file/d/FIRST/view", raced);
check("saved meanwhile: the extra file is binned", pdfFiles().length === filesBefore, [filesBefore, pdfFiles().length]);
check("saved meanwhile: bill still has the first link", ok(call("getSale", { id: raceSale }, T, 1), "raced bill").sale.pdf_url === "https://drive.google.com/file/d/FIRST/view");
// old yyyy-MM folders (before the FY layout) are moved into FY …/MM by the timer; links stay the same
let pdfRootF = pdfFile.parent; // walk up to Sales_Invoices
while (pdfRootF && pdfRootF.name !== "Sales_Invoices") pdfRootF = pdfRootF.parent;
const oldDir = pdfRootF.createFolder("2026-08");
const oldPdf = oldDir.createFile({ name: "GF-26-27-OLD01.pdf", mime: "application/pdf", html: "old" });
const oldUrl = oldPdf.getUrl();
ctx.savePendingInvoicePdfs();
check("old month folder: PDF moved to FY 2026-27/08, same id and link", pathOf(oldPdf) === "My Drive/Groovy Kiosk/Sales_Invoices/FY 2026-27/08" && oldPdf.getUrl() === oldUrl, pathOf(oldPdf));
check("old month folder binned", oldDir.trashed === true);

// Folders are found by name, never remembered by id: a Drive folder keeps its id through a rename and
// a move, so remembering ids made the app follow a folder someone had filed elsewhere.
const dirNamed = (parent, name) => { const it = parent.getFoldersByName(name); return it.hasNext() ? it.next() : null; };
// each save is its own Apps Script execution in production, so the per-run folder memo starts empty
const newRun = () => require("vm").runInContext("PDF_DIRS_ = {}", ctx);
const saveBill = (ref, gstHidden) => {
    const s = ok(call("completeSale", { client_ref: ref, gst_hidden: !!gstHidden, lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }, T, 1), "bill " + ref).sale;
    newRun();
    ok(call("saveInvoicePdf", { id: s.id }, T, 1), "save PDF " + ref);
    return pdfFiles().find((f) => f.name.startsWith(s.invoice_no.replace(/[/]/g, "-")));
};
ok(call("saveSettings", { settings: { gstin: "27ABCDE1234F1Z5" } }, T), "GSTIN on for folder tests");
const TODAY = require("vm").runInContext("todayStr_()", ctx);
const fyName = fyDir(TODAY);
newRun();
const rootF = require("vm").runInContext("invoiceRoot_()", ctx);
// the reported case: rename the FY folder and move it to the top of the drive
const fyF = dirNamed(rootF, fyName);
check("the FY folder is there to begin with", !!fyF, fyName);
fyF.setName("FY 2026-27 OLD");
fyF.moveTo(env.drive.root);
const afterRename = saveBill("dir-1");
check("renamed and moved FY folder: a fresh one is built by name",
    pathOf(afterRename) === monthDir(TODAY) + "/GST", pathOf(afterRename));
check("the moved folder is left alone", fyF.name === "FY 2026-27 OLD" && pathOf({ parent: fyF }) === "My Drive/FY 2026-27 OLD", pathOf({ parent: fyF }));
// moving Sales_Invoices itself is rebuilt the same way
newRun();
const rootBefore = require("vm").runInContext("invoiceRoot_()", ctx);
rootBefore.moveTo(env.drive.root);
rootBefore.setName("Sales_Invoices ARCHIVE");
const afterRootMove = saveBill("dir-2");
check("moved Sales_Invoices: a new one appears beside the Sheet",
    pathOf(afterRootMove) === monthDir(TODAY) + "/GST", pathOf(afterRootMove));
// the two kinds are each created on their first bill of that kind
newRun();
const freshRoot = require("vm").runInContext("invoiceRoot_()", ctx);
const freshMonth = dirNamed(dirNamed(freshRoot, fyName), TODAY.slice(5, 7));
check("Non-GST is not created before it is needed", !dirNamed(freshMonth, "Non-GST"));
const firstNonGst = saveBill("dir-3", true);
check("first non-GST bill creates Non-GST", pathOf(firstNonGst) === monthDir(TODAY) + "/Non-GST", pathOf(firstNonGst));
// a bill in another month gets its own month folder under the same FY
newRun();
const janFolder = require("vm").runInContext('invoiceFolder_("2027-01-09", true)', ctx);
check("a new month gets its own folder", pathOf({ parent: janFolder }) === "My Drive/Groovy Kiosk/Sales_Invoices/FY 2026-27/01/GST", pathOf({ parent: janFolder }));
// running again must not duplicate anything
const countUnder = (parent, name) => { let n = 0; const it = parent.getFoldersByName(name); while (it.hasNext()) { it.next(); n++; } return n; };
saveBill("dir-4");
ctx.savePendingInvoicePdfs();
newRun();
const root2 = require("vm").runInContext("invoiceRoot_()", ctx);
const fy2 = dirNamed(root2, fyName);
check("no duplicate folders after repeated runs",
    countUnder(root2, fyName) === 1 && countUnder(fy2, TODAY.slice(5, 7)) === 1 &&
    countUnder(dirNamed(fy2, TODAY.slice(5, 7)), "GST") === 1,
    { fy: countUnder(root2, fyName) });
check("links on older bills still work", !!pdf1.pdf_url && pdf1.pdf_url.indexOf("/d/") > 0, pdf1.pdf_url);
const pdfTotal = pdfFiles().length;
check("timer again: nothing new to do", ctx.savePendingInvoicePdfs() === 0 && pdfFiles().length === pdfTotal);
// turning it off removes the timer and stops the job
ok(call("saveSettings", { settings: { invoice_pdfs: "no" } }, T), "PDFs off");
check("PDFs off: timer removed", !env.triggers.some((x) => x.fn === "savePendingInvoicePdfs"));
ok(call("completeSale", Object.assign({}, pdfSaleReq, { client_ref: "pdf-3", customer: {} }), T, 1), "sale while PDFs off");
check("PDFs off: job does nothing", ctx.savePendingInvoicePdfs() === undefined && pdfFiles().length === pdfTotal);
ok(call("saveSettings", { settings: { invoice_pdfs: "yes" } }, T), "PDFs on");
check("PDFs on: timer back", env.triggers.filter((x) => x.fn === "savePendingInvoicePdfs").length === 1);

// ---- the night run reads less: same work found, same PDFs, never from a half-saved bill ----
ok(call("stockIn", { lines: [{ variant_id: vBottle.id, qty: 60, unit_cost: 40 }] }, T, 1), "stock for the night-run tests");
// what needs doing: found from three columns, the same bills the old whole-sheet read found
const voidLater = ok(call("completeSale", Object.assign({}, pdfSaleReq, { client_ref: "pdf-void-later", customer: {} }), T, 1), "bill voided after its PDF").sale;
ok(call("saveInvoicePdf", { id: voidLater.id }, T, 1), "its PDF");
ok(call("voidSale", { id: voidLater.id, reason: "t" }, T, 1), "void it");
const oldPending = vmRun(`resetReqCache_(); JSON.stringify([rows_("Sales").filter((s) => !s.pdf_url || (s.status === "voided" && s.pdf_url.slice(-5) !== "#void")).map((s) => s.id).sort((a, b) => a - b), rows_("Returns").filter((r) => !r.pdf_url).map((r) => r.id).sort((a, b) => a - b)])`);
const newPending = vmRun(`resetReqCache_(); JSON.stringify([pendingPdfRows_("Sales", true).map((p) => p.id), pendingPdfRows_("Returns", false).map((p) => p.id)])`);
check("night run finds the same bills to do as the old full read", oldPending === newPending && JSON.parse(newPending)[0].length >= 2, { oldPending, newPending });
check("night run: each pending row number points at its bill", vmRun(`resetReqCache_(); pendingPdfRows_("Sales", true).every((p) => { const r = rowIfId_("Sales", p.r, p.id); return r && r.id === p.id; })`));
// the PDF made from the recent rows is the same, character for character, as the one made the old way
const htmlSame = (tailN) => vmRun(`resetReqCache_(); (() => {
    const recent = { items: tailRows_("Sale_Items", ${tailN}), payments: tailRows_("Payments", ${tailN}) };
    const bad = [];
    rows_("Sales").forEach((s) => {
        const parts = pdfBillParts_(s, recent);
        const a = invoicePdfHtml_(saleDetail_(s, null));
        const b = parts ? invoicePdfHtml_(saleDetail_(s, null, parts)) : "(skipped)";
        if (a !== b) bad.push(s.invoice_no);
    });
    return JSON.stringify({ n: rows_("Sales").length, bad });
})()`);
const hs1 = JSON.parse(htmlSame(3000));
check("night run: every bill's PDF identical to the old way (" + hs1.n + " bills)", hs1.n > 20 && hs1.bad.length === 0, hs1);
const hs2 = JSON.parse(htmlSame(7));
check("night run: bills older than the recent rows are read the old way, PDF identical", hs2.bad.length === 0, hs2);
check("night run: a partial block of lines is never used", vmRun(`resetReqCache_(); (() => {
    const s = rows_("Sales").filter((x) => windowRows_("Sale_Items", "sale_id", x.id, x.id).length > 1).pop();
    const lines = windowRows_("Sale_Items", "sale_id", s.id, s.id);
    const recent = { items: [{ sale_id: 0 }].concat(lines.slice(1)), payments: [] }; // one line cut off
    return invoicePdfHtml_(saleDetail_(s, null, pdfBillParts_(s, recent))) === invoicePdfHtml_(saleDetail_(s, null));
})()`));
// a bill whose lines / payments aren't written yet waits for the next run instead of becoming a wrong PDF
const halfSale = ok(call("completeSale", { client_ref: "pdf-half", lines: [{ variant_id: vBottle.id, qty: 2 }], payments: [{ method: "cash", amount: 100 }] }, T, 1), "bill for the half-saved test").sale;
const halfName = halfSale.invoice_no.replace(/\//g, "-") + ".pdf";
const hideRows = (table) => vmRun(`resetReqCache_(); (() => {
    const sh = sheet_("${table}"); const w = cols_("${table}").length;
    const rows = windowRows_("${table}", "sale_id", ${halfSale.id}, ${halfSale.id});
    const saved = rows.map((r) => ({ r: r._r, v: sh.getRange(r._r, 1, 1, w).getValues() }));
    emptyRows_("${table}", rows.map((r) => r._r));
    return JSON.stringify(saved);
})()`);
const putBack = (table, saved) => vmRun(`resetReqCache_(); (() => { const sh = sheet_("${table}"); const w = cols_("${table}").length;
    ${saved}.forEach((x) => sh.getRange(x.r, 1, 1, w).setValues(x.v)); resetReqCache_(); })()`);
const savedItems = hideRows("Sale_Items");
ctx.savePendingInvoicePdfs();
check("bill without its lines yet: no PDF made", !pdfFiles().some((f) => f.name === halfName) && !ok(call("getSale", { id: halfSale.id }, T, 1), "half bill").sale.pdf_url);
putBack("Sale_Items", savedItems);
const savedPays = hideRows("Payments");
ctx.savePendingInvoicePdfs();
check("bill without its payment yet: no PDF made", !pdfFiles().some((f) => f.name === halfName));
putBack("Payments", savedPays);
ctx.savePendingInvoicePdfs();
const halfPdf = pdfFiles().find((f) => f.name === halfName);
check("once fully saved, the next run makes its PDF with its lines", !!halfPdf && halfPdf.html.includes(vBottle.product_name || "Bottle") &&
    !!ok(call("getSale", { id: halfSale.id }, T, 1), "half bill").sale.pdf_url, halfPdf && halfPdf.name);
check("the voided bill's PDF is renamed by the night run", vmRun(`resetReqCache_(); rows_("Sales").find((x) => x.client_ref === "pdf-void-later").pdf_url.slice(-5) === "#void"`));
// a zero-total bill has no payment rows and still gets its PDF
check("night run: nothing left to do", vmRun(`resetReqCache_(); pendingPdfRows_("Sales", true).length + pendingPdfRows_("Returns", false).length`) === 0);
// a night with more than one run's worth: it stops at the time budget and carries on a minute later
for (let i = 0; i < 6; i++) ok(call("completeSale", { client_ref: "pdf-many-" + i, lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }, T, 1), "bill " + i);
const realNow = Date.now;
let ticks = 0;
Date.now = () => realNow() + ticks++ * 50 * 1000; // every look at the clock: 50 s later
let firstPart;
try {
    firstPart = ctx.savePendingInvoicePdfs();
} finally {
    Date.now = realNow;
}
const leftAfterFirst = vmRun(`resetReqCache_(); pendingPdfRows_("Sales", true).length`);
check("long night: first run stops at its time budget", firstPart >= 0 && leftAfterFirst > 0, { firstPart, leftAfterFirst });
check("long night: a follow-up run is booked a minute later", env.triggers.filter((x) => x.fn === "resumeInvoicePdfs" && x.afterMs === 60000).length === 1, env.triggers);
ctx.resumeInvoicePdfs();
check("long night: the follow-up finishes and clears itself",
    vmRun(`resetReqCache_(); pendingPdfRows_("Sales", true).length`) === 0 && !env.triggers.some((x) => x.fn === "resumeInvoicePdfs"));
// one PDF run at a time: while another run holds the claim, a second one does nothing at all
check("no run left holding the claim", !env.props.has("pdf_run_until"));
ok(call("completeSale", { client_ref: "pdf-one-run", lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }, T, 1), "bill for the one-run test");
const oneRunFiles = pdfFiles().length;
env.props.set("pdf_run_until", String(Date.now() + 5 * 60 * 1000)); // another run is working
check("a second run while one is working does nothing", ctx.savePendingInvoicePdfs() === 0 && pdfFiles().length === oneRunFiles &&
    vmRun(`resetReqCache_(); pendingPdfRows_("Sales", true).length`) === 1);
env.props.set("pdf_run_until", String(Date.now() - 1000)); // that run was cut off long ago: its claim has run out
check("an expired claim doesn't block", ctx.savePendingInvoicePdfs() === 1 && vmRun(`resetReqCache_(); pendingPdfRows_("Sales", true).length`) === 0);
check("the claim is given back after the run", !env.props.has("pdf_run_until"));
// the lock can't be had after the file was made ("Server busy"): the file is binned, the bill keeps no link
const busySale = ok(call("completeSale", { client_ref: "pdf-busy", lines: [{ variant_id: vBottle.id, qty: 1 }], payments: [{ method: "cash", amount: 50 }] }, T, 1), "bill for the busy test").sale;
const busyName = busySale.invoice_no.replace(/\//g, "-") + ".pdf";
const busyErr = vmRun(`resetReqCache_(); (() => {
    const realLock = LockService;
    LockService = { getScriptLock: () => ({ tryLock: () => false, releaseLock: () => {} }) };
    try { savePdfForSale_(findById_("Sales", ${busySale.id})); return "no error"; }
    catch (e) { return e.message; }
    finally { LockService = realLock; }
})()`);
check("busy after making the PDF: file binned, no link, error passed on", /busy/i.test(busyErr) &&
    env.drive.files().some((f) => f.name === busyName && f.trashed) && !pdfFiles().some((f) => f.name === busyName) &&
    !ok(call("getSale", { id: busySale.id }, T, 1), "busy bill").sale.pdf_url, busyErr);
ctx.savePendingInvoicePdfs();
check("busy bill gets its PDF on the next run", pdfFiles().filter((f) => f.name === busyName).length === 1 && !!ok(call("getSale", { id: busySale.id }, T, 1), "busy bill").sale.pdf_url);
// a sheet still on the old 15-minute timer switches itself to the night run the first time it runs
env.props.delete("pdf_schedule");
env.triggers.splice(env.triggers.findIndex((x) => x.fn === "savePendingInvoicePdfs"), 1);
ctx.ScriptApp.newTrigger("savePendingInvoicePdfs").timeBased().everyMinutes(15).create();
ctx.savePendingInvoicePdfs();
check("old 15-minute timer replaced by the 2 am one", env.triggers.filter((x) => x.fn === "savePendingInvoicePdfs").length === 1 &&
    env.triggers.some((x) => x.fn === "savePendingInvoicePdfs" && x.hour === 2 && !x.minutes), env.triggers.filter((x) => /Pdf|pdf/.test(x.fn)));
ok(call("saveSettings", { settings: { invoice_pdfs: "no" } }, T), "PDFs off again");
check("PDFs off: follow-up and night timers gone", !env.triggers.some((x) => /savePendingInvoicePdfs|resumeInvoicePdfs/.test(x.fn)));
ok(call("saveSettings", { settings: { invoice_pdfs: "yes" } }, T), "PDFs on again");

// Generate SKU continues the website series (SKU-0001 …); numbers are never handed out twice
const genSku = () => call("generateSku", {}, T, 1);
const skuHigh = Math.max(...call("getCatalog", {}, T).data.variants.map((v) => (/^SKU-(\d+)$/i.exec(v.sku || "") || [0, 0])[1]).map(Number));
const g1 = genSku().data.sku;
const g2 = genSku().data.sku;
check("generateSku: next after highest SKU-####", g1 === "SKU-" + String(skuHigh + 1).padStart(4, "0") && g2 === "SKU-" + String(skuHigh + 2).padStart(4, "0"), { skuHigh, g1, g2 });
const g3prod = ok(call("saveProduct", { name: "Gen Sku Item", brand_name: "X", category_id: cat("Eau De Parfum"), gst_rate: 18, variants: [{ size_label: "10ml", sell_price: 100, sku: genSku().data.sku }] }, T, 1), "save with generated SKU").id;
const g3sku = call("getCatalog", {}, T).data.variants.find((v) => v.product_id === g3prod).sku;
ok(call("deleteProduct", { id: g3prod }, T, 1), "delete item with the highest SKU");
check("deleted item's SKU number not reused", genSku().data.sku === "SKU-" + String(Number(g3sku.slice(4)) + 1).padStart(4, "0"), g3sku);
check("salesperson can't generate SKU", call("generateSku", {}, RAVI3, 1).code === "FORBIDDEN");
check("sku counter hidden from app settings", !("sku_seq" in call("bootstrap", {}, T, 1).data.settings));

// ---- reset test data (keep setup) on a fresh env ----
const envR = createEnv();
envR.ctx.setupSheets();
const rPwd = /Password: (\S+)/.exec(envR.alerts.pop())[1];
const RT = envR.call("login", { email: "owner@groovy.test", password: rPwd }).data.token;
const rRun = (code) => require("vm").runInContext("resetReqCache_(); " + code, envR.ctx);
const rCat = envR.call("getCatalog", {}, RT).data.categories[0].id;
envR.call("saveSettings", { settings: { business_name: "Groovy Test Shop" } }, RT);
const rProd = envR.call("saveProduct", {
    name: "Reset Oud", brand_name: "Groovy", category_id: rCat, hsn: "3303", gst_rate: 18,
    variants: [{ size_label: "50ml", barcode: "RST001", mrp: 500, sell_price: 400, cost: 200, opening_stock: 5 }],
}, RT).data.id;
const rVid = envR.call("getCatalog", {}, RT).data.variants.find((v) => v.barcode === "RST001").id;
envR.call("generateBarcode", {}, RT);
check("reset: test data created",
    envR.call("stockIn", { lines: [{ variant_id: rVid, qty: 2, unit_cost: 200 }] }, RT).success &&
    envR.call("completeSale", { client_ref: "r-1", lines: [{ variant_id: rVid, qty: 1 }], customer: { phone: "9999988888", name: "Test" },
        payments: [{ method: "cash", amount: 400 }] }, RT).success &&
    envR.call("saveExpense", { title: "Tea", amount: 20, method: "cash" }, RT).success &&
    envR.call("holdBill", { cart: { lines: [{ variant_id: rVid, qty: 1 }] } }, RT).success);
const rVer = envR.call("getCatalog", {}, RT).data.version;
const rBc = String(rRun('setting_("internal_barcode_seq")'));
const rRes = envR.ctx.resetTestData_();
check("reset: day-to-day tabs empty", rRun('RESET_TABS_.filter((n) => n !== "Activity_Logs").every((n) => rows_(n).length === 0)'), rRes);
check("reset: only the reset log entry left", rRun('rows_("Activity_Logs").length === 1 && rows_("Activity_Logs")[0].action === "RESET"'));
check("reset: stock 0", rRun('rows_("Variants").every((v) => v.stock_qty === 0)'));
check("reset: setup kept", rRun(
    'rows_("Products").some((p) => p.id === ' + rProd + ') && rows_("Users").length === 1 && rows_("Branches").length >= 1 && ' +
    'rows_("Categories").length > 1 && setting_("business_name") === "Groovy Test Shop"'));
check("reset: bill counters removed, barcode counter kept",
    rRun('!rows_("Settings").some((s) => /^(inv|cn)_seq_/.test(s.key)) && String(setting_("internal_barcode_seq"))') === rBc);
check("reset: old login rejected", envR.call("getCatalog", {}, RT).code === "AUTH_EXPIRED");
const RT2 = envR.call("login", { email: "owner@groovy.test", password: rPwd }).data.token;
check("reset: catalog version bumped", envR.call("getCatalog", {}, RT2).data.version > rVer);
envR.call("stockIn", { lines: [{ variant_id: rVid, qty: 3, unit_cost: 200 }] }, RT2);
const rstSale = envR.call("completeSale", { client_ref: "r-2", lines: [{ variant_id: rVid, qty: 1 }], payments: [{ method: "cash", amount: 400 }] }, RT2);
check("reset: bill numbers restart", rstSale.success && /\/00001$/.test(rstSale.data.sale.invoice_no), rstSale);
check("reset: stock works after", envR.call("getCatalog", {}, RT2).data.variants.find((v) => v.id === rVid).stock_qty === 2);

// ---- an unchanged catalogue is not sent again (the whole payload is the app's biggest download) ----
const cv = envR.call("getCatalog", {}, RT2).data;
check("catalogue reply says which branch its stock is for", cv.branch_id !== undefined, cv.branch_id);
const same = envR.call("getCatalog", { catalog_version: cv.version, catalog_branch: cv.branch_id }, RT2).data;
check("same version + branch: payload skipped", same.unchanged === true && !same.variants && !same.products && same.version === cv.version, same);
const older = envR.call("getCatalog", { catalog_version: cv.version - 1, catalog_branch: cv.branch_id }, RT2).data;
check("older version: full payload", !older.unchanged && Array.isArray(older.variants) && older.variants.length > 0);
check("no version sent (an older app): full payload", !envR.call("getCatalog", {}, RT2).data.unchanged);
// stock is per branch, so the same version at a different branch must still send the figures
const otherBranch = envR.call("getCatalog", { catalog_version: cv.version, catalog_branch: cv.branch_id + 99 }, RT2).data;
check("same version, different branch: full payload", !otherBranch.unchanged && Array.isArray(otherBranch.variants));
// a sale moves stock but not the catalogue: the big payload is NOT sent again, and the new figure
// arrives as a small stock update instead
const beforeStock = envR.call("getStock", {}, RT2, 1).data;
envR.call("completeSale", { client_ref: "r-4", lines: [{ variant_id: rVid, qty: 1 }], payments: [{ method: "cash", amount: 400 }] }, RT2, 1);
const afterSale = envR.call("getCatalog", { catalog_version: cv.version, catalog_branch: cv.branch_id }, RT2).data;
check("after a sale the catalogue is not sent again", afterSale.unchanged === true && afterSale.version === cv.version, afterSale.version);
const afterStock = envR.call("getStock", { since: beforeStock.at }, RT2, 1).data;
check("after a sale the stock update carries the new figure",
    afterStock.stock_version > beforeStock.stock_version && afterStock.changed[rVid] === cv.variants.find((v) => v.id === rVid).stock_qty - 1,
    { changed: afterStock.changed, was: cv.variants.find((v) => v.id === rVid).stock_qty });
// the stock update is the whole current map (no movement history is read), and it is exactly the
// catalogue's stock — every variant, this branch and per branch
const catNow = envR.call("getCatalog", {}, RT2, 1).data;
check("the stock update is the whole current map", afterStock.full === true, afterStock.full);
check("...and matches the catalogue for every variant", catNow.variants.every((v) =>
    (afterStock.changed[v.id] || 0) === v.stock_qty && JSON.stringify(afterStock.by_branch[v.id] || {}) === JSON.stringify(v.stock_by_branch)),
    catNow.variants.filter((v) => (afterStock.changed[v.id] || 0) !== v.stock_qty).map((v) => [v.id, afterStock.changed[v.id], v.stock_qty]));
// with no starting point, the whole map comes back and says so
const wholeMap = envR.call("getStock", {}, RT2, 1).data;
check("a device with no starting point gets the whole stock map", wholeMap.full === true && Object.keys(wholeMap.changed).length > 0, Object.keys(wholeMap.changed).length);
// a catalogue edit still does move the version, and the payload comes again
const gateBrand = envR.call("saveBrand", { name: "Gate Test Brand" }, RT2, 1);
const afterEdit = envR.call("getCatalog", { catalog_version: cv.version, catalog_branch: cv.branch_id }, RT2, 1).data;
check("editing the catalogue does send it again", gateBrand.success && !afterEdit.unchanged && afterEdit.version > cv.version, { brand: gateBrand.message, version: afterEdit.version, was: cv.version });
// bootstrap carries the same gate, since that is what the app calls on open
const bootGate = envR.call("bootstrap", { catalog_version: afterEdit.version, catalog_branch: afterEdit.branch_id }, RT2, 1).data;
check("bootstrap skips an unchanged catalogue too", bootGate.catalog.unchanged === true && !bootGate.catalog.variants && !!bootGate.settings && !!bootGate.user, bootGate.catalog);

// cost price is manager-only, so a role change makes a cached catalogue the wrong shape for that
// person — the version must move, or the gate above would keep handing them a cost-less copy
const crewRes = ok(envR.call("saveUser", { name: "Crew", email: "crew@x.in", role: "salesperson", password: "shop-pass-9" }, RT2), "add a salesperson");
const crewId = crewRes.id;
const crewToken = () => envR.call("login", { email: "crew@x.in", password: "shop-pass-9" }).data.token;
const CREW = crewToken();
const crewCat = envR.call("getCatalog", {}, CREW, 1).data;
check("a salesperson's catalogue has no cost price", crewCat.variants.every((v) => v.avg_cost === undefined), Object.keys(crewCat.variants[0]));
check("a manager's catalogue has cost price", envR.call("getCatalog", {}, RT2).data.variants.some((v) => "avg_cost" in v));
const verBefore = envR.call("getCatalog", {}, RT2).data.version;
ok(envR.call("saveUser", { id: crewId, name: "Crew Renamed", email: "crew@x.in", role: "salesperson" }, RT2), "edit name only");
check("editing a name does not make every phone refetch", envR.call("getCatalog", {}, RT2).data.version === verBefore);
ok(envR.call("saveUser", { id: crewId, name: "Crew Renamed", email: "crew@x.in", role: "manager" }, RT2), "promote to manager");
const verAfter = envR.call("getCatalog", {}, RT2).data.version;
check("a role change moves the version", verAfter > verBefore, { verBefore, verAfter });
const CREW2 = crewToken();
const crewAgain = envR.call("getCatalog", { catalog_version: crewCat.version, catalog_branch: crewCat.branch_id }, CREW2, 1).data;
check("the promoted salesperson gets a full catalogue, with cost price",
    !crewAgain.unchanged && crewAgain.variants.some((v) => "avg_cost" in v), crewAgain.unchanged);

// ---- log everyone out: ends logins and touches nothing else ----
const beforeOut = {
    version: envR.call("getCatalog", {}, RT2).data.version,
    variants: rRun('rows_("Variants").map((v) => v.id + ":" + v.stock_qty).join(",")'),
    sales: rRun('rows_("Sales").length'),
    products: rRun('rows_("Products").length'),
};
const ended = envR.ctx.logoutEveryone_();
check("logout all: sessions ended", ended >= 1 && rRun('rows_("Sessions").length === 0'), ended);
check("logout all: old token rejected", envR.call("getCatalog", {}, RT2).code === "AUTH_EXPIRED");
const RT3 = envR.call("login", { email: "owner@groovy.test", password: rPwd }).data.token;
check("logout all: nothing else moved",
    envR.call("getCatalog", {}, RT3).data.version === beforeOut.version &&
    rRun('rows_("Variants").map((v) => v.id + ":" + v.stock_qty).join(",")') === beforeOut.variants &&
    rRun('rows_("Sales").length') === beforeOut.sales && rRun('rows_("Products").length') === beforeOut.products, beforeOut);
check("logout all: app works after logging in again",
    envR.call("completeSale", { client_ref: "r-3", lines: [{ variant_id: rVid, qty: 1 }], payments: [{ method: "cash", amount: 400 }] }, RT3).success);

// ---- reset EVERYTHING: the catalogue goes too, the shop setup stays ----
const envA = createEnv();
envA.ctx.setupSheets();
const aPwd = /Password: (\S+)/.exec(envA.alerts.pop())[1];
const AT = envA.call("login", { email: "owner@groovy.test", password: aPwd }).data.token;
const aRun = (code) => require("vm").runInContext("resetReqCache_(); " + code, envA.ctx);
envA.call("saveSettings", { settings: { business_name: "Groovy Erase Test" } }, AT);
const aCat = envA.call("getCatalog", {}, AT).data.categories[0].id;
envA.call("saveProduct", {
    name: "Erase Oud", brand_name: "Groovy", category_id: aCat, hsn: "3303", gst_rate: 18,
    variants: [{ size_label: "50ml", barcode: "ERS001", mrp: 500, sell_price: 400, cost: 200, opening_stock: 5 }],
}, AT);
const aVid = envA.call("getCatalog", {}, AT).data.variants.find((v) => v.barcode === "ERS001").id;
envA.call("generateBarcode", {}, AT);
const aBc = String(aRun('setting_("internal_barcode_seq")'));
check("erase: test data created",
    envA.call("completeSale", { client_ref: "a-1", lines: [{ variant_id: aVid, qty: 1 }], payments: [{ method: "cash", amount: 400 }] }, AT).success &&
    envA.call("saveExpense", { title: "Tea", amount: 20, method: "cash" }, AT).success);
const aVer = envA.call("getCatalog", {}, AT).data.version;
const aRes = envA.ctx.resetAll_();
check("erase: catalogue emptied", aRun('["Variants", "Products", "Brands"].every((n) => rows_(n).length === 0)'), aRes);
check("erase: day-to-day tabs emptied too", aRun('RESET_TABS_.filter((n) => n !== "Activity_Logs").every((n) => rows_(n).length === 0)'));
check("erase: standard categories restored, not left empty",
    aRun("rows_(\"Categories\").length") === require("vm").runInContext("DEFAULT_CATEGORIES.length", envA.ctx), aRun('rows_("Categories").length'));
check("erase: staff, branches and settings kept",
    aRun('rows_("Users").length === 1 && rows_("Branches").length >= 1 && setting_("business_name") === "Groovy Erase Test"'));
check("erase: barcode counter kept, so printed labels stay unique", aRun('String(setting_("internal_barcode_seq"))') === aBc);
check("erase: old login rejected", envA.call("getCatalog", {}, AT).code === "AUTH_EXPIRED");
const AT2 = envA.call("login", { email: "owner@groovy.test", password: aPwd }).data.token;
check("erase: catalog version bumped", envA.call("getCatalog", {}, AT2).data.version > aVer);
// the shop can be built again from nothing
const aProd2 = envA.call("saveProduct", {
    name: "Fresh Start", brand_name: "New Brand", category_id: envA.call("getCatalog", {}, AT2).data.categories[0].id, gst_rate: 18,
    variants: [{ size_label: "30ml", sell_price: 300, mrp: 300, opening_stock: 4 }],
}, AT2, 1);
check("erase: a product can be added again", aProd2.success, aProd2);
const aVid2 = envA.call("getCatalog", {}, AT2).data.variants[0].id;
const aSale = envA.call("completeSale", { client_ref: "a-2", lines: [{ variant_id: aVid2, qty: 1 }], payments: [{ method: "cash", amount: 300 }] }, AT2, 1);
check("erase: bill numbers restart at 00001", aSale.success && /\/00001$/.test(aSale.data.sale.invoice_no), aSale);

// ---- demo seed on a fresh env ----
const env2 = createEnv();
env2.ctx.setupSheets();
env2.ctx.seedDemo();
const demoMsg = env2.alerts.pop();
check("demo seeded", /Demo data loaded/.test(demoMsg), demoMsg);
const bills = /(\d+) bills/.exec(demoMsg)[1];
const salesRows = env2.ctx.rows_("Sales").length;
check("demo sales saved", salesRows > 20, { salesRows, bills });

// ---- reading less of the sheet: block and tail reads must return exactly what a full read would ----
// (own env, so the row order can be meddled with safely)
const wrenvR2 = createEnv();
wrenvR2.ctx.setupSheets();
const wrrPwd = /Password: (\S+)/.exec(wrenvR2.alerts.pop())[1];
const wrRT = wrenvR2.call("login", { email: "owner@groovy.test", password: wrrPwd }).data.token;
const wrrCat = wrenvR2.call("bootstrap", {}, wrRT).data.catalog.categories[0].id;
wrenvR2.call("saveProduct", {
    name: "Window Tester", category_id: wrrCat, gst_rate: 18,
    variants: [{ size_label: "10ml", mrp: 100, sell_price: 100, cost: 40, opening_stock: 500, barcode: "WIN0001" }],
}, wrRT);
const wrrVid = wrenvR2.call("getCatalog", {}, wrRT).data.variants.find((v) => v.barcode === "WIN0001").id;
const wrrOwner = wrenvR2.ctx.findBy_("Users", "email", "owner@groovy.test");
const wrrBill = (ref, at) =>
    wrenvR2.ctx.apiCompleteSale_(
        { client_ref: ref, lines: [{ variant_id: wrrVid, qty: 1 }], payments: [{ method: "cash", amount: 100 }], _at: at },
        { user: wrrOwner, token: "", branch_id: 1 },
    ).data.sale;
// three days of bills, then one written out of order (an older date appended last, as an import would)
wrrBill("w-1", "2026-03-01 09:00:00");
const wrrMid = wrrBill("w-2", "2026-03-02 23:59:59");
const wrrLast = wrrBill("w-3", "2026-03-03 00:00:00");
const wrrOld = wrrBill("w-4", "2026-03-02 08:00:00");
const wrrList = (from, to) => wrenvR2.call("listSales", { from, to }, wrRT).data.sales.map((s) => s.invoice_no);
check("window read: one day, both ends of the clock", wrrList("2026-03-02", "2026-03-02").length === 2, wrrList("2026-03-02", "2026-03-02"));
check("window read: a row written out of order is still found", wrrList("2026-03-02", "2026-03-02").indexOf(wrrOld.invoice_no) >= 0, wrrOld.invoice_no);
check("window read: a date with nothing on it", wrrList("2026-02-01", "2026-02-01").length === 0);
check("window read: the whole range matches a full scan", wrrList("2026-03-01", "2026-03-03").length === 4, wrrList("2026-03-01", "2026-03-03"));
check("window read: boundaries are inclusive", wrrList("2026-03-03", "2026-03-03")[0] === wrrLast.invoice_no, wrrList("2026-03-03", "2026-03-03"));
// one bill's detail must carry only its own lines
const wrrDetail = wrenvR2.call("getSale", { id: wrrMid.id }, wrRT).data;
check("block read: a bill's lines are its own", wrrDetail.items.length === 1 && wrrDetail.items.every((i) => i.sale_id === wrrMid.id), wrrDetail.items);
check("block read: a bill's payments are its own", wrrDetail.payments.length > 0 && wrrDetail.payments.every((x) => x.sale_id === wrrMid.id), wrrDetail.payments);
// a day close over out-of-order rows still totals every bill of that day
const wrrDc = wrenvR2.call("report", { type: "day_close", date: "2026-03-02" }, wrRT).data;
check("day close covers out-of-order rows", wrrDc.bills === 2 && Math.abs(wrrDc.sales - 200) < 0.01, { bills: wrrDc.bills, sales: wrrDc.sales });
// the newest log lines, in order, however many there are
for (let i = 0; i < 40; i++) wrenvR2.ctx.log_({ user: { id: 1, name: "Owner" } }, "TEST", "Bench", i, "line " + i);
const wrrLogs = wrenvR2.call("listLogs", { limit: 10 }, wrRT).data;
check("tail read: newest logs first", wrrLogs.length === 10 && wrrLogs[0].details === "line 39" && wrrLogs[9].details === "line 30", wrrLogs.map((l) => l.details));
check("tail read: a search still looks past the newest rows", wrenvR2.call("listLogs", { q: "line 3", limit: 300 }, wrRT).data.length >= 11);
// a product whose last movement is older than the tail window is still found (the fallback path)
for (let i = 0; i < 60; i++)
    wrenvR2.ctx.appendRows_("Stock_Movements", [{
        id: wrenvR2.ctx.nextId_("Stock_Movements"), variant_id: 9999, type: "adjust", qty: 1, unit_cost: 0, balance: i,
        ref_type: "test", ref_id: String(i), note: "filler", user_id: 1, at: "2026-03-04 10:00:00", branch_id: 1,
    }]);
const wrrMoves = wrenvR2.call("movements", { variant_id: wrrVid, limit: 50 }, wrRT).data;
check("tail read: an older product's history is still found", wrrMoves.length > 0 && wrrMoves.every((m) => m.variant_id === wrrVid), wrrMoves.length);
// one customer's bills, found without reading every bill
const wrrCust = wrenvR2.call("saveCustomer", { name: "Window Cust", phone: "9876500123" }, wrRT).data;
wrwrrBill2 = wrenvR2.ctx.apiCompleteSale_(
    { client_ref: "w-5", lines: [{ variant_id: wrrVid, qty: 1 }], payments: [{ method: "cash", amount: 100 }], customer: { phone: "9876500123" } },
    { user: wrrOwner, token: "", branch_id: 1 },
).data.sale;
const rHist = wrenvR2.call("customerHistory", { id: wrrCust.id }, wrRT).data;
check("block read: a customer's own bills", rHist.sales.length === 1 && rHist.sales[0].invoice_no === wrwrrBill2.invoice_no, rHist.sales);

// ---- the kept copy of the catalogue must never be the stale one ----
const ccPrice = () => envR2c.call("getCatalog", {}, CCT).data.variants.find((v) => v.barcode === "CC0001").sell_price;
const envR2c = createEnv();
envR2c.ctx.setupSheets();
const ccPwd = /Password: (\S+)/.exec(envR2c.alerts.pop())[1];
const CCT = envR2c.call("login", { email: "owner@groovy.test", password: ccPwd }).data.token;
const ccCat = envR2c.call("bootstrap", {}, CCT).data.catalog.categories[0].id;
const ccProd = envR2c.call("saveProduct", {
    name: "Cache Tester", category_id: ccCat, gst_rate: 18,
    variants: [{ size_label: "20ml", mrp: 500, sell_price: 400, cost: 100, opening_stock: 10, barcode: "CC0001" }],
}, CCT).data;
check("catalogue: first read", ccPrice() === 400, ccPrice());
check("catalogue: second read is the same", ccPrice() === 400, ccPrice());
// a price change must show up at once, cache or no cache
const ccVar = envR2c.call("getCatalog", {}, CCT).data.variants.find((v) => v.barcode === "CC0001");
envR2c.call("saveProduct", {
    id: ccProd.id, name: "Cache Tester", category_id: ccCat, gst_rate: 18,
    variants: [{ id: ccVar.id, size_label: "20ml", mrp: 500, sell_price: 450, barcode: "CC0001" }],
}, CCT);
check("catalogue: a price change is picked up immediately", ccPrice() === 450, ccPrice());
// a name change too, and the product count stays right
envR2c.call("saveProduct", {
    id: ccProd.id, name: "Cache Tester Renamed", category_id: ccCat, gst_rate: 18,
    variants: [{ id: ccVar.id, size_label: "20ml", mrp: 500, sell_price: 450, barcode: "CC0001" }],
}, CCT);
const ccAfter = envR2c.call("getCatalog", {}, CCT).data;
check("catalogue: a rename is picked up immediately", ccAfter.products.some((p) => p.name === "Cache Tester Renamed"), ccAfter.products.map((p) => p.name));
check("catalogue: nothing is duplicated or lost", ccAfter.variants.filter((v) => v.barcode === "CC0001").length === 1, ccAfter.variants.length);
// stock is never taken from the kept copy: selling one must show one fewer straight away
const ccOwner = envR2c.ctx.findBy_("Users", "email", "owner@groovy.test");
envR2c.ctx.apiCompleteSale_(
    { client_ref: "cc-1", lines: [{ variant_id: ccVar.id, qty: 1 }], payments: [{ method: "cash", amount: 450 }] },
    { user: ccOwner, token: "", branch_id: 1 },
);
check("catalogue: stock is current even when the rest is kept", envR2c.call("getCatalog", {}, CCT).data.variants.find((v) => v.barcode === "CC0001").stock_qty === 9,
    envR2c.call("getCatalog", {}, CCT).data.variants.find((v) => v.barcode === "CC0001").stock_qty);
// a salesperson still never sees cost prices, even though the kept copy holds them
envR2c.call("saveUser", { name: "Cache Salesman", email: "cs@x.in", role: "salesperson", password: "shop-pass-9" }, CCT);
const CST = envR2c.call("login", { email: "cs@x.in", password: "shop-pass-9" }).data.token;
check("catalogue: cost stays hidden from a salesperson", envR2c.call("getCatalog", {}, CST).data.variants.every((v) => v.avg_cost === undefined));

// ---- the role was renamed from "salesman" to "salesperson": nobody may be locked out by it ----
const rnEnv = createEnv();
rnEnv.ctx.setupSheets();
const rnPwd = /Password: (\S+)/.exec(rnEnv.alerts.pop())[1];
const RNT = rnEnv.call("login", { email: "owner@groovy.test", password: rnPwd }).data.token;
const rnCat = rnEnv.call("bootstrap", {}, RNT).data.catalog.categories[0].id;
rnEnv.call("saveProduct", {
    name: "Role Tester", category_id: rnCat, gst_rate: 18,
    variants: [{ size_label: "5ml", mrp: 100, sell_price: 100, cost: 40, opening_stock: 50, barcode: "ROLE001" }],
}, RNT);
const rnVid = rnEnv.call("getCatalog", {}, RNT).data.variants.find((v) => v.barcode === "ROLE001").id;

// a staff row still stored the old way — exactly what every existing shop has until the sweep runs
rnEnv.call("saveUser", { name: "Old Row", email: "oldrow@x.in", role: "salesperson", password: "shop-pass-5" }, RNT);
const rnOld = rnEnv.ctx.findBy_("Users", "email", "oldrow@x.in");
rnOld.role = "salesman";
rnEnv.ctx.updateRows_("Users", [rnOld]);
const rnOldLogin = rnEnv.call("login", { email: "oldrow@x.in", password: "shop-pass-5" });
check("old role name: can still log in", rnOldLogin.success, rnOldLogin.message);
const OLDT = rnOldLogin.data.token;
check("old role name: is reported as salesperson", rnOldLogin.data.user.role === "salesperson", rnOldLogin.data.user.role);
check("old role name: can still sell", rnEnv.call("completeSale", {
    client_ref: "rn-1", lines: [{ variant_id: rnVid, qty: 1 }], payments: [{ method: "cash", amount: 100 }],
}, OLDT).success);
check("old role name: still kept out of staff", rnEnv.call("listUsers", {}, OLDT).code === "FORBIDDEN");
check("old role name: still kept out of stock-in", rnEnv.call("stockIn", { lines: [{ variant_id: rnVid, qty: 1 }] }, OLDT).code === "FORBIDDEN");
check("old role name: still sees only their own bills", rnEnv.call("listSales", {}, OLDT).data.sales.every((s) => s.salesman_name === "Old Row"));
check("old role name: cost price still hidden", rnEnv.call("getCatalog", {}, OLDT).data.variants.every((v) => v.avg_cost === undefined));

// an app that has not updated yet still sends the old word when saving staff
const rnLegacySave = rnEnv.call("saveUser", { name: "Legacy App", email: "legacy@x.in", role: "salesman", password: "shop-pass-6" }, RNT);
check("an app sending the old role name still saves", rnLegacySave.success, rnLegacySave.message);
check("...and it is stored under the new name", rnEnv.ctx.findBy_("Users", "email", "legacy@x.in").role === "salesperson",
    rnEnv.ctx.findBy_("Users", "email", "legacy@x.in").role);

// the one-time sweep rewrites what is left, once
check("rows still holding the old name are swept", rnEnv.ctx.migrateRoleNames_() === 1);
check("every staff row now reads salesperson", rnEnv.ctx.rows_("Users").every((u) => u.role !== "salesman"),
    rnEnv.ctx.rows_("Users").map((u) => u.role));
check("a second sweep finds nothing left to do", rnEnv.ctx.migrateRoleNames_() === 0);
check("the swept account still works", rnEnv.call("listSales", {}, OLDT).success);

// the owner and managers are untouched by any of this
rnEnv.call("saveUser", { name: "Mgr", email: "mgr-rn@x.in", role: "manager", password: "shop-pass-7" }, RNT);
const MGRT = rnEnv.call("login", { email: "mgr-rn@x.in", password: "shop-pass-7" }).data.token;
check("a manager still has manager rights", rnEnv.call("stockIn", { lines: [{ variant_id: rnVid, qty: 1, unit_cost: 40 }] }, MGRT).success);
check("an unknown role is still rejected", !rnEnv.call("saveUser", { name: "Nope", email: "nope@x.in", role: "wizard", password: "shop-pass-8" }, RNT).success);

// ---- backups: a copy of the sheet and the invoices, in Back_up ----
// (own env: the Drive tree is inspected directly, and bills are backdated into two months)
const bkEnv = createEnv();
const bkDrive = bkEnv.drive;
const bkGp = bkDrive.root.createFolder("Groovy Kiosk");
bkDrive.sheetFile.parent = bkGp; // the sheet lives in the Groovy Kiosk folder, as it does for real
bkEnv.ctx.setupSheets();
const bkPwd = /Password: (\S+)/.exec(bkEnv.alerts.pop())[1];
const BKT = bkEnv.call("login", { email: "owner@groovy.test", password: bkPwd }).data.token;
const bkCat = bkEnv.call("bootstrap", {}, BKT).data.catalog.categories[0].id;
bkEnv.call("saveProduct", {
    name: "Backup Tester", category_id: bkCat, gst_rate: 18,
    variants: [{ size_label: "5ml", mrp: 100, sell_price: 100, cost: 40, opening_stock: 500, barcode: "BK0001" }],
}, BKT);
const bkVid = bkEnv.call("getCatalog", {}, BKT).data.variants.find((v) => v.barcode === "BK0001").id;
const bkOwner = bkEnv.ctx.findBy_("Users", "email", "owner@groovy.test");
const bkBill = (ref, at) =>
    bkEnv.ctx.apiCompleteSale_(
        { client_ref: ref, lines: [{ variant_id: bkVid, qty: 1 }], payments: [{ method: "cash", amount: 100 }], _at: at },
        { user: bkOwner, token: "", branch_id: 1 },
    ).data.sale;
// two bills in August, one in September
bkBill("bk-1", "2026-08-10 10:00:00");
bkBill("bk-2", "2026-08-20 10:00:00");
bkBill("bk-3", "2026-09-05 10:00:00");
bkEnv.ctx.savePendingInvoicePdfs(); // files them under Sales_Invoices/FY 2026-27/08 and /09

const bkFolder = (parent, name) => { const it = parent.getFoldersByName(name); return it.hasNext() ? it.next() : null; };
const bkRoot = () => bkFolder(bkGp, "Back_up");
const bkPdfs = (folder) => {
    // every pdf anywhere under this folder
    const out = [];
    const walk = (f) => {
        const files = f.getFiles();
        while (files.hasNext()) { const x = files.next(); if (!x.trashed && /\.pdf$/.test(x.getName())) out.push(x); }
        const subs = f.getFolders();
        while (subs.hasNext()) walk(subs.next());
    };
    walk(folder);
    return out;
};
const bkPath = (f) => { const p = []; let x = f.parent; while (x) { p.unshift(x.name); x = x.parent; } return p.join("/"); };
const bkNamed = (folder, name) => { const it = folder.getFilesByName(name); return it.hasNext() ? it.next() : null; };

// the monthly job, run as if it were 1 September: it must cover August only
bkEnv.ctx.todayStr_ = undefined; // (todayStr_ is read through the vm context below)
require("vm").runInContext('todayStr_ = function () { return "2026-09-01"; };', bkEnv.ctx);
const bkMonthly = bkEnv.ctx.monthlyBackup();
check("monthly backup: folder is named for the month it covers", !!bkFolder(bkRoot(), "2026-08"), bkRoot() ? "no 2026-08" : "no Back_up");
const bkAug = bkFolder(bkRoot(), "2026-08");
check("monthly backup: the sheet is copied", !!bkNamed(bkAug, "Groovy Kiosk Data 2026-08"), bkAug.getFiles().hasNext());
check("monthly backup: August's invoices, and only those", bkPdfs(bkAug).length === 2, bkPdfs(bkAug).map((f) => f.getName()));
check("monthly backup: filed the way they are stored", /Back_up\/2026-08\/Sales_Invoices\/FY 2026-27\/08\//.test(bkPath(bkPdfs(bkAug)[0])), bkPath(bkPdfs(bkAug)[0]));
check("monthly backup: says it finished", !!bkNamed(bkAug, "BACKUP COMPLETE.txt") && !bkNamed(bkAug, "BACKUP IN PROGRESS.txt"));
check("monthly backup: reports what it did", bkMonthly.invoices === 2 && bkMonthly.sheet === true && bkMonthly.finished === true, bkMonthly);

// running it again must not copy anything a second time
const bkAgain = bkEnv.ctx.monthlyBackup();
check("monthly backup again: nothing is copied twice", bkAgain.invoices === 0 && bkAgain.sheet === false, bkAgain);
check("monthly backup again: still one copy of each file", bkPdfs(bkAug).length === 2, bkPdfs(bkAug).length);
check("monthly backup again: one folder, not two", bkRoot().getFolders().hasNext(), true);

// a manual backup of everything, twice in the same day → two folders side by side
require("vm").runInContext('backupStamp_ = function () { return "2026-09-25 09-15"; };', bkEnv.ctx);
require("vm").runInContext('SpreadsheetApp.getUi = function () { return { alert: function () { return "YES"; }, Button: { YES: "YES", NO: "NO", CANCEL: "CANCEL" }, ButtonSet: { YES_NO_CANCEL: 1 } }; };', bkEnv.ctx);
bkEnv.ctx.backupNow();
const bkManual = bkFolder(bkRoot(), "2026-09-25 09-15");
check("manual backup: a folder stamped with the time", !!bkManual);
check("manual backup: every invoice, both months", bkPdfs(bkManual).length === 3, bkPdfs(bkManual).map((f) => f.getName()));
check("manual backup: the sheet too", !!bkNamed(bkManual, "Groovy Kiosk Data 2026-09-25 09-15"));
check("manual backup: says it finished", !!bkNamed(bkManual, "BACKUP COMPLETE.txt"));
require("vm").runInContext('backupStamp_ = function () { return "2026-09-25 18-40"; };', bkEnv.ctx);
bkEnv.ctx.backupNow();
check("a second backup the same day sits beside the first", !!bkFolder(bkRoot(), "2026-09-25 18-40") && !!bkFolder(bkRoot(), "2026-09-25 09-15"));
check("the earlier backup is untouched", bkPdfs(bkFolder(bkRoot(), "2026-09-25 09-15")).length === 3);

// a run that is cut short leaves the marker, and the next one finishes the job
require("vm").runInContext('backupStamp_ = function () { return "2026-09-26 07-00"; };', bkEnv.ctx);
require("vm").runInContext('backupBudget_ = function () { var n = 0; return function () { return n++ < 2; }; };', bkEnv.ctx); // time runs out almost at once
bkEnv.ctx.backupNow();
const bkPart = bkFolder(bkRoot(), "2026-09-26 07-00");
check("interrupted: the folder says it is still running", !!bkNamed(bkPart, "BACKUP IN PROGRESS.txt") && !bkNamed(bkPart, "BACKUP COMPLETE.txt"));
check("interrupted: what is left to do is written down", /Months: /.test(bkNamed(bkPart, "BACKUP IN PROGRESS.txt").getBlob().getDataAsString()),
    bkNamed(bkPart, "BACKUP IN PROGRESS.txt").getBlob().getDataAsString());
check("interrupted: a follow-up run is booked", bkEnv.triggers.filter((t) => t.fn === "resumeBackup").length === 1, bkEnv.triggers.map((t) => t.fn));
const bkPartCount = bkPdfs(bkPart).length;
require("vm").runInContext('backupBudget_ = function () { return function () { return true; }; };', bkEnv.ctx); // time again
bkEnv.ctx.resumeBackup();
check("resumed: the same folder is finished off", !!bkNamed(bkPart, "BACKUP COMPLETE.txt") && !bkNamed(bkPart, "BACKUP IN PROGRESS.txt"));
check("resumed: every invoice is there, none twice", bkPdfs(bkPart).length === 3 && bkPartCount <= 3, { after: bkPdfs(bkPart).length, before: bkPartCount });
check("resumed: the follow-up booking is cleared", bkEnv.triggers.filter((t) => t.fn === "resumeBackup").length === 0);
check("resume with nothing to do is harmless", bkEnv.ctx.resumeBackup() === null);

// the monthly trigger installs itself, and only once
check("the monthly trigger is installed by the timer", bkEnv.triggers.filter((t) => t.fn === "monthlyBackup").length === 1, bkEnv.triggers.map((t) => t.fn));
const bkTrig = bkEnv.triggers.find((t) => t.fn === "monthlyBackup");
check("the monthly trigger runs on the 1st at 6am", bkTrig.monthDay === 1 && bkTrig.hour === 6 && bkTrig.tz === "Asia/Kolkata", bkTrig);
bkEnv.ctx.savePendingInvoicePdfs();
check("the timer does not add a second one", bkEnv.triggers.filter((t) => t.fn === "monthlyBackup").length === 1);

// a failure is emailed and logged
bkEnv.call("saveSettings", { settings: { report_emails: "owner@x.in" } }, BKT);
const bkMailsBefore = bkEnv.mails.length;
require("vm").runInContext('backupRoot_ = function () { throw new Error("Drive is full"); };', bkEnv.ctx);
let bkThrew = false;
try { bkEnv.ctx.monthlyBackup(); } catch (e) { bkThrew = true; }
check("a failed backup is reported, not silent", bkThrew && bkEnv.mails.length === bkMailsBefore + 1, { bkThrew, mails: bkEnv.mails.length - bkMailsBefore });
check("the email says what went wrong", /Drive is full/.test(bkEnv.mails[bkEnv.mails.length - 1].body), bkEnv.mails[bkEnv.mails.length - 1].subject);
check("and it is in the activity log", bkEnv.ctx.rows_("Activity_Logs").some((l) => l.action === "BACKUP_FAILED"),
    bkEnv.ctx.rows_("Activity_Logs").slice(-3).map((l) => l.action));
check("a successful backup is logged too", bkEnv.ctx.rows_("Activity_Logs").some((l) => l.action === "BACKUP"));

// ---- backups: product photos, and running the monthly one by hand ----
const b2Env = createEnv();
const b2Drive = b2Env.drive;
const b2Gp = b2Drive.root.createFolder("Groovy Kiosk");
b2Drive.sheetFile.parent = b2Gp;
// the photo folder sits at the top of Drive, not beside the sheet — that is where uploads go
const b2Images = b2Drive.root.createFolder("GroovyKiosk_Images");
b2Images.createFile({ name: "attar-1.jpg", mime: "image/jpeg", html: "photo one" });
b2Images.createFile({ name: "attar-2.jpg", mime: "image/jpeg", html: "photo two" });
b2Env.ctx.setupSheets();
const b2Pwd = /Password: (\S+)/.exec(b2Env.alerts.pop())[1];
const B2T = b2Env.call("login", { email: "owner@groovy.test", password: b2Pwd }).data.token;
const b2Cat = b2Env.call("bootstrap", {}, B2T).data.catalog.categories[0].id;
b2Env.call("saveProduct", {
    name: "Photo Tester", category_id: b2Cat, gst_rate: 18,
    variants: [{ size_label: "5ml", mrp: 100, sell_price: 100, cost: 40, opening_stock: 500, barcode: "B2-1" }],
}, B2T);
const b2Vid = b2Env.call("getCatalog", {}, B2T).data.variants.find((v) => v.barcode === "B2-1").id;
const b2Owner = b2Env.ctx.findBy_("Users", "email", "owner@groovy.test");
const b2Bill = (ref, at) =>
    b2Env.ctx.apiCompleteSale_(
        { client_ref: ref, lines: [{ variant_id: b2Vid, qty: 1 }], payments: [{ method: "cash", amount: 100 }], _at: at },
        { user: b2Owner, token: "", branch_id: 1 },
    ).data.sale;
b2Bill("b2-1", "2026-08-11 10:00:00");
b2Bill("b2-2", "2026-09-06 10:00:00");
b2Env.ctx.savePendingInvoicePdfs();

const b2Folder = (parent, name) => { const it = parent.getFoldersByName(name); return it.hasNext() ? it.next() : null; };
const b2Root = () => b2Folder(b2Gp, "Back_up");
const b2Named = (folder, name) => { const it = folder.getFilesByName(name); return it.hasNext() ? it.next() : null; };
const b2Count = (folder) => { let n = 0; const f = folder.getFiles(); while (f.hasNext()) { if (!f.next().trashed) n++; } return n; };
const b2Yes = 'SpreadsheetApp.getUi = function () { return { alert: function () { return "YES"; }, Button: { YES: "YES", NO: "NO", CANCEL: "CANCEL" }, ButtonSet: { YES_NO_CANCEL: 1, YES_NO: 2 } }; };';
const b2No = 'SpreadsheetApp.getUi = function () { return { alert: function () { return "NO"; }, Button: { YES: "YES", NO: "NO", CANCEL: "CANCEL" }, ButtonSet: { YES_NO_CANCEL: 1, YES_NO: 2 } }; };';

// a full backup takes the photos too
require("vm").runInContext('backupStamp_ = function () { return "2026-09-25 10-00"; };', b2Env.ctx);
require("vm").runInContext(b2Yes, b2Env.ctx);
b2Env.ctx.backupNow();
const b2Full = b2Folder(b2Root(), "2026-09-25 10-00");
const b2FullImgs = b2Folder(b2Full, "GroovyKiosk_Images");
check("full backup: the product photos come too", !!b2FullImgs && b2Count(b2FullImgs) === 2, b2FullImgs ? b2Count(b2FullImgs) : "no folder");
check("full backup: the photos are counted in the note", /Photo files: 2/.test(b2Named(b2Full, "BACKUP COMPLETE.txt").getBlob().getDataAsString()),
    b2Named(b2Full, "BACKUP COMPLETE.txt").getBlob().getDataAsString());
check("full backup: the invoices are still there", !!b2Folder(b2Full, "Sales_Invoices"));

// a month-only backup leaves the photos alone
require("vm").runInContext('todayStr_ = function () { return "2026-09-25"; };', b2Env.ctx); // "this month" is the bills' month
require("vm").runInContext('backupStamp_ = function () { return "2026-09-25 11-00"; };', b2Env.ctx);
require("vm").runInContext(b2No, b2Env.ctx);
b2Env.ctx.backupNow();
const b2Month = b2Folder(b2Root(), "2026-09-25 11-00");
check("a month's backup does not copy the photos", !b2Folder(b2Month, "GroovyKiosk_Images"));
check("a month's backup still copies that month's invoices", !!b2Folder(b2Month, "Sales_Invoices"));

// a full backup that runs out of time during the photos must not say COMPLETE
require("vm").runInContext('backupStamp_ = function () { return "2026-09-25 12-00"; };', b2Env.ctx);
require("vm").runInContext(b2Yes, b2Env.ctx);
require("vm").runInContext('backupBudget_ = function () { var n = 0; return function () { return n++ < 6; }; };', b2Env.ctx);
b2Env.ctx.backupNow();
const b2Cut = b2Folder(b2Root(), "2026-09-25 12-00");
const b2Busy = b2Named(b2Cut, "BACKUP IN PROGRESS.txt");
check("cut short during the photos: not marked finished", !!b2Busy && !b2Named(b2Cut, "BACKUP COMPLETE.txt"), b2Busy ? "busy" : "no marker");
check("cut short during the photos: the note remembers to do them", /Images: yes/.test(b2Busy.getBlob().getDataAsString()), b2Busy.getBlob().getDataAsString());
require("vm").runInContext('backupBudget_ = function () { return function () { return true; }; };', b2Env.ctx);
b2Env.ctx.resumeBackup();
check("resumed: the photos are finished off", b2Count(b2Folder(b2Cut, "GroovyKiosk_Images")) === 2, b2Count(b2Folder(b2Cut, "GroovyKiosk_Images") || b2Cut));
check("resumed: only then is it COMPLETE", !!b2Named(b2Cut, "BACKUP COMPLETE.txt") && !b2Named(b2Cut, "BACKUP IN PROGRESS.txt"));

// "Back up last month" from the menu does what the 1st-of-the-month job does
require("vm").runInContext('todayStr_ = function () { return "2026-09-20"; };', b2Env.ctx);
require("vm").runInContext(b2Yes, b2Env.ctx);
b2Env.ctx.backupLastMonth();
const b2Aug = b2Folder(b2Root(), "2026-08");
check("back up last month: the folder is named for August", !!b2Aug);
check("back up last month: August's invoice, and the sheet", !!b2Folder(b2Aug, "Sales_Invoices") && !!b2Named(b2Aug, "Groovy Kiosk Data 2026-08"));
check("back up last month: no photos in the monthly one", !b2Folder(b2Aug, "GroovyKiosk_Images"));
check("back up last month: says it finished", !!b2Named(b2Aug, "BACKUP COMPLETE.txt"));
const b2AugFiles = b2Count(b2Aug);
b2Env.ctx.backupLastMonth();
check("back up last month again: nothing is copied twice", b2Count(b2Aug) === b2AugFiles, { before: b2AugFiles, after: b2Count(b2Aug) });
require("vm").runInContext(b2No, b2Env.ctx);
b2Env.ctx.backupLastMonth();
check("back up last month: saying no changes nothing", /Nothing was changed/.test(b2Env.alerts[b2Env.alerts.length - 1]), b2Env.alerts[b2Env.alerts.length - 1]);

// a shop with no photos at all is fine
const b2NoImg = createEnv();
b2NoImg.drive.sheetFile.parent = b2NoImg.drive.root.createFolder("Groovy Kiosk");
b2NoImg.ctx.setupSheets();
b2NoImg.alerts.pop();
require("vm").runInContext('backupStamp_ = function () { return "2026-09-25 13-00"; };', b2NoImg.ctx);
require("vm").runInContext(b2Yes, b2NoImg.ctx);
b2NoImg.ctx.backupNow();
const b2Empty = (() => { const it = b2NoImg.drive.root.getFolders(); while (it.hasNext()) { const f = it.next(); if (f.getName() === "Groovy Kiosk") { const b = f.getFoldersByName("Back_up"); if (b.hasNext()) return b.next().getFoldersByName("2026-09-25 13-00").next(); } } return null; })();
check("a shop with no photos backs up without complaint", !!b2Empty && !!b2Named(b2Empty, "BACKUP COMPLETE.txt"));

// ---- the app used to be Groovy POS: its photo folder is renamed where it sits, never made twice ----
const nmEnv = createEnv();
const nmDrive = nmEnv.drive;
const nmHome = nmDrive.root.createFolder("Groovy Kiosk");
nmDrive.sheetFile.parent = nmHome;
const nmOld = nmDrive.root.createFolder("GroovyPOS_Images");
nmOld.createFile({ name: "attar-1.jpg", mime: "image/jpeg", html: "photo one" });
// a full backup made before the rename holds a copy under the old name — that one is history
const nmCopy = nmHome.createFolder("Back_up").createFolder("2026-09-25 10-00").createFolder("GroovyPOS_Images");
nmCopy.createFile({ name: "attar-1.jpg", mime: "image/jpeg", html: "photo one" });
const nmId = nmOld.getId();
nmEnv.ctx.setupSheets();
const nmPwd = /Password: (\S+)/.exec(nmEnv.alerts.pop())[1];
check("renamed app: Setup renames the old photo folder, same id, same photos",
    nmOld.getName() === "GroovyKiosk_Images" && nmOld.getId() === nmId && nmOld.parent === nmDrive.root && b2Count(nmOld) === 1, nmOld.getName());
check("renamed app: the copy inside a backup keeps its old name", nmCopy.getName() === "GroovyPOS_Images" && b2Count(nmCopy) === 1, nmCopy.getName());
const NMT = nmEnv.call("login", { email: "owner@groovy.test", password: nmPwd }).data.token;
ok(nmEnv.call("uploadImage", { data: "cGhvdG8=", mime: "image/jpeg", name: "attar-2.jpg" }, NMT), "upload a photo after the rename");
check("renamed app: a new photo lands in that same folder", b2Count(nmOld) === 2, b2Count(nmOld));
const nmFolders = (name) => { let n = 0; const it = nmDrive.api.getFoldersByName(name); while (it.hasNext()) { it.next(); n++; } return n; };
check("renamed app: no second photo folder is made", nmFolders("GroovyKiosk_Images") === 1 && nmFolders("GroovyPOS_Images") === 1,
    { now: nmFolders("GroovyKiosk_Images"), old: nmFolders("GroovyPOS_Images") });
// with no Setup run yet, the first upload does the same
const nm2Env = createEnv();
nm2Env.ctx.setupSheets();
const nm2Pwd = /Password: (\S+)/.exec(nm2Env.alerts.pop())[1];
const nm2Old = nm2Env.drive.root.createFolder("GroovyPOS_Images");
nm2Old.createFile({ name: "attar-1.jpg", mime: "image/jpeg", html: "photo one" });
const NM2T = nm2Env.call("login", { email: "owner@groovy.test", password: nm2Pwd }).data.token;
ok(nm2Env.call("uploadImage", { data: "cGhvdG8=", mime: "image/jpeg", name: "attar-2.jpg" }, NM2T), "upload before Setup has run");
check("renamed app: an upload renames the old folder too", nm2Old.getName() === "GroovyKiosk_Images" && b2Count(nm2Old) === 2, { name: nm2Old.getName(), files: b2Count(nm2Old) });
// the owner had filed the folder beside the Sheet, where a backup's copy of it is met first
const nm3Env = createEnv();
const nm3Drive = nm3Env.drive;
const nm3Home = nm3Drive.root.createFolder("Groovy Kiosk");
nm3Drive.sheetFile.parent = nm3Home;
const nm3Copy = nm3Home.createFolder("Back_up").createFolder("2026-09-25 10-00").createFolder("GroovyPOS_Images");
nm3Copy.createFile({ name: "attar-1.jpg", mime: "image/jpeg", html: "photo one" });
const nm3Old = nm3Home.createFolder("GroovyPOS_Images");
nm3Old.createFile({ name: "attar-1.jpg", mime: "image/jpeg", html: "photo one" });
nm3Old.createFile({ name: "attar-2.jpg", mime: "image/jpeg", html: "photo two" });
const nm3Id = nm3Old.getId();
nm3Env.ctx.setupSheets();
const nm3Pwd = /Password: (\S+)/.exec(nm3Env.alerts.pop())[1];
check("renamed app: a photo folder filed beside the Sheet is renamed where it is",
    nm3Old.getName() === "GroovyKiosk_Images" && nm3Old.getId() === nm3Id && nm3Old.parent === nm3Home && b2Count(nm3Old) === 2, nm3Old.getName());
check("renamed app: the backup's copy, met first, is not the one renamed", nm3Copy.getName() === "GroovyPOS_Images" && b2Count(nm3Copy) === 1, nm3Copy.getName());
const NM3T = nm3Env.call("login", { email: "owner@groovy.test", password: nm3Pwd }).data.token;
ok(nm3Env.call("uploadImage", { data: "cGhvdG8=", mime: "image/jpeg", name: "attar-3.jpg" }, NM3T), "upload a photo, folder beside the Sheet");
check("renamed app: the new photo joins the others, no folder appears at the top of Drive",
    b2Count(nm3Old) === 3 && !nm3Drive.root.getFoldersByName("GroovyKiosk_Images").hasNext(), b2Count(nm3Old));
// a full backup keeps a copy under the same name: the copy is never taken for the working folder
const nm4Env = createEnv();
const nm4Drive = nm4Env.drive;
const nm4Home = nm4Drive.root.createFolder("Groovy Kiosk");
nm4Drive.sheetFile.parent = nm4Home;
const nm4Copy = nm4Home.createFolder("Back_up").createFolder("2026-10-01 09-00").createFolder("GroovyKiosk_Images");
nm4Copy.createFile({ name: "attar-1.jpg", mime: "image/jpeg", html: "photo one" });
const nm4Live = nm4Drive.root.createFolder("GroovyKiosk_Images");
nm4Live.createFile({ name: "attar-1.jpg", mime: "image/jpeg", html: "photo one" });
nm4Live.createFile({ name: "attar-2.jpg", mime: "image/jpeg", html: "photo two" });
nm4Env.ctx.setupSheets();
const nm4Pwd = /Password: (\S+)/.exec(nm4Env.alerts.pop())[1];
const NM4T = nm4Env.call("login", { email: "owner@groovy.test", password: nm4Pwd }).data.token;
ok(nm4Env.call("uploadImage", { data: "cGhvdG8=", mime: "image/jpeg", name: "attar-3.jpg" }, NM4T), "upload a photo with a backup copy about");
check("a photo is never uploaded into a backup's copy", b2Count(nm4Live) === 3 && b2Count(nm4Copy) === 1, { live: b2Count(nm4Live), copy: b2Count(nm4Copy) });
check("the photo count is the working folder's", nm4Env.ctx.countProductImages_() === 3, nm4Env.ctx.countProductImages_());
// a photo folder in Drive's bin is not the photo folder
const nm5Env = createEnv();
nm5Env.ctx.setupSheets();
const nm5Pwd = /Password: (\S+)/.exec(nm5Env.alerts.pop())[1];
const nm5Binned = nm5Env.drive.root.createFolder("GroovyKiosk_Images");
nm5Binned.createFile({ name: "attar-1.jpg", mime: "image/jpeg", html: "photo one" });
nm5Binned.setTrashed(true);
const NM5T = nm5Env.call("login", { email: "owner@groovy.test", password: nm5Pwd }).data.token;
ok(nm5Env.call("uploadImage", { data: "cGhvdG8=", mime: "image/jpeg", name: "attar-2.jpg" }, NM5T), "upload a photo with the old folder in the bin");
const nm5Fresh = nm5Env.drive.root.getFoldersByName("GroovyKiosk_Images");
check("a binned photo folder is left in the bin, the photo goes to a fresh one",
    b2Count(nm5Binned) === 1 && nm5Fresh.hasNext() && b2Count(nm5Fresh.next()) === 1, b2Count(nm5Binned));

const countLiveImages = (folder) => { let n = 0; const it = folder.getFiles(); while (it.hasNext()) { if (!it.next().trashed) n++; } return n; };
// ---- a reset clears the Drive files of what it deleted, and never touches Back_up ----
const rdEnv = createEnv();
const rdDrive = rdEnv.drive;
const rdGp = rdDrive.root.createFolder("Groovy Kiosk");
rdDrive.sheetFile.parent = rdGp;
const rdImages = rdDrive.root.createFolder("GroovyKiosk_Images");
["a.jpg", "b.jpg"].forEach((n) => rdImages.createFile({ name: n, mime: "image/jpeg", html: "x" }));
rdEnv.ctx.setupSheets();
const rdPwd = /Password: (\S+)/.exec(rdEnv.alerts.pop())[1];
const RDT = rdEnv.call("login", { email: "owner@groovy.test", password: rdPwd }).data.token;
const rdCat = rdEnv.call("bootstrap", {}, RDT).data.catalog.categories[0].id;
rdEnv.call("saveProduct", {
    name: "Reset Drive Tester", category_id: rdCat, gst_rate: 18,
    variants: [{ size_label: "5ml", mrp: 100, sell_price: 100, cost: 40, opening_stock: 50, barcode: "RD1" }],
}, RDT);
const rdVid = rdEnv.call("getCatalog", {}, RDT).data.variants.find((v) => v.barcode === "RD1").id;
const rdOwner = rdEnv.ctx.findBy_("Users", "email", "owner@groovy.test");
["rd-1", "rd-2"].forEach((ref) =>
    rdEnv.ctx.apiCompleteSale_(
        { client_ref: ref, lines: [{ variant_id: rdVid, qty: 1 }], payments: [{ method: "cash", amount: 100 }] },
        { user: rdOwner, token: "", branch_id: 1 },
    ));
rdEnv.ctx.savePendingInvoicePdfs();

const rdYes = 'SpreadsheetApp.getUi = function () { return { alert: function () { return "YES"; }, prompt: function () { return { getSelectedButton: function () { return "OK"; }, getResponseText: function () { return PROMPT_ANSWER; } }; }, Button: { YES: "YES", NO: "NO", OK: "OK", CANCEL: "CANCEL" }, ButtonSet: { YES_NO_CANCEL: 1, YES_NO: 2, OK_CANCEL: 3 } }; };';
const rdLive = (f) => !f.trashed;
const rdPdfsUnder = (folder) => {
    const out = [];
    const walk = (f) => {
        if (f.trashed) return;
        const files = f.getFiles();
        while (files.hasNext()) { const x = files.next(); if (rdLive(x) && /\.pdf$/.test(x.getName())) out.push(x); }
        const subs = f.getFolders();
        while (subs.hasNext()) walk(subs.next());
    };
    walk(folder);
    return out;
};
const rdFolder = (parent, name) => { const it = parent.getFoldersByName(name); return it.hasNext() ? it.next() : null; };

// a full backup first, exactly as you would before wiping anything
require("vm").runInContext(rdYes, rdEnv.ctx);
require("vm").runInContext('backupStamp_ = function () { return "2026-09-25 08-00"; };', rdEnv.ctx);
rdEnv.ctx.backupNow();
const rdBackup = rdFolder(rdFolder(rdGp, "Back_up"), "2026-09-25 08-00");
const rdBackedUpPdfs = rdPdfsUnder(rdBackup).length;
const rdBackedUpPhotos = (() => { const f = rdFolder(rdBackup, "GroovyKiosk_Images"); let n = 0; const it = f.getFiles(); while (it.hasNext()) { if (rdLive(it.next())) n++; } return n; })();
check("before the reset: the backup holds the invoices and photos", rdBackedUpPdfs === 2 && rdBackedUpPhotos === 2, { rdBackedUpPdfs, rdBackedUpPhotos });
check("the warning names the backup it found", /Last finished backup: 2026-09-25 08-00/.test(rdEnv.ctx.backupStatusLine_()), rdEnv.ctx.backupStatusLine_());

// option 3: bills and their PDFs go; products and photos stay
require("vm").runInContext('PROMPT_ANSWER = "RESET";', rdEnv.ctx);
rdEnv.ctx.resetTestData();
const rdInvoiceRoot = rdFolder(rdGp, "Sales_Invoices");
check("reset test data: the invoice PDFs are gone", rdPdfsUnder(rdInvoiceRoot).length === 0, rdPdfsUnder(rdInvoiceRoot).map((f) => f.getName()));
check("reset test data: the Sales_Invoices folder itself stays", !!rdInvoiceRoot && !rdInvoiceRoot.trashed);
check("reset test data: the product photos are kept", countLiveImages(rdImages) === 2, countLiveImages(rdImages));
check("reset test data: products are kept", rdEnv.ctx.rows_("Products").length === 1);
check("reset test data: the backup is untouched", rdPdfsUnder(rdBackup).length === 2 && !rdBackup.trashed, rdPdfsUnder(rdBackup).length);

// a new bill after the reset starts at 00001 again and does not clash with anything
// (a reset zeroes the stock and logs everyone out, so both are put back first)
const RDT2 = rdEnv.call("login", { email: "owner@groovy.test", password: rdPwd }).data.token;
rdEnv.call("adjustStock", { variant_id: rdVid, mode: "set", qty: 10 }, RDT2, 1);
rdEnv.ctx.apiCompleteSale_(
    { client_ref: "rd-3", lines: [{ variant_id: rdVid, qty: 1 }], payments: [{ method: "cash", amount: 100 }] },
    { user: rdEnv.ctx.findBy_("Users", "email", "owner@groovy.test"), token: "", branch_id: 1 });
rdEnv.ctx.savePendingInvoicePdfs();
const rdFresh = rdPdfsUnder(rdFolder(rdGp, "Sales_Invoices"));
check("after the reset: one bill, one PDF, no duplicate name", rdFresh.length === 1 && /00001/.test(rdFresh[0].getName()), rdFresh.map((f) => f.getName()));

// option 4: the photos go too
require("vm").runInContext('PROMPT_ANSWER = "ERASE ALL";', rdEnv.ctx);
rdEnv.ctx.resetAll();
check("reset everything: the photos are gone", countLiveImages(rdImages) === 0, countLiveImages(rdImages));
check("reset everything: the photo folder itself stays, ready for the next upload", !rdImages.trashed);
check("reset everything: the invoice PDFs are gone", rdPdfsUnder(rdFolder(rdGp, "Sales_Invoices")).length === 0);
check("reset everything: products are gone", rdEnv.ctx.rows_("Products").length === 0);
check("reset everything: the backup still has everything", rdPdfsUnder(rdBackup).length === 2 && !rdBackup.trashed, rdPdfsUnder(rdBackup).length);
check("reset everything: the backup's photos are still there too",
    (() => { const f = rdFolder(rdBackup, "GroovyKiosk_Images"); let n = 0; const it = f.getFiles(); while (it.hasNext()) { if (rdLive(it.next())) n++; } return n; })() === 2);
check("reset everything: the Back_up folder is never binned", !rdFolder(rdGp, "Back_up").trashed);

// with no backup at all, the warning says so plainly
const rdNoBk = createEnv();
rdNoBk.drive.sheetFile.parent = rdNoBk.drive.root.createFolder("Groovy Kiosk");
rdNoBk.ctx.setupSheets();
rdNoBk.alerts.pop();
check("with no backup, the warning says so", /no finished backup yet/.test(rdNoBk.ctx.backupStatusLine_()), rdNoBk.ctx.backupStatusLine_());

// ---- "admin" became "owner": every power must survive, for a row still stored the old way ----
const owEnv = createEnv();
owEnv.ctx.setupSheets();
const owPwd = /Password: (\S+)/.exec(owEnv.alerts.pop())[1];
const OWT0 = owEnv.call("login", { email: "owner@groovy.test", password: owPwd }).data.token;
const owCat = owEnv.call("bootstrap", {}, OWT0).data.catalog.categories[0].id;
owEnv.call("saveProduct", {
    name: "Owner Tester", category_id: owCat, gst_rate: 18,
    variants: [{ size_label: "5ml", mrp: 100, sell_price: 100, cost: 40, opening_stock: 50, barcode: "OW1" }],
}, OWT0);
const owVid = owEnv.call("getCatalog", {}, OWT0).data.variants.find((v) => v.barcode === "OW1").id;
owEnv.call("saveUser", { name: "Mgr Owner Test", email: "mgr-ow@x.in", role: "manager", password: "shop-pass-1" }, OWT0);
owEnv.call("saveUser", { name: "Sp Owner Test", email: "sp-ow@x.in", role: "salesperson", password: "shop-pass-2" }, OWT0);
const OWM = owEnv.call("login", { email: "mgr-ow@x.in", password: "shop-pass-1" }).data.token;
const OWS = owEnv.call("login", { email: "sp-ow@x.in", password: "shop-pass-2" }).data.token;

// put the owner's row back to the word it was stored under before this rename
const owRow = owEnv.ctx.findBy_("Users", "email", "owner@groovy.test");
owRow.role = "ad" + "min";
owEnv.ctx.updateRows_("Users", [owRow]);
const owLogin = owEnv.call("login", { email: "owner@groovy.test", password: owPwd });
check("old role name: the owner can still log in", owLogin.success, owLogin.message);
const OWT = owLogin.data.token;
check("old role name: reported as owner", owLogin.data.user.role === "owner", owLogin.data.user.role);
check("old role name: still works at every branch", owLogin.data.user.home_branch_id === 0, owLogin.data.user.home_branch_id);

// every power the owner alone has, with the row still stored the old way
check("owner power: staff", owEnv.call("listUsers", {}, OWT).success);
check("owner power: settings", owEnv.call("saveSettings", { settings: { tagline: "Smell Of Perfection" } }, OWT).success);
check("owner power: activity log", owEnv.call("listLogs", {}, OWT).success);
check("owner power: branches", owEnv.call("listBranches", {}, OWT).success);
check("owner power: add a branch", owEnv.call("saveBranch", { name: "Owner Test Branch", code: "OT" }, OWT).success);
const owTempCat = owEnv.call("saveCategory", { name: "Owner Temp Cat" }, OWT).data.id;
check("owner power: delete a category", owEnv.call("deleteCategory", { id: owTempCat }, OWT).success);
const owMistake = owEnv.call("saveProduct", { name: "Mistake", category_id: owCat, gst_rate: 18, variants: [{ size_label: "1ml", sell_price: 10, mrp: 10 }] }, OWT).data.id;
check("owner power: delete a product", owEnv.call("deleteProduct", { id: owMistake }, OWT).success);
check("owner power: reads across all branches", owEnv.call("dashboard", {}, OWT, 0).success);

// and the others are still kept out of all of it
check("a manager is still refused staff", owEnv.call("listUsers", {}, OWM).code === "FORBIDDEN");
check("a manager is still refused settings", owEnv.call("saveSettings", { settings: { tagline: "x" } }, OWM).code === "FORBIDDEN");
check("a manager is still refused the activity log", owEnv.call("listLogs", {}, OWM).code === "FORBIDDEN");
check("a manager is still refused branches", owEnv.call("listBranches", {}, OWM).code === "FORBIDDEN");
check("a salesperson is still refused staff", owEnv.call("listUsers", {}, OWS).code === "FORBIDDEN");
check("a salesperson is still refused stock-in", owEnv.call("stockIn", { lines: [{ variant_id: owVid, qty: 1 }] }, OWS).code === "FORBIDDEN");
check("a manager still cannot see report emails", owEnv.call("getSettings", {}, OWM).data.report_emails === undefined);
check("the owner can see report emails", owEnv.call("getSettings", {}, OWT).data.report_emails !== undefined);

// the two that would fail without a sound: nobody gets the day close, or the nightly job finds no one
owEnv.call("saveSettings", { settings: { report_emails: "" } }, OWT); // empty list = send to the owner
const owMailsBefore = owEnv.mails.length;
const owMail = owEnv.call("emailDayClose", {}, OWT);
check("day close still reaches the owner when no list is set", owMail.success && owEnv.mails.length === owMailsBefore + 1, owMail.message);
check("...and it is addressed to them", /owner@groovy\.test/.test(owEnv.mails[owEnv.mails.length - 1].to), owEnv.mails[owEnv.mails.length - 1].to);
check("the nightly job can still find an owner to run as", !!owEnv.ctx.rows_("Users").find((u) => owEnv.ctx.roleName_(u.role) === "owner"));

// an app that has not updated yet still saves an Admin, stored under the new name
const owLegacy = owEnv.call("saveUser", { name: "Legacy Owner", email: "legacy-ow@x.in", role: "ad" + "min", password: "shop-pass-3" }, OWT);
check("an app sending the old role name still saves", owLegacy.success, owLegacy.message);
check("...and it is stored as owner", owEnv.ctx.findBy_("Users", "email", "legacy-ow@x.in").role === "owner",
    owEnv.ctx.findBy_("Users", "email", "legacy-ow@x.in").role);
check("the new account has the owner's powers", owEnv.call("listUsers", {}, owEnv.call("login", { email: "legacy-ow@x.in", password: "shop-pass-3" }).data.token).success);

// the sweep rewrites what is left, both old words, and is safe to run twice
check("rows still holding an old role name are swept", owEnv.ctx.migrateRoleNames_() >= 1);
check("no old role name is left in the sheet", owEnv.ctx.rows_("Users").every((u) => u.role === "owner" || u.role === "manager" || u.role === "salesperson"),
    owEnv.ctx.rows_("Users").map((u) => u.role));
check("a second sweep finds nothing to do", owEnv.ctx.migrateRoleNames_() === 0);
check("the swept owner still has every power", owEnv.call("listUsers", {}, OWT).success && owEnv.call("listLogs", {}, OWT).success);
check("an unknown role is still rejected", !owEnv.call("saveUser", { name: "Nope", email: "nope-ow@x.in", role: "boss", password: "shop-pass-4" }, OWT).success);

// ---- a salesperson may take returns, but only up to salesperson_max_return ----
const capEnv = createEnv();
capEnv.ctx.setupSheets();
const capPwd = /Password: (\S+)/.exec(capEnv.alerts.pop())[1];
const CAPT = capEnv.call("login", { email: "owner@groovy.test", password: capPwd }).data.token;
const capCat = capEnv.call("bootstrap", {}, CAPT).data.catalog.categories[0].id;
capEnv.call("saveProduct", {
    name: "Cap Tester", category_id: capCat, gst_rate: 18,
    variants: [{ size_label: "50ml", mrp: 1000, sell_price: 1000, cost: 400, opening_stock: 90, barcode: "CAP1" }],
}, CAPT);
const capVid = capEnv.call("getCatalog", {}, CAPT).data.variants.find((v) => v.barcode === "CAP1").id;
capEnv.call("saveUser", { name: "Cap Sp", email: "cap-sp@x.in", role: "salesperson", password: "shop-pass-1" }, CAPT);
capEnv.call("saveUser", { name: "Cap Mgr", email: "cap-mgr@x.in", role: "manager", password: "shop-pass-2" }, CAPT);
const CAPSP = capEnv.call("login", { email: "cap-sp@x.in", password: "shop-pass-1" }).data.token;
const CAPMG = capEnv.call("login", { email: "cap-mgr@x.in", password: "shop-pass-2" }).data.token;

// ₹1,000 a piece, so the rupees in these checks are the quantities
const capBill = (ref, qty, extra, token, branch) =>
    capEnv.call("completeSale", Object.assign({
        client_ref: ref, lines: [{ variant_id: capVid, qty }], payments: [{ method: "cash", amount: 99999 }],
    }, extra || {}), token || CAPSP, branch || 1).data;
const capReturn = (bill, qty, token, extra) =>
    capEnv.call("returnItems", Object.assign({
        sale_id: bill.sale.id, items: [{ sale_item_id: bill.items[0].id, qty }], refund_method: "cash", reason: "Wrong size",
    }, extra || {}), token, 1);

check("the cap ships at ₹2,000", capEnv.call("getSettings", {}, CAPT).data.salesperson_max_return === "2000",
    capEnv.call("getSettings", {}, CAPT).data.salesperson_max_return);
check("a salesperson can see the cap, to warn before trying", capEnv.call("getSettings", {}, CAPSP).data.salesperson_max_return === "2000");

const cb1 = capBill("cap-1", 3);
check("the test bill is ₹3,000", cb1.sale.grand_total === 3000, cb1.sale.grand_total);
const cr1 = capReturn(cb1, 1, CAPSP);
check("a salesperson can now return ₹1,000 of a ₹3,000 bill", cr1.success, cr1.message);
check("...it is a proper credit note", /^GF\/CN\/\d\d-\d\d\/0001$/.test(cr1.data.returns[0].credit_note_no), cr1.data.returns[0]);
check("...the bill is part returned", cr1.data.sale.status === "part_returned", cr1.data.sale.status);
check("...and cost prices are still hidden from them", cr1.data.items.every((i) => i.unit_cost === undefined), cr1.data.items[0]);
const cr2 = capReturn(cb1, 1, CAPSP);
check("a second ₹1,000 lands exactly on the cap and is allowed", cr2.success, cr2.message);
const cr3 = capReturn(cb1, 1, CAPSP);
check("a third is refused: the cap counts the whole bill", /Refund limit/.test(cr3.message), cr3.message);
check("...and says what was already refunded", /already refunded/.test(cr3.message), cr3.message);
check("a manager can finish that same bill off", capReturn(cb1, 1, CAPMG).success);

// refused before anything is written — the reason the round-off settlement moved above addStock_
const cb2 = capBill("cap-2", 3);
const capStock = () => capEnv.call("getCatalog", {}, CAPT).data.variants.find((v) => v.id === capVid).stock_qty;
const stockBefore = capStock();
const tooBig = capReturn(cb2, 3, CAPSP);
check("₹3,000 in one go is refused", /Refund limit/.test(tooBig.message), tooBig.message);
const afterFail = capEnv.call("getSale", { id: cb2.sale.id }, CAPT).data;
check("the refused return moved no stock", capStock() === stockBefore, [stockBefore, capStock()]);
check("the refused return left the bill alone", afterFail.sale.status === "completed" && Number(afterFail.sale.refunded) === 0, afterFail.sale);
check("the refused return wrote no credit note", afterFail.returns.length === 0, afterFail.returns);
const mRet = capReturn(cb2, 3, CAPMG);
check("a manager returns the whole ₹3,000 bill", mRet.success, mRet.message);
check("...and the credit note series never skipped a number", /0004$/.test(mRet.data.returns[0].credit_note_no), mRet.data.returns[0].credit_note_no);

const cb3 = capBill("cap-3", 3);
check("the owner is not capped", capReturn(cb3, 3, CAPT).success);

// 0 = back to exactly how it was before this change
ok(capEnv.call("saveSettings", { settings: { salesperson_max_return: "0" } }, CAPT), "cap switched off");
const cb4 = capBill("cap-4", 1);
const offTry = capReturn(cb4, 1, CAPSP);
check("cap 0 keeps a salesperson out of returns altogether", /Only a manager/.test(offTry.message), offTry.message);
check("...while a manager still returns as before", capReturn(cb4, 1, CAPMG).success);

// a shop whose Settings row was never written still gets the default
capEnv.ctx.setSetting_("salesperson_max_return", "", 0);
const cb5 = capBill("cap-5", 3);
check("with the setting empty the ₹2,000 default applies", capReturn(cb5, 1, CAPSP).success);
check("...and is enforced", /Refund limit/.test(capReturn(cb5, 2, CAPSP).message));
check("clearing the cap from the app is rejected", !capEnv.call("saveSettings", { settings: { salesperson_max_return: "" } }, CAPT).success);
check("a negative cap is rejected", !capEnv.call("saveSettings", { settings: { salesperson_max_return: "-5" } }, CAPT).success);
ok(capEnv.call("saveSettings", { settings: { salesperson_max_return: "2000" } }, CAPT), "cap set back to ₹2,000");

// a bill from back in January: saved as today, then its date moved in the sheet — a request can't
// date a bill itself (dispatch_ drops "_" keys, fromPhone_)
const backdateBill = (env, saleId, at) => {
    env.ctx.resetReqCache_();
    const s = env.ctx.rows_("Sales").find((x) => x.id === saleId);
    s.date = at;
    env.ctx.updateRows_("Sales", [s]);
    env.ctx.resetReqCache_();
};
// past the window the cap is not the obstacle, and only the owner may override
const cbOld = capBill("cap-old", 1);
backdateBill(capEnv, cbOld.sale.id, "2026-01-05 11:00:00");
const lateSp = capReturn(cbOld, 1, CAPSP);
check("a late bill tells a salesperson about the window, not the cap", /Return window/.test(lateSp.message) && !/Refund limit/.test(lateSp.message), lateSp.message);
check("a manager still cannot override a late bill", !capReturn(cbOld, 1, CAPMG, { override: true }).success);
check("the owner still can", capReturn(cbOld, 1, CAPT, { override: true }).success);

// another branch's bill is still refused, salesperson or not
const capKN = ok(capEnv.call("saveBranch", { name: "Kalyani Nagar", code: "KN" }, CAPT), "second branch").id;
ok(capEnv.call("transferStock", { to_branch_id: capKN, lines: [{ variant_id: capVid, qty: 10 }] }, CAPT, 1), "stock to KN");
const cbKN = capBill("cap-kn", 1, {}, CAPT, capKN);
const knTry = capReturn(cbKN, 1, CAPSP);
check("a salesperson cannot return another branch's bill", /made at Kalyani Nagar/.test(knTry.message), knTry.message);

// the day's figures still add up with a salesperson doing the returning
const capClose = ok(capEnv.call("report", { type: "day_close" }, CAPT, 1), "day close after salesperson returns");
check("day close counts the salesperson's refunds", capClose.returns > 0, capClose.returns);
check("day close nets them off the sales", Math.abs(capClose.net - (capClose.sales - capClose.returns)) < 0.02, [capClose.sales, capClose.returns, capClose.net]);


// ---- exchange: items back and a replacement, one credit note + one bill, settled in one go ----
const xEnv = createEnv();
xEnv.ctx.setupSheets();
const xPwd = /Password: (\S+)/.exec(xEnv.alerts.pop())[1];
const XT = xEnv.call("login", { email: "owner@groovy.test", password: xPwd }).data.token;
const xCat = xEnv.call("bootstrap", {}, XT).data.catalog.categories[0].id;
const x2r = (n) => Math.round(n * 100) / 100;
const xMake = (name, code, price, stock) => {
    xEnv.call("saveProduct", { name, category_id: xCat, gst_rate: 18,
        variants: [{ size_label: "50ml", mrp: price, sell_price: price, cost: x2r(price / 2), opening_stock: stock === undefined ? 20 : stock, barcode: code }] }, XT);
    return xEnv.call("getCatalog", {}, XT).data.variants.find((v) => v.barcode === code).id;
};
const XA = xMake("Xchg A", "XA", 1000);
const XB = xMake("Xchg B", "XB", 1000);
const XDEAR = xMake("Xchg Dear", "XD", 1600);
const XCHEAP = xMake("Xchg Cheap", "XC", 600);
const XLAST = xMake("Xchg Last One", "XL", 1000, 1);
xEnv.call("saveUser", { name: "Xchg Sp", email: "x-sp@x.in", role: "salesperson", password: "shop-pass-1" }, XT);
xEnv.call("saveUser", { name: "Xchg Mgr", email: "x-mgr@x.in", role: "manager", password: "shop-pass-2" }, XT);
const XSP = xEnv.call("login", { email: "x-sp@x.in", password: "shop-pass-1" }).data.token;
const XMG = xEnv.call("login", { email: "x-mgr@x.in", password: "shop-pass-2" }).data.token;

let xRef = 0;
const xBill = (variant, qty, token) => xEnv.call("completeSale", {
    client_ref: "xb" + ++xRef, lines: [{ variant_id: variant, qty }], payments: [{ method: "cash", amount: 99999 }],
    customer: { phone: "9876500001", name: "Exchange Customer" },
}, token || XSP, 1).data;
const xSwapOn = (bill, qty, lines, extra, token) => xEnv.call("exchange", Object.assign({
    client_ref: "xx" + ++xRef, sale_id: bill.sale.id, items: [{ sale_item_id: bill.items[0].id, qty, restock: true }],
    reason: "Wrong size", lines, payments: [], refund_method: "cash",
}, extra || {}), token || XSP, 1);
const xStock = (v) => xEnv.call("getCatalog", {}, XT).data.variants.find((x) => x.id === v).stock_qty;
const xPays = (d) => d.payments.map((x) => [x.method, x.amount]);
const xSale = (id) => xEnv.call("getSale", { id }, XT).data;

// an even swap: nothing crosses the counter
const xb1 = xBill(XA, 3);
const xaBefore = xStock(XA);
const xbBefore = xStock(XB);
const x1 = xSwapOn(xb1, 1, [{ variant_id: XB, qty: 1 }]);
check("an even swap goes through", x1.success, x1.message);
check("...the new bill is for the replacement only", x1.data.sale.grand_total === 1000, x1.data.sale.grand_total);
check("...no cash moves at all", x1.data.payments.every((x) => x.method === "exchange"), xPays(x1.data));
check("...the bill's payment row names the credit note", x1.data.payments[0].reference === x1.data.exchange.credit_note_no,
    [x1.data.payments[0].reference, x1.data.exchange.credit_note_no]);
check("...the bill number ran on without a gap", /00002$/.test(x1.data.sale.invoice_no), x1.data.sale.invoice_no);
check("...the credit note is the first of its series", /CN\/\d\d-\d\d\/0001$/.test(x1.data.exchange.credit_note_no), x1.data.exchange.credit_note_no);
check("...what came back is on the shelf", xStock(XA) === xaBefore + 1, [xaBefore, xStock(XA)]);
check("...what went out has left it", xStock(XB) === xbBefore - 1, [xbBefore, xStock(XB)]);
const xb1After = xSale(xb1.sale.id);
check("...the old bill is part returned", xb1After.sale.status === "part_returned", xb1After.sale.status);
check("...and its refund row is the exchange, not cash", xb1After.payments.filter((x) => x.amount < 0).every((x) => x.method === "exchange"),
    xb1After.payments.filter((x) => x.amount < 0).map((x) => x.method));
const xDay = xEnv.call("report", { type: "day_close" }, XT, 1).data;
check("the day close shows the exchange as its own method", !!xDay.methods.exchange && xDay.methods.exchange.net === 0, xDay.methods);
check("...and the cash it expects is untouched by it", xDay.expected_cash === xDay.methods.cash.net, [xDay.expected_cash, xDay.methods.cash.net]);

// a dearer replacement: the customer pays the difference
const xb2 = xBill(XA, 1);
const x2 = xSwapOn(xb2, 1, [{ variant_id: XDEAR, qty: 1 }], { payments: [{ method: "cash", amount: 600 }] });
check("a dearer replacement goes through", x2.success, x2.message);
check("...only the difference is collected", x2r(x2.data.payments.filter((x) => x.method === "cash").reduce((a, x) => a + x.amount, 0)) === 600, xPays(x2.data));
check("...the credit covers the rest", x2.data.payments.filter((x) => x.method === "exchange")[0].amount === 1000, xPays(x2.data));
check("...nothing is left owing", x2.data.exchange.refunded === 0, x2.data.exchange);
check("a short difference is refused", /short/i.test(xSwapOn(xBill(XA, 1), 1, [{ variant_id: XDEAR, qty: 1 }], { payments: [{ method: "cash", amount: 100 }] }).message));

// a cheaper replacement: money goes back
const xb3 = xBill(XA, 1);
const x3 = xSwapOn(xb3, 1, [{ variant_id: XCHEAP, qty: 1 }], { refund_method: "upi" });
check("a cheaper replacement goes through", x3.success, x3.message);
check("...the leftover is handed back", x3.data.exchange.refunded === 400, x3.data.exchange);
check("...by the method chosen", xSale(xb3.sale.id).payments.some((x) => x.method === "upi" && x.amount === -400),
    xSale(xb3.sale.id).payments.map((x) => [x.method, x.amount]));
check("...and the message says so", /400 back to the customer/.test(x3.message), x3.message);

// the leaked-bottle case: the same product back out again, when it was the last one
const xb4 = xBill(XLAST, 1);
check("the shelf is empty after that sale", xStock(XLAST) === 0, xStock(XLAST));
const x4 = xSwapOn(xb4, 1, [{ variant_id: XLAST, qty: 1 }]);
check("a leaked bottle can be swapped for the same one, last in stock", x4.success, x4.message);
check("...and the shelf is back where it started", xStock(XLAST) === 0, xStock(XLAST));

// nothing is written when the swap does not add up
const xb5 = xBill(XA, 1);
const xCnBefore = xEnv.ctx.rows_("Returns").length;
const xSaleBefore = xEnv.ctx.rows_("Sales").length;
const xStockBefore = xStock(XA);
const xNoStock = xSwapOn(xb5, 1, [{ variant_id: XLAST, qty: 5 }]);
check("a replacement that is not in stock is refused", /in stock/.test(xNoStock.message), xNoStock.message);
check("...and no credit note was written", xEnv.ctx.rows_("Returns").length === xCnBefore, [xCnBefore, xEnv.ctx.rows_("Returns").length]);
check("...no bill was written", xEnv.ctx.rows_("Sales").length === xSaleBefore, [xSaleBefore, xEnv.ctx.rows_("Sales").length]);
check("...no stock moved", xStock(XA) === xStockBefore, [xStockBefore, xStock(XA)]);
check("...the old bill is untouched", xSale(xb5.sale.id).sale.status === "completed");
const xNextOk = xSwapOn(xb5, 1, [{ variant_id: XB, qty: 1 }]);
check("...and the next exchange skips no bill number", xNextOk.success && Number(/(\d+)$/.exec(xNextOk.data.sale.invoice_no)[1]) === xSaleBefore + 1,
    [xNextOk.data && xNextOk.data.sale.invoice_no, xSaleBefore]);

// a retried exchange saves once
const xb6 = xBill(XA, 1);
const xRetryReq = { client_ref: "x-retry", sale_id: xb6.sale.id, items: [{ sale_item_id: xb6.items[0].id, qty: 1, restock: true }],
    reason: "Wrong item", lines: [{ variant_id: XB, qty: 1 }], payments: [], refund_method: "cash" };
const xOnce = xEnv.call("exchange", xRetryReq, XSP, 1);
const xTwice = xEnv.call("exchange", xRetryReq, XSP, 1);
check("a retried exchange returns the one already saved", xTwice.success && xTwice.data.sale.id === xOnce.data.sale.id, xTwice.message);
check("...and writes nothing twice", xEnv.ctx.rows_("Returns").filter((r) => r.sale_id === xb6.sale.id).length === 1);
check("...the reply still names the credit note", xTwice.data.exchange.credit_note_no === xOnce.data.exchange.credit_note_no,
    [xTwice.data.exchange, xOnce.data.exchange]);

// a salesperson is limited on cash out, not on the size of a swap
const xbBig = xBill(XDEAR, 2, XMG); // 3,200, well over the 2,000 cash limit
const xEvenBig = xEnv.call("exchange", { client_ref: "x-big", sale_id: xbBig.sale.id,
    items: [{ sale_item_id: xbBig.items[0].id, qty: 2, restock: true }], reason: "Wrong item",
    lines: [{ variant_id: XDEAR, qty: 2 }], payments: [], refund_method: "cash" }, XSP, 1);
check("a salesperson may swap 3,200 evenly", xEvenBig.success, xEvenBig.message);
const xbCash = xBill(XDEAR, 2, XMG);
const xCashReq = { sale_id: xbCash.sale.id, items: [{ sale_item_id: xbCash.items[0].id, qty: 2, restock: true }],
    reason: "Wrong item", lines: [{ variant_id: XCHEAP, qty: 1 }], payments: [], refund_method: "cash" };
const xBigCash = xEnv.call("exchange", Object.assign({ client_ref: "x-cashback" }, xCashReq), XSP, 1);
check("but not hand back 2,600 in cash", /at most ₹2000 on one bill/.test(xBigCash.message), xBigCash.message);
check("...and that refusal wrote nothing", xSale(xbCash.sale.id).sale.status === "completed");
check("a manager can hand that back", xEnv.call("exchange", Object.assign({ client_ref: "x-cashback-m" }, xCashReq), XMG, 1).success);
xEnv.call("saveSettings", { settings: { salesperson_max_return: "0" } }, XT);
const xbOff = xBill(XA, 1);
check("with the limit at 0 a salesperson still swaps evenly", xEnv.call("exchange", { client_ref: "x-off-even", sale_id: xbOff.sale.id,
    items: [{ sale_item_id: xbOff.items[0].id, qty: 1, restock: true }], reason: "Wrong item",
    lines: [{ variant_id: XB, qty: 1 }], payments: [], refund_method: "cash" }, XSP, 1).success);
const xbOff2 = xBill(XA, 1);
check("...but hands back no cash at all", /Only a manager can hand money back/.test(xEnv.call("exchange", { client_ref: "x-off-cash", sale_id: xbOff2.sale.id,
    items: [{ sale_item_id: xbOff2.items[0].id, qty: 1, restock: true }], reason: "Wrong item",
    lines: [{ variant_id: XCHEAP, qty: 1 }], payments: [], refund_method: "cash" }, XSP, 1).message));
xEnv.call("saveSettings", { settings: { salesperson_max_return: "2000" } }, XT);

// the rules a plain return already has still apply
const xbOld = xEnv.call("completeSale", { client_ref: "x-old", lines: [{ variant_id: XA, qty: 1 }],
    payments: [{ method: "cash", amount: 9999 }] }, XSP, 1).data;
backdateBill(xEnv, xbOld.sale.id, "2026-01-07 12:00:00");
const xLate = xSwapOn(xbOld, 1, [{ variant_id: XB, qty: 1 }]);
check("a bill past the return window cannot be swapped", /Return window/.test(xLate.message), xLate.message);
check("...unless the owner says so", xEnv.call("exchange", { client_ref: "x-old-ok", sale_id: xbOld.sale.id,
    items: [{ sale_item_id: xbOld.items[0].id, qty: 1, restock: true }], reason: "Damaged",
    lines: [{ variant_id: XB, qty: 1 }], payments: [], refund_method: "cash", override: true }, XT, 1).success);
const xKN = ok(xEnv.call("saveBranch", { name: "Kalyani Nagar", code: "KN" }, XT), "branch for the exchange tests").id;
ok(xEnv.call("transferStock", { to_branch_id: xKN, lines: [{ variant_id: XA, qty: 5 }] }, XT, 1), "stock to KN for exchanges");
const xbKN = xEnv.call("completeSale", { client_ref: "x-kn", lines: [{ variant_id: XA, qty: 1 }],
    payments: [{ method: "cash", amount: 9999 }] }, XT, xKN).data;
check("another branch's bill cannot be swapped here", /made at Kalyani Nagar/.test(xSwapOn(xbKN, 1, [{ variant_id: XB, qty: 1 }]).message));

// the credit note cannot be conjured up on an ordinary bill
check("a plain sale cannot be paid with an exchange", /Unknown payment method/.test(xEnv.call("completeSale", { client_ref: "x-cheat",
    lines: [{ variant_id: XA, qty: 1 }], payments: [{ method: "exchange", amount: 1000 }] }, XSP, 1).message));
check("a plain refund cannot be marked as an exchange", /Choose how the refund is paid/.test(xEnv.call("returnItems", { sale_id: xb1.sale.id,
    items: [{ sale_item_id: xb1.items[0].id, qty: 1 }], refund_method: "exchange", reason: "x" }, XMG, 1).message));

// a bill part paid by a credit note is not voidable
const xbVoid = xBill(XA, 1);
const xvSwap = xSwapOn(xbVoid, 1, [{ variant_id: XB, qty: 1 }]);
check("the swap to be voided saved", xvSwap.success, xvSwap.message);
check("a bill part paid by an exchange cannot be voided",
    /part paid by an exchange/.test(xEnv.call("voidSale", { id: xvSwap.data.sale.id, reason: "mistake" }, XMG, 1).message));
check("an ordinary bill can still be voided", xEnv.call("voidSale", { id: xBill(XA, 1, XMG).sale.id, reason: "mistake" }, XMG, 1).success);

// the books
const xGst = ok(xEnv.call("report", { type: "gst_summary" }, XT, 1), "GST summary with exchanges");
check("GST counts the exchange's credit notes", xGst.credit_notes_by_rate.length > 0 && xGst.credit_notes_by_rate[0].total > 0, xGst.credit_notes_by_rate);
check("GST counts the exchange's bills", xGst.totals.total > 0, xGst.totals);
const xBoard = ok(xEnv.call("report", { type: "salesman_performance" }, XT, 1), "leaderboard with exchanges");
check("the leaderboard nets an exchange off the seller", xBoard.rows.some((r) => r.returns > 0), xBoard.rows && xBoard.rows.map((r) => [r.name, r.sales, r.returns]));

// replies built from the rows just written must match the bill read back, for every role and kind of bill
const xRead = (id, token, branch) => xEnv.call("getSale", { id }, token, branch).data;
const xExReply = Object.assign({}, x1.data);
delete xExReply.exchange; // the exchange summary is extra to the bill itself
check("exchange reply equals the bill read back", sameData(xExReply, xRead(x1.data.sale.id, XSP, 1)), { reply: xExReply, read: xRead(x1.data.sale.id, XSP, 1) });
check("owner walk-in reply equals the bill read back", sameData(xbKN, xRead(xbKN.sale.id, XT, xKN)), { reply: xbKN, read: xRead(xbKN.sale.id, XT, xKN) });
const xbMgr = xBill(XA, 1, XMG);
check("manager reply (with costs) equals the bill read back", sameData(xbMgr, xRead(xbMgr.sale.id, XMG, 1)), { reply: xbMgr, read: xRead(xbMgr.sale.id, XMG, 1) });
check("manager reply keeps unit cost", xbMgr.items[0].unit_cost > 0, xbMgr.items[0]);
const xbSp = xBill(XA, 1);
check("salesperson reply hides unit cost", !("unit_cost" in xbSp.items[0]), xbSp.items[0]);
const xbSplit = xEnv.call("completeSale", { client_ref: "x-split", lines: [{ variant_id: XA, qty: 1 }], bill_disc: 10, notes: "gift wrap",
    payments: [{ method: "upi", amount: 500, reference: "U1" }, { method: "cash", amount: 2000 }] }, XT, 1).data;
check("split-payment reply equals the bill read back", sameData(xbSplit, xRead(xbSplit.sale.id, XT, 1)), { reply: xbSplit, read: xRead(xbSplit.sale.id, XT, 1) });

// a sheet whose header is out of date still asks for Setup, now that header rows are read once per request
const xSalesSh = xEnv.ss.getSheetByName("Sales");
const xDateCol = require("vm").runInContext('Object.keys(SCHEMA.Sales).indexOf("date")', xEnv.ctx) + 1;
xSalesSh.getRange(1, xDateCol).setValue("date_old");
const xStale = xEnv.call("listSales", {}, XT, 1);
check("an out-of-date header asks for Setup", !xStale.success && xStale.code === "SETUP", xStale);
const xStaleDash = xEnv.call("dashboard", {}, XT, 1);
check("...on a screen that reads several columns too", !xStaleDash.success && xStaleDash.code === "SETUP", xStaleDash);
xSalesSh.getRange(1, xDateCol).setValue("date");
check("...and works again once the header is right", xEnv.call("listSales", {}, XT, 1).success);


// ---- a stale sheet size must not put rows in the middle ----
// On Google, getMaxRows() can still report the size from before another person's save grew the sheet
// (seen in the 12-person stress test). Rows must still go in order, under the last row with data.
{
    const sEnv = createEnv();
    sEnv.ctx.setupSheets();
    const sPwd = /Password: (\S+)/.exec(sEnv.alerts.pop())[1];
    const ST = sEnv.call("login", { email: "owner@groovy.test", password: sPwd }).data.token;
    const exp = (title) => sEnv.call("saveExpense", { amount: 10, title, category: "Other", method: "cash" }, ST, 1);
    ok(exp("before"), "expense before the sheet fills");
    const sh = sEnv.ss.getSheetByName("Expenses");
    sh.maxRows = sh.getLastRow(); // the sheet is full: the next save has to add rows
    const staleMax = sh.maxRows;
    ok(exp("A"), "expense A grows the sheet");
    const realMax = sh.getMaxRows;
    sh.getMaxRows = () => staleMax; // the next save still sees the size from before A
    ok(exp("B"), "expense B with an out-of-date sheet size");
    sh.getMaxRows = realMax;
    ok(exp("C"), "expense C afterwards");
    const last = sh.getLastRow();
    const col = (c) => sh.getRange(2, c, last - 1, 1).getValues().map((r) => r[0]);
    const ids = col(1).filter((v) => v !== "");
    const titles = col(require("vm").runInContext('Object.keys(SCHEMA.Expenses).indexOf("title")', sEnv.ctx) + 1).filter((v) => v !== "");
    check("stale size: no blank rows in the middle of the data", ids.length === last - 1, { dataRows: ids.length, lastRow: last });
    check("stale size: rows stay in the order they were saved", JSON.stringify(titles) === JSON.stringify(["before", "A", "B", "C"]), titles);
    check("stale size: ids never repeat", new Set(ids).size === ids.length, ids);
    const spareRows = require("vm").runInContext("SPARE_ROWS_", sEnv.ctx);
    check("stale size: the sheet doesn't balloon", sh.getMaxRows() <= last + 2 * (1 + spareRows), { maxRows: sh.getMaxRows(), last, spareRows });
}

// ---- spare rows, and records removed by emptying their row (sheet sizes never change during the day) ----
{
    const mEnv = createEnv();
    mEnv.ctx.setupSheets();
    const mPwd = /Password: (\S+)/.exec(mEnv.alerts.pop())[1];
    const MT = mEnv.call("login", { email: "owner@groovy.test", password: mPwd }).data.token;
    const mRun = (code) => require("vm").runInContext(code, mEnv.ctx);
    const SPARE = mRun("SPARE_ROWS_"), LOW = mRun("SPARE_LOW_");
    const sizes = () => Object.fromEntries(mEnv.ss.getSheets().map((s) => [s.getName(), s.getMaxRows()]));
    const lowTables = Object.keys(sizes()).filter((n) => mRun(`!!SCHEMA[${JSON.stringify(n)}]`)).filter((n) => { const s = mEnv.ss.getSheetByName(n); return s.getMaxRows() - s.getLastRow() < LOW; });
    check("setup leaves every table with spare empty rows", lowTables.length === 0, lowTables);
    // a table running low is topped up under its data; one with enough is left alone
    const exS = mEnv.ss.getSheetByName("Expenses");
    for (const t of ["a", "b"]) ok(mEnv.call("saveExpense", { amount: 5, title: t, category: "Other", method: "cash" }, MT, 1), "expense " + t);
    const exLast = exS.getLastRow();
    exS.maxRows = exLast + 10; // only 10 spare left
    const before = sizes();
    const added = mRun("resetReqCache_(); topUpSpareRows_()");
    check("top-up: only the low table grows", Object.keys(added).length === 1 && added.Expenses === SPARE - 10, added);
    check("top-up: to the full stock of spare rows", exS.getMaxRows() - exS.getLastRow() === SPARE, [exS.getMaxRows(), exS.getLastRow()]);
    check("top-up: the data isn't split", exS.getLastRow() === exLast && exS.getRange(2, 1, exLast - 1, 1).getValues().every((r) => r[0] !== ""));
    check("top-up: other tables untouched", Object.keys(before).filter((n) => n !== "Expenses").every((n) => sizes()[n] === before[n]));
    // records removed during the day: gone from the app, sheet size unchanged, ids stay unique
    const catFirst = mEnv.call("getCatalog", {}, MT, 1).data.categories[0].id;
    ok(mEnv.call("saveProduct", { name: "Hold Item", category_id: catFirst, gst_rate: 18, variants: [{ size_label: "10ml", mrp: 100, sell_price: 100, cost: 50, opening_stock: 20, barcode: "HOLD1" }] }, MT, 1), "item to sell");
    const vid = mEnv.call("getCatalog", {}, MT, 1).data.variants.find((v) => v.barcode === "HOLD1");
    const sizeNow = sizes();
    const h1 = ok(mEnv.call("holdBill", { label: "h1", cart: { lines: [{ variant_id: vid.id, qty: 1 }] } }, MT, 1), "hold h1").id;
    const h2 = ok(mEnv.call("holdBill", { label: "h2", cart: { lines: [{ variant_id: vid.id, qty: 1 }] } }, MT, 1), "hold h2").id;
    ok(mEnv.call("deleteHeld", { id: h1 }, MT, 1), "delete held h1");
    const heldNow = ok(mEnv.call("listHeld", {}, MT, 1), "held list").map((h) => h.id);
    check("held bill removed: not listed", !heldNow.includes(h1) && heldNow.includes(h2), heldNow);
    const h3 = ok(mEnv.call("holdBill", { label: "h3", cart: { lines: [{ variant_id: vid.id, qty: 1 }] } }, MT, 1), "hold h3").id;
    check("held bill removed: next id still unique", ![h1, h2].includes(h3), [h1, h2, h3]);
    ok(mEnv.call("completeSale", { client_ref: "m-held", held_id: h2, lines: [{ variant_id: vid.id, qty: 1 }], payments: [{ method: "cash", amount: 99999 }] }, MT, 1), "sale from held h2");
    check("sale from a held bill removes it", !ok(mEnv.call("listHeld", {}, MT, 1), "held list").some((h) => h.id === h2));
    const exId = ok(mEnv.call("saveExpense", { amount: 7, title: "gone", category: "Other", method: "cash" }, MT, 1), "expense to delete").id;
    ok(mEnv.call("deleteExpense", { id: exId }, MT, 1), "delete expense");
    check("expense removed: not listed", !ok(mEnv.call("listExpenses", {}, MT, 1), "expenses").expenses.some((e) => e.id === exId));
    const uid = ok(mEnv.call("saveUser", { name: "Temp", email: "temp.m@x.in", role: "salesperson", password: "shop-pass-1", branch_id: 1 }, MT, 1), "temp user").id;
    const TT = ok(mEnv.call("login", { email: "temp.m@x.in", password: "shop-pass-1" }), "temp login").token;
    ok(mEnv.call("logout", {}, TT, 1), "temp logout");
    check("logout: the token no longer works", mEnv.call("me", {}, TT, 1).code === "AUTH_EXPIRED");
    ok(mEnv.call("deleteUser", { id: uid }, MT, 1), "delete user");
    check("user removed: not listed", !ok(mEnv.call("listUsers", {}, MT, 1), "users").some((u) => u.id === uid));
    check("user removed: can't log in", !mEnv.call("login", { email: "temp.m@x.in", password: "shop-pass-1" }).success);
    const catId = ok(mEnv.call("saveCategory", { name: "Temp Cat", default_hsn: "3303", default_gst: 18 }, MT, 1), "temp category").id;
    ok(mEnv.call("deleteCategory", { id: catId }, MT, 1), "delete category");
    check("category removed: not in the catalogue", !mEnv.call("getCatalog", {}, MT, 1).data.categories.some((c) => c.id === catId));
    const catAny = mEnv.call("getCatalog", {}, MT, 1).data.categories[0].id;
    ok(mEnv.call("saveProduct", { name: "Temp Product", category_id: catAny, gst_rate: 18, variants: [{ size_label: "5ml", mrp: 10, sell_price: 10, cost: 5, opening_stock: 3, barcode: "TMPDEL1" }] }, MT, 1), "temp product");
    const tp = mEnv.call("getCatalog", {}, MT, 1).data.variants.find((v) => v.barcode === "TMPDEL1");
    ok(mEnv.call("deleteProduct", { id: tp.product_id }, MT, 1), "delete product");
    const catAfter = mEnv.call("getCatalog", {}, MT, 1).data;
    check("product removed: not in the catalogue", !catAfter.variants.some((v) => v.barcode === "TMPDEL1") && !catAfter.products.some((p) => p.id === tp.product_id));
    const newP = ok(mEnv.call("saveProduct", { name: "Next Product", category_id: catAny, gst_rate: 18, variants: [{ size_label: "5ml", mrp: 10, sell_price: 10, cost: 5, opening_stock: 1, barcode: "TMPNEXT" }] }, MT, 1), "product after a delete");
    const nv = mEnv.call("getCatalog", {}, MT, 1).data.variants.find((v) => v.barcode === "TMPNEXT");
    check("after deletes, a new product gets its own stock", nv && nv.stock_qty === 1, nv);
    const grown = Object.entries(sizes()).filter(([n, s]) => s !== sizeNow[n]);
    check("no sheet changed size during all of the above", grown.length === 0, grown);
}

// ---- a branch without GST (Settings → Branches → GST: Disabled) ----
{
    const gEnv = createEnv();
    gEnv.ctx.setupSheets();
    const gPwd = /Password: (\S+)/.exec(gEnv.alerts.pop())[1];
    const GT = gEnv.call("login", { email: "owner@groovy.test", password: gPwd }).data.token;
    const gc = (a, p, b) => gEnv.call(a, p, GT, b);
    gc("saveSettings", { settings: { gstin: "27ABCDE1234F1Z5" } });
    const gCat = gc("bootstrap", {}).data.catalog.categories[0].id;
    gc("saveProduct", { name: "Gst Test", category_id: gCat, gst_rate: 18, variants: [{ size_label: "50ml", mrp: 1180, sell_price: 1180, cost: 500, opening_stock: 20, barcode: "GT1" }] }, 1);
    const GV = gc("getCatalog", {}, 1).data.variants.find((v) => v.barcode === "GT1").id;
    const brList = () => gc("listBranches", {}).data;
    check("existing branch: GST on by default", brList().every((b) => b.gst_off === 0), brList());
    const NG = gc("saveBranch", { name: "No Gst Shop", code: "NG", gst_off: 1 }).data.id;
    check("new branch saved with GST disabled", brList().find((b) => b.id === NG).gst_off === 1);
    const NG2 = gc("saveBranch", { name: "Default Shop", code: "DS" }).data.id;
    check("new branch without the option (older app): GST on", brList().find((b) => b.id === NG2).gst_off === 0);
    gc("saveBranch", { id: NG, name: "No Gst Shop", code: "NG" }); // an older app edits it: doesn't send gst_off
    check("editing without the option keeps GST disabled", brList().find((b) => b.id === NG).gst_off === 1);
    check("the app gets it with the branches", gc("bootstrap", {}, 1).data.branches.find((b) => b.id === NG).gst_off === 1);
    gc("stockIn", { lines: [{ variant_id: GV, qty: 20, unit_cost: 500 }] }, NG);
    const sell = (b, extra) => gc("completeSale", Object.assign({ client_ref: "g" + Math.random(), lines: [{ variant_id: GV, qty: 1 }], payments: [{ method: "cash", amount: 1180 }], customer: { name: "Biz", phone: "9811100011", gstin: "27BBBBB2222B1Z2" } }, extra || {}), b);
    const onBill = sell(1).data;
    const offBill = sell(NG, { gst_hidden: false }).data; // the app said "show GST": the branch decides
    check("GST branch: bill as before (taxable 1000 + CGST 90 + SGST 90)", onBill.sale.gst_hidden === 0 && onBill.sale.taxable === 1000 && onBill.sale.cgst === 90 && onBill.sale.sgst === 90, onBill.sale);
    check("no-GST branch: marked as such whatever the app sent", offBill.sale.gst_hidden === 2, offBill.sale.gst_hidden);
    check("no-GST branch: recorded with no GST (taxable = total, CGST/SGST 0)", offBill.sale.taxable === 1180 && offBill.sale.cgst === 0 && offBill.sale.sgst === 0, offBill.sale);
    check("no-GST branch: its lines at 0% with no tax, HSN kept", offBill.items.every((i) => i.gst_rate === 0 && i.tax === 0 && i.taxable === i.line_total), offBill.items);
    check("the customer pays exactly the same", offBill.sale.grand_total === onBill.sale.grand_total && offBill.sale.grand_total === 1180);
    check("GST branch: unticking 'Show GST on bill' still works as before", sell(1, { gst_hidden: true }).data.sale.gst_hidden === 1);
    const offPdf = require("vm").runInContext(`resetReqCache_(); invoicePdfHtml_(saleDetail_(findById_("Sales", ${offBill.sale.id}), null))`, gEnv.ctx);
    check("no-GST branch bill PDF: no GSTIN, State, CGST or HSN", !/GSTIN|State:|CGST|HSN|TAX INVOICE/.test(offPdf) && />INVOICE</.test(offPdf));
    // returns follow their bill
    const rOn = gc("returnItems", { sale_id: onBill.sale.id, items: [{ sale_item_id: onBill.items[0].id, qty: 1, restock: true }], refund_method: "cash", reason: "t" }, 1).data;
    const rOff = gc("returnItems", { sale_id: offBill.sale.id, items: [{ sale_item_id: offBill.items[0].id, qty: 1, restock: true }], refund_method: "cash", reason: "t" }, NG).data;
    const retRow = (id) => require("vm").runInContext(`resetReqCache_(); JSON.stringify(rows_("Returns").find((r) => r.sale_id === ${id}))`, gEnv.ctx);
    check("return on a no-GST bill: no tax, marked", JSON.parse(retRow(offBill.sale.id)).tax === 0 && JSON.parse(retRow(offBill.sale.id)).gst_off === 1, retRow(offBill.sale.id));
    check("return on a GST bill: tax as before, not marked", JSON.parse(retRow(onBill.sale.id)).tax === 180 && JSON.parse(retRow(onBill.sale.id)).gst_off === 0, retRow(onBill.sale.id));
    check("refunds are the full price either way", rOn.sale.refunded === 1180 && rOff.sale.refunded === 1180);
    // a new bill at each branch for the reports (the first two are fully returned now)
    const on2 = sell(1).data, off2 = sell(NG).data;
    const gst = gc("report", { type: "gst_summary" }, 0).data;
    const inGst = (inv) => gst.b2b.some((b) => b.invoice_no === inv);
    check("GST report: no-GST branch bills left out (B2B)", !inGst(offBill.sale.invoice_no) && !inGst(off2.sale.invoice_no) && inGst(on2.sale.invoice_no), gst.b2b.map((b) => b.invoice_no));
    check("GST report: totals only from GST branch bills", gst.totals.cgst === 90 * 3 && gst.totals.taxable === 3000, gst.totals);
    check("GST report: no 0% rate row from the no-GST branch", gst.by_rate.every((r) => r.rate === 18), gst.by_rate);
    check("GST report: credit notes only from GST bills", gst.credit_notes_by_rate.length === 1 && gst.credit_notes_by_rate[0].tax === 180, gst.credit_notes_by_rate);
    const reg = gc("report", { type: "sales_register" }, 0).data;
    const regOff = reg.rows.find((r) => r.invoice_no === off2.sale.invoice_no);
    check("sales register: no-GST bill listed with 0 GST", !!regOff && regOff.cgst === 0 && regOff.taxable === 1180, regOff);
    const prof = gc("report", { type: "profit" }, 0).data;
    // 3 GST bills (180 GST each) less 1 GST return; 2 no-GST bills at 1180 in full, one of them returned
    check("profit: no-GST bills count in full, no GST collected on them", prof.gst_collected === 180 * 3 - 180 && prof.revenue_ex_gst === 1000 * 3 - 1000 + 1180 * 2 - 1180, { gst: prof.gst_collected, revenue: prof.revenue_ex_gst });
    // turning GST back on: new bills get GST again, old ones stay as they were made
    gc("saveBranch", { id: NG, name: "No Gst Shop", code: "NG", gst_off: 0 });
    const backOn = sell(NG).data;
    check("GST turned back on: new bill normal again", backOn.sale.gst_hidden === 0 && backOn.sale.cgst === 90 && backOn.items[0].gst_rate === 18, backOn.sale);
    check("...earlier no-GST bills keep how they were made", gc("getSale", { id: off2.sale.id }, NG).data.sale.gst_hidden === 2);
    gc("saveBranch", { id: NG, name: "No Gst Shop", code: "NG", gst_off: 1 });
    // an exchange at a no-GST branch makes a no-GST bill
    const xb = sell(NG).data;
    const xch = gc("exchange", { client_ref: "gx1", sale_id: xb.sale.id, items: [{ sale_item_id: xb.items[0].id, qty: 1, restock: true }], reason: "swap", lines: [{ variant_id: GV, qty: 1 }], payments: [], refund_method: "cash" }, NG);
    check("exchange at a no-GST branch: new bill has no GST", xch.success && xch.data.sale.gst_hidden === 2 && xch.data.sale.cgst === 0, xch.message || xch.data.sale);
    // a sheet from before this version: asks for Setup; Setup adds the column; branches stay GST-on
    // (gst_off and every Branches column added after it are cleared: a sheet from before gst_off has none of them)
    const brSh = gEnv.ss.getSheetByName("Branches");
    const brKeys = Object.keys(require("vm").runInContext("SCHEMA.Branches", gEnv.ctx));
    const brCols = brKeys.indexOf("gst_off") + 1;
    const brNewer = brKeys.length - brCols + 1;
    const retSh = gEnv.ss.getSheetByName("Returns");
    const retCols = Object.keys(require("vm").runInContext("SCHEMA.Returns", gEnv.ctx)).length;
    const keptBr = brSh.getRange(2, brCols, brSh.getLastRow() - 1, brNewer).getValues();
    brSh.getRange(1, brCols, brSh.getLastRow(), brNewer).setValues(brSh.getRange(1, brCols, brSh.getLastRow(), brNewer).getValues().map((r) => r.map(() => "")));
    retSh.getRange(1, retCols).setValue("");
    const stale = gc("getCatalog", {}, 1);
    check("older sheet without the new columns asks for Setup", !stale.success && stale.code === "SETUP", stale);
    gEnv.ctx.setupSheets();
    check("Setup adds the columns back", gc("getCatalog", {}, 1).success && brSh.getRange(1, brCols).getValue() === "gst_off" && brSh.getRange(1, brKeys.length).getValue() === brKeys[brKeys.length - 1] && retSh.getRange(1, retCols).getValue() === "gst_off");
    check("...and every branch reads as GST on (blank)", brList().every((b) => b.gst_off === 0), brList());
    brSh.getRange(2, brCols, keptBr.length, brNewer).setValues(keptBr);
}

// ---- a stock mover carries stock between branches: products and stock, never sales ----
{
    const mEnv = createEnv();
    mEnv.ctx.setupSheets();
    const mPwd = /Password: (\S+)/.exec(mEnv.alerts.pop())[1];
    const MT = mEnv.call("login", { email: "owner@groovy.test", password: mPwd }).data.token;
    const oc = (a, p, b) => mEnv.call(a, p, MT, b);
    const B2 = oc("saveBranch", { name: "Second Shop", code: "S2" }).data.id;
    const B3 = oc("saveBranch", { name: "Third Shop", code: "S3" }).data.id;
    const mCat = oc("bootstrap", {}).data.catalog.categories[0].id;
    oc("saveProduct", { name: "Mover Test", category_id: mCat, gst_rate: 18, variants: [{ size_label: "50ml", mrp: 500, sell_price: 450, cost: 200, opening_stock: 20, barcode: "MV1" }] }, 1);
    const MV = oc("getCatalog", {}, 1).data.variants.find((v) => v.barcode === "MV1").id;
    const stockAtM = (b) => oc("getCatalog", {}, b).data.variants.find((v) => v.id === MV).stock_qty;

    // Mo works at the first two branches, not the third
    const moSaved = oc("saveUser", { name: "Mover Mo", email: "mover@x.in", role: "stock_mover", password: "shop-pass-1", branch_id: 1, branch_ids: [1, B2] });
    check("the owner can add a stock mover", moSaved.success && moSaved.data.role === "stock_mover", moSaved);
    check("an unknown role is still refused", !oc("saveUser", { name: "Nope", email: "nope-mv@x.in", role: "boss", password: "shop-pass-2" }).success);
    const samId = oc("saveUser", { name: "Seller Sam", email: "sam-mv@x.in", role: "salesperson", password: "shop-pass-3", branch_id: 1 }).data.id;
    const SAM = mEnv.call("login", { email: "sam-mv@x.in", password: "shop-pass-3" }).data.token;
    const moLogin = mEnv.call("login", { email: "mover@x.in", password: "shop-pass-1" });
    check("a stock mover can log in, and is reported as one", moLogin.success && moLogin.data.user.role === "stock_mover", moLogin);
    check("...limited to the branches ticked for them", moLogin.data.user.branch_ids.join() === [1, B2].join() && moLogin.data.user.home_branch_id === 1, moLogin.data.user);
    const MO = moLogin.data.token;
    const mv = (a, p, b) => mEnv.call(a, p, MO, b);

    // what they are sent: products, prices and stock at every branch — no cost, no sellers
    const moBoot = mv("bootstrap", {}, 1);
    check("stock mover: the app's first load works", moBoot.success, moBoot.message);
    const moVar = moBoot.data.catalog.variants.find((v) => v.id === MV);
    check("stock mover: sees selling price and MRP", moVar.sell_price === 450 && moVar.mrp === 500, moVar);
    check("stock mover: never sees cost price", moBoot.data.catalog.variants.every((v) => v.avg_cost === undefined), Object.keys(moVar));
    check("stock mover: sees stock here and at every branch", moVar.stock_qty === 20 && moVar.stock_by_branch[1] === 20, moVar);
    check("stock mover: is not sent who sells", moBoot.data.sellers.length === 0, moBoot.data.sellers);
    check("stock mover: stock refresh works", mv("getStock", {}, 1).data.changed[MV] === 20);
    check("stock mover: a branch not ticked for them is refused", mv("getCatalog", {}, B3).code === "BRANCH");

    // the two things they do. First, moving stock:
    const moTr = mv("transferStock", { to_branch_id: B2, note: "Weekend", lines: [{ variant_id: MV, qty: 5 }] }, 1);
    check("stock mover: can send stock to another branch", moTr.success && /^TR\d{5}$/.test(moTr.data.transfer_no), moTr);
    check("...and it leaves one branch and arrives at the other", stockAtM(1) === 15 && stockAtM(B2) === 5 && stockAtM(0) === 20, [stockAtM(1), stockAtM(B2)]);
    check("...and cannot send more than the branch has", /Only 15/.test(mv("transferStock", { to_branch_id: B2, lines: [{ variant_id: MV, qty: 16 }] }, 1).message));
    check("...nor out of a branch not ticked for them", mv("transferStock", { to_branch_id: 1, lines: [{ variant_id: MV, qty: 1 }] }, B3).code === "BRANCH");
    check("...but may send to any active branch, as a manager may", mv("transferStock", { to_branch_id: B3, lines: [{ variant_id: MV, qty: 1 }] }, B2).success && stockAtM(B3) === 1);
    const moList = mv("listTransfers", {}, 1);
    check("stock mover: sees the branch's transfers", moList.success && moList.data.some((t) => t.id === moTr.data.id && t.user_name === "Mover Mo" && t.items[0].qty === 5), moList);
    check("the transfer is in the owner's activity log under their name", oc("listLogs", {}).data.some((l) => l.action === "TRANSFER" && l.user_name === "Mover Mo"));

    // ...and second, putting a count right (a bottle broken on the way, a recount)
    const moAdj = mv("adjustStock", { variant_id: MV, mode: "remove", qty: 2, reason: "damage", note: "Broke on the way" }, 1);
    check("stock mover: can remove damaged stock", moAdj.success && moAdj.data.stock_qty === 13 && stockAtM(1) === 13, moAdj);
    check("...and is told the new stock and nothing else (no cost)", Object.keys(moAdj.data).sort().join() === "id,stock_qty", Object.keys(moAdj.data));
    check("...and can add", mv("adjustStock", { variant_id: MV, mode: "add", qty: 1, reason: "other" }, 1).data.stock_qty === 14);
    check("...and can set a count, at that branch only", mv("adjustStock", { variant_id: MV, mode: "set", qty: 15 }, 1).data.stock_qty === 15 && stockAtM(1) === 15 && stockAtM(B2) === 4, [stockAtM(1), stockAtM(B2)]);
    check("...but cannot take stock below zero", /cannot go below 0/.test(mv("adjustStock", { variant_id: MV, mode: "remove", qty: 16, reason: "damage" }, 1).message) && stockAtM(1) === 15);
    check("...nor adjust at a branch not ticked for them", mv("adjustStock", { variant_id: MV, mode: "set", qty: 9 }, B3).code === "BRANCH" && stockAtM(B3) === 1);
    check("the adjustment is in the owner's activity log under their name", oc("listLogs", {}).data.some((l) => l.action === "ADJUST" && l.user_name === "Mover Mo" && /damage -2/.test(l.details)));
    check("...and in the product's stock history, for the owner to read", oc("movements", { variant_id: MV }, 1).data.some((m) => m.type === "damage" && m.qty === -2 && m.user_name === "Mover Mo" && m.note === "Broke on the way"));

    // everything else is closed, whatever the app shows: walk every action the server has
    const moOpen = ["bootstrap", "me", "logout", "changePassword", "getSettings", "getCatalog", "getStock", "transferStock", "listTransfers", "adjustStock"];
    const acts = mEnv.ctx.actions_();
    const signedIn = Object.keys(acts).filter((a) => !acts[a].public);
    const listed = signedIn.filter((a) => acts[a].roles.indexOf("stock_mover") >= 0);
    check("stock mover: listed on those ten actions and no other", listed.sort().join() === moOpen.slice().sort().join(), listed);
    const leaks = signedIn.filter((a) => moOpen.indexOf(a) < 0 && mv(a, {}, 1).code !== "FORBIDDEN");
    check("stock mover: every other action is refused", leaks.length === 0, leaks);
    ["dashboard", "listSales", "getSale", "report", "movements", "listCustomers", "customerHistory", "listExpenses", "completeSale", "stockIn", "stockInBatches", "emailDayClose", "listSellers"].forEach((a) =>
        check("stock mover refused: " + a, mv(a, {}, 1).code === "FORBIDDEN"));

    // the other three roles are where they were on those ten actions
    const three = (a) => acts[a].roles.filter((r) => r !== "stock_mover").join();
    check("those actions are still open to owner, manager and salesperson", moOpen.slice(0, 7).every((a) => three(a) === "owner,manager,salesperson"), moOpen.slice(0, 7).map(three));
    check("transfers are still closed to a salesperson", three("transferStock") === "owner,manager" && three("listTransfers") === "owner,manager"
        && mEnv.call("transferStock", { to_branch_id: B2, lines: [{ variant_id: MV, qty: 1 }] }, SAM, 1).code === "FORBIDDEN");
    check("adjusting stock is still closed to a salesperson", three("adjustStock") === "owner,manager"
        && mEnv.call("adjustStock", { variant_id: MV, mode: "remove", qty: 1, reason: "damage" }, SAM, 1).code === "FORBIDDEN" && stockAtM(1) === 15);

    // never a name to bill under
    const soldBy = oc("listSellers", {}, 1).data;
    check("a stock mover is not offered under Sold by", soldBy.every((u) => u.name !== "Mover Mo") && soldBy.some((u) => u.name === "Seller Sam"), soldBy);
    const bill = (ref, extra, token) => mEnv.call("completeSale", Object.assign({ client_ref: ref, lines: [{ variant_id: MV, qty: 1 }], payments: [{ method: "cash", amount: 450 }] }, extra || {}), token || MT, 1);
    const asMover = bill("mv-1", { salesman_id: moSaved.data.id });
    check("a bill cannot be made under a stock mover's name", !asMover.success && /stock mover/.test(asMover.message), asMover.message);
    check("...and nothing was written for it", stockAtM(1) === 15);
    check("billing under a salesperson's name is as before", bill("mv-2", { salesman_id: samId }).data.sale.salesman_name === "Seller Sam" && bill("mv-3", {}, SAM).success);

    // a role change takes effect on the very next request, either way
    oc("saveUser", { id: samId, name: "Seller Sam", email: "sam-mv@x.in", role: "stock_mover", branch_id: 1 });
    check("a salesperson made a stock mover stops selling at once", bill("mv-4", {}, SAM).code === "FORBIDDEN" && mEnv.call("dashboard", {}, SAM, 1).code === "FORBIDDEN");
    check("...and can move stock", mEnv.call("listTransfers", {}, SAM, 1).success);
    oc("saveUser", { id: samId, name: "Seller Sam", email: "sam-mv@x.in", role: "salesperson", branch_id: 1 });
    check("made a salesperson again, they sell and cannot move stock", bill("mv-5", {}, SAM).success && mEnv.call("listTransfers", {}, SAM, 1).code === "FORBIDDEN");
}

// ---- who gets in: passwords, wrong tries, saved replies, forgot password ----
// The app's address is public, so the login is the whole of the door.
{
    const sEnv = createEnv();
    sEnv.ctx.setupSheets();
    const sPwd = /Password: (\S+)/.exec(sEnv.alerts.pop())[1];
    const shape = /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/;
    check("Setup's owner password is twelve random characters, not groovy@ and four digits", shape.test(sPwd), sPwd);
    const sc = (a, p, t, b, r) => sEnv.call(a, p, t, b, r);
    const run = (code) => require("vm").runInContext(code, sEnv.ctx);
    const oLogin = sc("login", { email: "owner@groovy.test", password: sPwd });
    const OT = oLogin.data.token;
    check("a good password is not flagged at login", oLogin.success && !("weak_password" in oLogin.data), Object.keys(oLogin.data));

    // the rule, when a password is set
    const farhan = (password, extra) => sc("saveUser", Object.assign({ name: "Farhan Shaikh", email: "farhan@x.in", phone: "98765 01234", role: "salesperson", password }, extra || {}), OT);
    check("a password under 8 characters is refused", /at least 8 characters/.test(farhan("short7x").message));
    [["12345678", "digits only"], ["password123", "a common password"], ["Admin123", "a common password, whatever the capitals"], ["groovy@4821", "the old Setup shape"],
        ["aaaaaaaa", "one key held down"], ["farhan-2026", "their own name"], ["Shaikh#99x", "their surname"], ["9876501234", "their phone number"], ["x9876501234y", "their phone number inside it"]]
        .forEach(([pw, what]) => check("refused as easy to guess: " + what, /harder to guess/.test(farhan(pw).message), farhan(pw).message));
    const fRes = farhan("river-lamp-73");
    check("a password that is none of those is accepted", fRes.success, fRes.message);
    const fId = fRes.data.id;
    const fLogin = (password) => sc("login", { email: "farhan@x.in", password });
    let FT = fLogin("river-lamp-73").data.token;
    check("changing your own password to an easy one is refused, with the reason", /harder to guess/.test(sc("changePassword", { current_password: "river-lamp-73", new_password: "farhan1234" }, FT).message));
    check("...and to a good one is accepted", sc("changePassword", { current_password: "river-lamp-73", new_password: "candle-boat-88" }, FT).success);
    check("the owner cannot give someone an easy one either", /harder to guess/.test(farhan("password1", { id: fId }).message));

    // a password from before the rule (written straight into the sheet) still works, and is pointed out
    run('resetReqCache_(); (function () { const u = findBy_("Users", "email", "farhan@x.in"); u.salt = newSalt_(); u.pwd_hash = hashPwd_("groovy@4821", u.salt); updateRows_("Users", [u]); })()');
    const oldLogin = fLogin("groovy@4821");
    check("an existing weak password still logs in", oldLogin.success, oldLogin.message);
    check("...and the app is told to ask for a better one", oldLogin.data.weak_password === true, Object.keys(oldLogin.data));

    // wrong passwords: five, then ten minutes; twenty in six hours, then the rest of the six hours
    const wrong = () => fLogin("wrong-guess-" + Math.random());
    const mails0 = sEnv.mails.length;
    const first5 = [1, 2, 3, 4, 5].map(wrong);
    check("five wrong passwords are each just refused", first5.every((r) => r.message === "Invalid email or password"), first5.map((r) => r.message));
    check("the sixth try is told to wait ten minutes", wrong().message === "Too many attempts. Try again in 10 minutes.");
    check("...and so is the right password", fLogin("groovy@4821").message === "Too many attempts. Try again in 10 minutes.");
    const alert1 = sEnv.mails[sEnv.mails.length - 1];
    check("the owner is emailed once that a login was shut", sEnv.mails.length === mails0 + 1 && alert1.to === "owner@groovy.test" && /wrong passwords for Farhan Shaikh/.test(alert1.subject)
        && /farhan@x\.in/.test(alert1.body) && /Nobody got in/.test(alert1.body), alert1 && [alert1.to, alert1.subject]);
    check("someone already logged in is not affected", sc("getCatalog", {}, oldLogin.data.token, 1).success);
    sEnv.expireCache(11 * 60); // ten minutes pass
    check("after ten minutes the right password works again", fLogin("groovy@4821").success);
    // a success wipes the count, so start again and keep going wrong: 5, wait, 5, wait…
    for (let round = 0; round < 4; round++) {
        [1, 2, 3, 4, 5].forEach(wrong);
        sEnv.expireCache(11 * 60);
    }
    const shut = fLogin("groovy@4821");
    check("twenty wrong in six hours: shut for the rest of them, right password or not", /Too many wrong passwords\. Ask the owner/.test(shut.message), shut.message);
    check("...with no second email about the same account", sEnv.mails.length === mails0 + 1, sEnv.mails.length - mails0);
    check("the owner giving a new password opens the login at once", farhan("meadow-kite-55", { id: fId }).success && fLogin("meadow-kite-55").success);
    [1, 2, 3, 4, 5].forEach(wrong);
    check("(shut again)", /Too many attempts/.test(fLogin("meadow-kite-55").message));
    const menuPwd = sEnv.ctx.resetStaffPassword_("farhan@x.in").password;
    check("the Sheet's own reset opens it too, with a random password", shape.test(menuPwd) && fLogin(menuPwd).success, menuPwd);
    const mails1 = sEnv.mails.length;
    for (let i = 0; i < 7; i++) sc("login", { email: "nobody@x.in", password: "wrong-guess-" + i });
    check("an address that is nobody's is limited the same way, with no email", sc("login", { email: "nobody@x.in", password: "x" }).message === "Too many attempts. Try again in 10 minutes." && sEnv.mails.length === mails1);
    sEnv.expireCache(21600); // six hours pass: every count is gone
    check("after six hours everything is as it was", fLogin(menuPwd).success && sc("login", { email: "owner@groovy.test", password: sPwd }).success);

    // saved replies: worth nothing to anyone but the phone that asked
    const cat = sc("bootstrap", {}, OT, 1).data.catalog.categories[0].id;
    sc("saveProduct", { name: "Reply Tester", category_id: cat, gst_rate: 18, variants: [{ size_label: "50ml", mrp: 500, sell_price: 450, cost: 200, opening_stock: 5, barcode: "RT1" }] }, OT, 1);
    const sessions = () => run('resetReqCache_(); rows_("Sessions").filter((s) => s.token).length');
    const s0 = sessions();
    const L1 = sc("login", { email: "owner@groovy.test", password: sPwd }, undefined, undefined, "req-login-0001");
    const L1again = sc("login", { email: "owner@groovy.test", password: sPwd }, undefined, undefined, "req-login-0001");
    check("a login whose reply was lost: the retry gets the same answer and logs in once, as before", L1.success && JSON.stringify(L1again) === JSON.stringify(L1) && sessions() === s0 + 1, { added: sessions() - s0 });
    const L2 = sc("login", { email: "owner@groovy.test", password: "not-the-password" }, undefined, undefined, "req-login-0001");
    check("the same request id with a wrong password gets nothing of it", !L2.success && !L2.data && L2.message === "Invalid email or password", L2);
    check("...nor does the id alone, sent as some other request", sc("getCatalog", {}, undefined, 1, "req-login-0001").code === "AUTH_EXPIRED" && sc("me", {}, "x".repeat(60), 1, "req-login-0001").code === "AUTH_EXPIRED");
    const loginKeys = [...sEnv.cache.keys()].filter((k) => k.indexOf("req-login-0001") >= 0);
    check("...the saved reply is filed under what was sent, not under the id alone", loginKeys.length === 1 && loginKeys[0].length === "rq_req-login-0001_".length + 24, loginKeys);
    sc("login", { email: "owner@groovy.test", password: sPwd }); // (clears the count the wrong password left)
    FT = fLogin(menuPwd).data.token;
    const mine = sc("getCatalog", {}, OT, 1, "req-sec-0001");
    check("(the owner's saved reply holds cost prices)", mine.success && mine.data.variants.some((v) => v.avg_cost === 200));
    const noToken = sc("getCatalog", {}, undefined, 1, "req-sec-0001");
    check("the same request id with no login is asked to log in", noToken.code === "AUTH_EXPIRED" && !noToken.data, noToken.code);
    const others = sc("getCatalog", {}, FT, 1, "req-sec-0001");
    check("the same request id from another session gets that session's own answer, not the owner's", others.success && others.data.variants.every((v) => v.avg_cost === undefined), others.data && Object.keys(others.data.variants[0]));
    sc("adjustStock", { variant_id: mine.data.variants.find((v) => v.barcode === "RT1").id, mode: "add", qty: 1, reason: "other" }, OT, 1);
    const again = sc("getCatalog", {}, OT, 1, "req-sec-0001");
    check("the session that asked still gets its saved reply on a retry", JSON.stringify(again) === JSON.stringify(mine));

    // forgot password, switched on: an 8-digit code that is thrown away after five wrong tries
    sc("saveSettings", { settings: { forgot_password: "yes" } }, OT);
    const ask = () => { sEnv.cache.delete("otp_sent_farhan@x.in"); return sc("forgotPassword", { email: "farhan@x.in" }); }; // skip the minute between requests
    const codeIn = () => /code is: (\d{8})\n/.exec(sEnv.mails[sEnv.mails.length - 1].body)[1];
    ask();
    const code1 = codeIn();
    const guess = code1 === "00000000" ? "11111111" : "00000000";
    const reset = (otp, password) => sc("resetPassword", { email: "farhan@x.in", otp, password });
    const five = [1, 2, 3, 4, 5].map(() => reset(guess, "orchid-train-61"));
    check("five wrong codes are each refused", five.every((r) => r.message === "Invalid or expired code"), five.map((r) => r.message));
    check("...and then the code itself is gone from the sheet", run('resetReqCache_(); (findBy_("Users", "email", "farhan@x.in").otp || "") === ""'));
    check("...so the right code no longer works", !reset(code1, "orchid-train-61").success);
    ask();
    const code2 = codeIn();
    check("a new code is a different email, with its own five tries", code2.length === 8 && reset(code1 === code2 ? guess : code1, "orchid-train-61").message === "Invalid or expired code");
    check("the right code with an easy password is refused for the password", /harder to guess/.test(reset(code2, "farhan@2026").message));
    [1, 2, 3, 4, 5].forEach(wrong);
    check("(login shut by wrong passwords)", /Too many attempts/.test(fLogin(menuPwd).message));
    const okReset = sc("resetPassword", { email: "farhan@x.in", otp: code2, password: "orchid-train-61" }, undefined, undefined, "req-reset-0001");
    check("...and still works with a good one", okReset.success, okReset.message);
    const okAgain = sc("resetPassword", { email: "farhan@x.in", otp: code2, password: "orchid-train-61" }, undefined, undefined, "req-reset-0001");
    check("a reset whose reply was lost: the retry is told it worked, not 'invalid code'", JSON.stringify(okAgain) === JSON.stringify(okReset), okAgain.message);
    check("a reset by code opens the login at once, and ends the old sessions", fLogin("orchid-train-61").success && sc("getCatalog", {}, FT, 1).code === "AUTH_EXPIRED");
    check("the code cannot be used twice", !reset(code2, "another-good-77").success);
    sEnv.cache.delete("otp_sent_farhan@x.in");
    const mailsF = sEnv.mails.length;
    const fr1 = sc("forgotPassword", { email: "farhan@x.in" }, undefined, undefined, "req-forgot-0001");
    const fr2 = sc("forgotPassword", { email: "farhan@x.in" }, undefined, undefined, "req-forgot-0001");
    check("a code request whose reply was lost: the retry gets the same answer and sends one email", fr1.success && JSON.stringify(fr2) === JSON.stringify(fr1) && sEnv.mails.length === mailsF + 1, { fr2: fr2.message, mails: sEnv.mails.length - mailsF });

    // demo data: its staff get a password nobody can read in the code
    const dEnv = createEnv();
    dEnv.ctx.setupSheets();
    dEnv.alerts.pop();
    dEnv.ctx.seedDemo();
    const dMsg = dEnv.alerts.pop();
    const dPwd = (/password ([a-z2-9-]+)\)/.exec(dMsg) || [])[1];
    check("demo staff get a random password, shown once", shape.test(dPwd || ""), dMsg);
    check("...the old published one does not work", !dEnv.call("login", { email: "manager@demo.local", password: "demo" + "1234" }).success);
    check("...the shown one does, and it is not flagged", dEnv.call("login", { email: "manager@demo.local", password: dPwd }).success && !dEnv.call("login", { email: "sameer@demo.local", password: dPwd }).data.weak_password);
    check("the message says to delete the demo staff before going live", /Delete them in More → Staff/.test(dMsg));
}

// ---- customer numbers are the owner's: managers and salespeople are sent them masked ----
{
    const cEnv = createEnv();
    cEnv.ctx.setupSheets();
    const cPwd = /Password: (\S+)/.exec(cEnv.alerts.pop())[1];
    const CT = cEnv.call("login", { email: "owner@groovy.test", password: cPwd }).data.token;
    const cCat = cEnv.call("bootstrap", {}, CT).data.catalog.categories[0].id;
    cEnv.call("saveProduct", { name: "Mask Test", category_id: cCat, gst_rate: 18, variants: [{ size_label: "50ml", mrp: 1000, sell_price: 1000, cost: 400, opening_stock: 50, barcode: "MK1" }] }, CT, 1);
    const MK = cEnv.call("getCatalog", {}, CT, 1).data.variants.find((v) => v.barcode === "MK1").id;
    cEnv.call("saveUser", { name: "Mask Sp", email: "mk-sp@x.in", role: "salesperson", password: "shop-pass-1" }, CT);
    cEnv.call("saveUser", { name: "Mask Sp Two", email: "mk-sp2@x.in", role: "salesperson", password: "shop-pass-3" }, CT);
    cEnv.call("saveUser", { name: "Mask Mgr", email: "mk-mgr@x.in", role: "manager", password: "shop-pass-2" }, CT);
    const CS = cEnv.call("login", { email: "mk-sp@x.in", password: "shop-pass-1" }).data.token;
    const CS2 = cEnv.call("login", { email: "mk-sp2@x.in", password: "shop-pass-3" }).data.token;
    const CM = cEnv.call("login", { email: "mk-mgr@x.in", password: "shop-pass-2" }).data.token;
    const cc = (a, p, t) => cEnv.call(a, p, t, 1);
    const FULL = "7709974667";
    const MASK = "77XX9XX667";
    let mkRef = 0;
    const sell = (token, customer, extra) => cc("completeSale", Object.assign({ client_ref: "mk" + ++mkRef, lines: [{ variant_id: MK, qty: 1 }], payments: [{ method: "cash", amount: 1000 }], customer }, extra || {}), token).data;
    const ownerSale = (id) => cc("getSale", { id }, CT).data.sale;
    const billCount = () => cEnv.ctx.rows_("Sales").length;
    const cnCount = () => cEnv.ctx.rows_("Returns").length;

    check("mask: 7709974667 shows as 77XX9XX667", cEnv.ctx.maskPhone_(FULL) === MASK, cEnv.ctx.maskPhone_(FULL));
    check("mask: anything not 10 digits keeps only its last 3", cEnv.ctx.maskPhone_("12345") === "XX345", cEnv.ctx.maskPhone_("12345"));

    // a salesperson bills a customer by typing the number
    const b1 = sell(CS, { phone: FULL, name: "Mask Customer" });
    check("a salesperson's sale goes through", !!(b1 && b1.sale), b1);
    check("...its reply carries the number masked (the app keeps the one it typed)", b1.sale.customer_phone === MASK, b1.sale.customer_phone);
    check("...the bill itself holds the full number, for the owner", ownerSale(b1.sale.id).customer_phone === FULL, ownerSale(b1.sale.id).customer_phone);
    const walkIn = sell(CS, {});
    check("a walk-in bill has no number for anyone", walkIn.sale.customer_phone === "" && ownerSale(walkIn.sale.id).customer_phone === "", walkIn.sale.customer_phone);

    // every reply that carries the number
    const listOf = (t, q) => cc("listCustomers", q ? { q } : {}, t).data;
    const custOf = (t, q) => listOf(t, q).find((c) => c.name === "Mask Customer");
    check("customer list: the owner sees the full number", custOf(CT).phone === FULL, custOf(CT));
    check("customer list: a manager sees it masked", custOf(CM).phone === MASK, custOf(CM));
    check("customer list: a salesperson sees it masked", custOf(CS).phone === MASK, custOf(CS));
    const cid = custOf(CT).id;
    check("customer sheet: a manager is sent it masked", cc("customerHistory", { id: cid }, CM).data.customer.phone === MASK);
    check("customer sheet: the owner is sent it in full", cc("customerHistory", { id: cid }, CT).data.customer.phone === FULL);
    const found = cc("findCustomer", { phone: FULL }, CS2).data;
    check("checkout lookup still finds the returning customer, number masked", found && found.name === "Mask Customer" && found.bills === 1 && found.phone === MASK, found);
    const inList = (t) => cc("listSales", {}, t).data.sales.find((s) => s.id === b1.sale.id);
    check("sales list: masked for the manager and the salesperson, full for the owner", inList(CM).customer_phone === MASK && inList(CS).customer_phone === MASK && inList(CT).customer_phone === FULL, [inList(CM).customer_phone, inList(CS).customer_phone, inList(CT).customer_phone]);
    check("bill page: masked for the manager and the salesperson, full for the owner",
        cc("getSale", { id: b1.sale.id }, CM).data.sale.customer_phone === MASK && cc("getSale", { id: b1.sale.id }, CS).data.sale.customer_phone === MASK && ownerSale(b1.sale.id).customer_phone === FULL);
    const regRow = (t) => cc("report", { type: "sales_register" }, t).data.rows.find((r) => r.invoice_no === b1.sale.invoice_no);
    check("sales register (and its CSV): masked for the manager, full for the owner", regRow(CM).phone === MASK && regRow(CT).phone === FULL, [regRow(CM).phone, regRow(CT).phone]);
    const b2 = sell(CS, { phone: FULL });
    const ret = cc("returnItems", { sale_id: b2.sale.id, items: [{ sale_item_id: b2.items[0].id, qty: 1, restock: true }], refund_method: "cash", reason: "Wrong size" }, CM);
    check("a return's reply: masked for the manager", ret.success && ret.data.sale.customer_phone === MASK, ret.message || ret.data.sale.customer_phone);
    const b3 = sell(CM, { phone: FULL });
    const vd = cc("voidSale", { id: b3.sale.id, reason: "mistake" }, CM);
    check("a void's reply: masked for the manager", vd.success && vd.data.sale.customer_phone === MASK, vd.message || vd.data.sale.customer_phone);
    check("an owner's own sale reply is in full, as before", sell(CT, { phone: FULL }).sale.customer_phone === FULL);
    check("an invoice PDF keeps the full number", cEnv.ctx.invoicePdfHtml_(cEnv.ctx.saleDetail_(cEnv.ctx.findById_("Sales", b1.sale.id), null)).indexOf(FULL) >= 0);

    // search: part of a number gives nothing away
    const names = (t, q) => listOf(t, q).map((c) => c.name);
    check("customer search, manager: part of the number finds nothing", names(CM, "7709").length === 0 && names(CM, "99746").length === 0 && names(CM, "667").length === 0, [names(CM, "7709"), names(CM, "667")]);
    check("customer search, salesperson: part of the number finds nothing", names(CS, "770997").length === 0, names(CS, "770997"));
    check("customer search, manager: the full number finds them, typed any way", names(CM, FULL).join() === "Mask Customer" && names(CM, "+91 77099 74667").join() === "Mask Customer", [names(CM, FULL), names(CM, "+91 77099 74667")]);
    check("customer search, manager: the name still finds them", names(CM, "mask cust").join() === "Mask Customer", names(CM, "mask cust"));
    check("customer search, owner: part of the number still works", names(CT, "7709").join() === "Mask Customer", names(CT, "7709"));
    const billsFor = (t, q) => cc("listSales", { q }, t).data.sales.filter((s) => s.id === b1.sale.id).length;
    check("bill search: part of the number finds nothing for the manager, the full number does", billsFor(CM, "7709") === 0 && billsFor(CM, FULL) === 1, [billsFor(CM, "7709"), billsFor(CM, FULL)]);
    check("bill search: the owner's part-number search still works", billsFor(CT, "7709") === 1);

    // adding and editing by hand is the owner's
    check("a manager cannot add a customer", cc("saveCustomer", { name: "Sneaky", phone: "9811122233" }, CM).code === "FORBIDDEN");
    check("a salesperson cannot add a customer", cc("saveCustomer", { name: "Sneaky", phone: "9811122233" }, CS).code === "FORBIDDEN");
    check("a manager cannot edit one", cc("saveCustomer", { id: cid, name: "Renamed", phone: FULL }, CM).code === "FORBIDDEN" && custOf(CT).name === "Mask Customer");
    const added = cc("saveCustomer", { name: "Owner Added", phone: "9811122233" }, CT);
    check("the owner adds one, and sees the full number", added.success && added.data.phone === "9811122233", added);

    // a masked number carried from a bill stands for that bill's customer
    const b4 = sell(CS, { phone: FULL, name: "Mask Customer" });
    const xc = cc("exchange", { client_ref: "mk-x1", sale_id: b4.sale.id, items: [{ sale_item_id: b4.items[0].id, qty: 1, restock: true }], reason: "Wrong size",
        lines: [{ variant_id: MK, qty: 1 }], payments: [], refund_method: "cash", customer: { phone: MASK, name: "Mask Customer" } }, CS);
    check("exchange with the masked number goes through", xc.success, xc.message);
    check("...the new bill is the same customer, with the full number", xc.success && ownerSale(xc.data.sale.id).customer_id === cid && ownerSale(xc.data.sale.id).customer_phone === FULL, xc.success && ownerSale(xc.data.sale.id));
    check("...its reply is masked for the salesperson", xc.success && xc.data.sale.customer_phone === MASK);
    const off = sell(CS, { phone: MASK, name: "Mask Customer", from_sale_id: b4.sale.id });
    check("an exchange called off (an ordinary bill) keeps the customer too", !!(off && off.sale) && ownerSale(off.sale.id).customer_id === cid && ownerSale(off.sale.id).customer_phone === FULL, off);
    check("no customer is ever saved under a masked number", cc("listCustomers", {}, CT).data.every((c) => c.phone.indexOf("X") < 0));

    // anything else masked is refused, before a thing is written
    const before = { bills: billCount(), cns: cnCount() };
    const refusedMsg = /Enter the customer's mobile number again/;
    const noBill = cc("completeSale", { client_ref: "mk-bad1", lines: [{ variant_id: MK, qty: 1 }], payments: [{ method: "cash", amount: 1000 }], customer: { phone: MASK } }, CS);
    check("a masked number with no bill behind it is refused", refusedMsg.test(noBill.message), noBill.message);
    const wrong = cc("completeSale", { client_ref: "mk-bad2", lines: [{ variant_id: MK, qty: 1 }], payments: [{ method: "cash", amount: 1000 }], customer: { phone: "77XX9XX668", from_sale_id: b4.sale.id } }, CS);
    check("a mask that doesn't match the bill's number is refused", refusedMsg.test(wrong.message), wrong.message);
    const notMine = cc("completeSale", { client_ref: "mk-bad3", lines: [{ variant_id: MK, qty: 1 }], payments: [{ method: "cash", amount: 1000 }], customer: { phone: MASK, from_sale_id: b4.sale.id } }, CS2);
    check("a masked number from a bill the salesperson can't see is refused", refusedMsg.test(notMine.message), notMine.message);
    const b5 = sell(CS, { phone: FULL });
    before.bills = billCount();
    const badX = cc("exchange", { client_ref: "mk-x-bad", sale_id: b5.sale.id, items: [{ sale_item_id: b5.items[0].id, qty: 1, restock: true }], reason: "Wrong size",
        lines: [{ variant_id: MK, qty: 1 }], payments: [], refund_method: "cash", customer: { phone: "77XX9XX668" } }, CS);
    check("an exchange with a wrong mask is refused", refusedMsg.test(badX.message), badX.message);
    check("...and leaves no credit note and no bill behind", billCount() === before.bills && cnCount() === before.cns && ownerSale(b5.sale.id).refunded === 0, [billCount() - before.bills, cnCount() - before.cns]);
    const next = sell(CS, { phone: FULL });
    check("...nor a gap in the bill numbers", Number(/(\d+)$/.exec(next.sale.invoice_no)[1]) === Number(/(\d+)$/.exec(b5.sale.invoice_no)[1]) + 1, [b5.sale.invoice_no, next.sale.invoice_no]);

    // held bills: whoever typed the number sees it; anyone else but the owner gets it masked, label too
    const csId = cEnv.call("login", { email: "mk-sp@x.in", password: "shop-pass-1" }).data.user.id;
    const holdAs = (token, customer, label) => cc("holdBill", { label, cart: { lines: [{ variant_id: MK, qty: 1 }], customer, salesman_id: csId } }, token);
    const heldBy = (token, id) => cc("listHeld", {}, token).data.find((h) => h.id === id);
    const hOwner = holdAs(CT, { phone: FULL, name: "" }, FULL).data.id;
    check("a bill held by the owner, as the manager sees it: number and label masked",
        heldBy(CM, hOwner).label === MASK && heldBy(CM, hOwner).cart.customer.phone === MASK, heldBy(CM, hOwner));
    check("...as the salesperson it is sold under sees it: masked too", heldBy(CS, hOwner).cart.customer.phone === MASK && heldBy(CS, hOwner).label === MASK, heldBy(CS, hOwner));
    check("...as the owner sees it: in full", heldBy(CT, hOwner).cart.customer.phone === FULL && heldBy(CT, hOwner).label === FULL);
    const hMine = holdAs(CS, { phone: FULL, name: "Mask Customer" }, "Mask Customer").data.id;
    check("a bill the salesperson held: they see the number they typed", heldBy(CS, hMine).cart.customer.phone === FULL, heldBy(CS, hMine).cart.customer);
    check("...the manager sees it masked", heldBy(CM, hMine).cart.customer.phone === MASK, heldBy(CM, hMine).cart.customer);
    const fromHeld = cc("completeSale", { client_ref: "mk-held-1", held_id: hOwner, lines: [{ variant_id: MK, qty: 1 }], payments: [{ method: "cash", amount: 1000 }], customer: { phone: MASK } }, CM);
    check("the manager completes the owner's held bill with the masked number", fromHeld.success, fromHeld.message);
    check("...the bill is that customer, with the full number", fromHeld.success && ownerSale(fromHeld.data.sale.id).customer_id === cid && ownerSale(fromHeld.data.sale.id).customer_phone === FULL);
    check("...and the held bill is gone", !heldBy(CT, hOwner));
    const hOther = holdAs(CS, { phone: FULL }, "Not yours").data.id;
    const notTheirs = cc("completeSale", { client_ref: "mk-held-2", held_id: hOther, lines: [{ variant_id: MK, qty: 1 }], payments: [{ method: "cash", amount: 1000 }], customer: { phone: MASK } }, CS2);
    check("a masked number from a held bill the salesperson can't see is refused", refusedMsg.test(notTheirs.message), notTheirs.message);
    const wrongHeld = cc("completeSale", { client_ref: "mk-held-3", held_id: hOther, lines: [{ variant_id: MK, qty: 1 }], payments: [{ method: "cash", amount: 1000 }], customer: { phone: "77XX9XX668" } }, CM);
    check("a mask that doesn't match the held bill's number is refused", refusedMsg.test(wrongHeld.message), wrongHeld.message);
    const hFromX = holdAs(CS, { phone: MASK, name: "Mask Customer", from_sale_id: b4.sale.id }, "From an exchange").data.id;
    check("a held bill whose number was masked already is shown as it is, not masked twice", heldBy(CM, hFromX).cart.customer.phone === MASK, heldBy(CM, hFromX).cart.customer);
    const fromHeldX = cc("completeSale", { client_ref: "mk-held-4", held_id: hFromX, lines: [{ variant_id: MK, qty: 1 }], payments: [{ method: "cash", amount: 1000 }], customer: { phone: MASK } }, CM);
    check("...completing it finds the customer through the bill it came from", fromHeldX.success && ownerSale(fromHeldX.data.sale.id).customer_id === cid, fromHeldX.message);

    // a number the owner corrected after the bill: an exchange takes the customer as they are now
    const MOVED_OLD = "9822233344";
    const MOVED_NEW = "9822233355";
    const bm = sell(CS, { phone: MOVED_OLD, name: "Moved Customer" });
    const movedId = listOf(CT, "Moved")[0].id;
    check("the owner corrects a customer's number", cc("saveCustomer", { id: movedId, name: "Moved Customer", phone: MOVED_NEW }, CT).success);
    const xm = cc("exchange", { client_ref: "mk-x-moved", sale_id: bm.sale.id, items: [{ sale_item_id: bm.items[0].id, qty: 1, restock: true }], reason: "Wrong size",
        lines: [{ variant_id: MK, qty: 1 }], payments: [], refund_method: "cash", customer: { phone: cEnv.ctx.maskPhone_(MOVED_OLD), name: "Moved Customer" } }, CS);
    check("exchanging that customer's old bill with the masked number goes through", xm.success, xm.message);
    check("...the new bill is the same customer at the corrected number", xm.success && ownerSale(xm.data.sale.id).customer_id === movedId && ownerSale(xm.data.sale.id).customer_phone === MOVED_NEW, xm.success && ownerSale(xm.data.sale.id));
    check("...and no customer comes back under the old number", cc("listCustomers", { q: MOVED_OLD }, CT).data.length === 0, cc("listCustomers", { q: MOVED_OLD }, CT).data);

    // nothing a manager or salesperson can read carries a full number they didn't type themselves: every
    // read the server has (the salesperson's own held bills, with the number they typed, are cleared first)
    check("(the salesperson's own held bills cleared)", cc("deleteHeld", { id: hMine }, CS).success && cc("deleteHeld", { id: hOther }, CS).success);
    holdAs(CT, { phone: FULL, name: "Held For Sweep" }, FULL);
    const reads = [
        ["bootstrap", {}], ["me", {}], ["dashboard", {}], ["listSales", {}], ["getSale", { id: b1.sale.id }], ["listHeld", {}],
        ["listCustomers", {}], ["listCustomers", { q: FULL }], ["customerHistory", { id: cid }], ["findCustomer", { phone: FULL }],
        ["listSellers", {}], ["getSettings", {}], ["getCatalog", {}], ["getStock", {}], ["movements", { variant_id: MK }], ["listExpenses", {}],
        ["stockInBatches", {}], ["listTransfers", {}], ["listUsers", {}], ["listLogs", {}], ["listBranches", {}],
    ].concat(["day_close", "salesman_performance", "sales_register", "gst_summary", "product_sales", "profit", "stock_valuation", "expenses"].map((type) => ["report", { type }]));
    const leaks = [];
    [["manager", CM], ["salesperson", CS]].forEach(([who, t]) =>
        reads.forEach(([a, p]) => {
            if (JSON.stringify(cc(a, p, t)).indexOf(FULL) >= 0) leaks.push(who + " " + a + (p.type ? " " + p.type : ""));
        }));
    check("no reply to a manager or salesperson carries a full customer number (" + reads.length + " reads each)", leaks.length === 0, leaks);
    check("...while the same reads do carry it for the owner (so the sweep can see one)", ["listCustomers", "listHeld", "listSales"].every((a) => JSON.stringify(cc(a, {}, CT)).indexOf(FULL) >= 0));
}

// ---- offers at checkout: the owner's list; a salesperson may give an offer even above their limit ----
{
    const oEnv = createEnv();
    oEnv.ctx.setupSheets();
    const oPwd = /Password: (\S+)/.exec(oEnv.alerts.pop())[1];
    const OT = oEnv.call("login", { email: "owner@groovy.test", password: oPwd }).data.token;
    const oc = (a, p, t) => oEnv.call(a, p, t || OT, 1);
    const oCat = oc("bootstrap", {}).data.catalog.categories[0].id;
    const mk = (name, code, price) => {
        oc("saveProduct", { name, category_id: oCat, gst_rate: 18, variants: [{ size_label: "50ml", mrp: price, sell_price: price, cost: price / 2, opening_stock: 50, barcode: code }] });
        return oc("getCatalog", {}).data.variants.find((v) => v.barcode === code).id;
    };
    const A = mk("Offer A", "OFA", 1000);
    const B = mk("Offer B", "OFB", 800);
    const C = mk("Offer C", "OFC", 500);
    oc("saveUser", { name: "Offer Sp", email: "of-sp@x.in", role: "salesperson", password: "shop-pass-1" });
    oc("saveUser", { name: "Offer Mgr", email: "of-mgr@x.in", role: "manager", password: "shop-pass-2" });
    const OS = oEnv.call("login", { email: "of-sp@x.in", password: "shop-pass-1" }).data.token;
    const OM = oEnv.call("login", { email: "of-mgr@x.in", password: "shop-pass-2" }).data.token;
    let oRef = 0;
    const sale = (token, lines, extra) => oc("completeSale", Object.assign({ client_ref: "of" + ++oRef, lines, payments: [{ method: "cash", amount: 99999 }] }, extra || {}), token);
    const offersNow = (t) => JSON.parse(oc("getSettings", {}, t).data.offers);

    // the owner's list
    const start = offersNow(OS);
    check("offers: the three are there from the start, for staff too", start.map((o) => o.name).join("|") === "10% off|20% off|Buy 3, pay for 2" && start.every((o) => o.active), start);
    const save = (offers, t) => oc("saveSettings", { settings: { offers } }, t);
    check("offers: a manager cannot change them", save(JSON.stringify(start), OM).code === "FORBIDDEN");
    check("offers: more than 90% is refused", /between 1% and 90%/.test(save(JSON.stringify([{ id: "x", name: "Too much", type: "pct", pct: 95 }])).message));
    check("offers: paying as many as you buy is refused", /less than buy/.test(save(JSON.stringify([{ id: "x", name: "Silly", type: "buy", buy: 3, pay: 3 }])).message));
    check("offers: a nameless offer is refused", /needs a name/.test(save(JSON.stringify([{ id: "x", name: " ", type: "pct", pct: 5 }])).message));
    check("offers: more than 20 are refused", /at most 20/.test(save(JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ id: "p" + i, name: "P" + i, type: "pct", pct: 5 })))).message));
    check("offers: unreadable text is refused", /could not be read/.test(save("{oops").message));
    const mine = start.map((o) => (o.id === "pct10" ? Object.assign({}, o, { active: false }) : o)).concat([{ id: "pct15", name: "Festive 15%", type: "pct", pct: "15", active: true, junk: 1 }]);
    check("offers: the owner saves a changed list", save(JSON.stringify(mine)).success);
    const after = offersNow(OS);
    check("...stored tidy: numbers as numbers, nothing extra, 10% off switched off", after.length === 4 && after[3].pct === 15 && after[3].junk === undefined && after[0].active === false, after);

    // a salesperson's limit (10%) and offers
    const three = [{ variant_id: A, qty: 1 }, { variant_id: B, qty: 1 }, { variant_id: C, qty: 1 }]; // ₹2,300
    check("no offer: 20% off is still refused for a salesperson", /Discount limit for a salesperson is 10%/.test(sale(OS, three, { bill_disc: 460 }).message));
    const s20 = sale(OS, three, { bill_disc: 460, offer_id: "pct20" });
    check("with 20% off: the salesperson gives it", s20.success && s20.data.sale.bill_disc === 460 && s20.data.sale.grand_total === 1840, s20.message || s20.data.sale);
    check("...the bill names the offer", s20.success && s20.data.sale.offer === "20% off", s20.success && s20.data.sale.offer);
    check("with 20% off: a smaller discount is fine", sale(OS, three, { bill_disc: 300, offer_id: "pct20" }).success);
    const over = sale(OS, three, { bill_disc: 470, offer_id: "pct20" });
    check("with 20% off: more than the offer is refused, saying how much is allowed", /up to ₹460 off this bill/.test(over.message), over.message);
    const b3 = sale(OS, three, { bill_disc: 500, offer_id: "buy3pay2" });
    check("buy 3 pay 2: the cheapest (₹500, over 21%) is given by a salesperson", b3.success && b3.data.sale.grand_total === 1800 && b3.data.sale.offer === "Buy 3, pay for 2", b3.message || b3.data.sale);
    check("buy 3 pay 2 with only two items: nothing extra allowed", /Discount limit|up to ₹/.test(sale(OS, three.slice(0, 2), { bill_disc: 500, offer_id: "buy3pay2" }).message));
    const six = [{ variant_id: A, qty: 2 }, { variant_id: B, qty: 2 }, { variant_id: C, qty: 2 }]; // ₹4,600, two free: 500 + 500
    check("buy 3 pay 2 with six items: the two cheapest", sale(OS, six, { bill_disc: 1000, offer_id: "buy3pay2" }).success && /up to ₹1000/.test(sale(OS, six, { bill_disc: 1001, offer_id: "buy3pay2" }).message));
    check("an offer switched off is refused", /no longer available/.test(sale(OS, three, { bill_disc: 230, offer_id: "pct10" }).message));
    check("an offer that doesn't exist is refused", /no longer available/.test(sale(OS, three, { bill_disc: 100, offer_id: "nope" }).message));
    const withItem = [{ variant_id: A, qty: 1, discount: 50 }, { variant_id: B, qty: 1 }, { variant_id: C, qty: 1 }];
    check("an item discount counts toward the offer's allowance (₹50 + ₹430 is over ₹460)", /up to ₹460/.test(sale(OS, withItem, { bill_disc: 430, offer_id: "pct20" }).message));
    check("...within it, it goes through", sale(OS, withItem, { bill_disc: 410, offer_id: "pct20" }).success);
    const notWorth = sale(OS, three.slice(0, 2), { bill_disc: 100, offer_id: "buy3pay2" });
    check("buy 3 pay 2 with two items and a small discount typed: allowed, but the bill doesn't call it the offer", notWorth.success && notWorth.data.sale.offer === "", notWorth.message || notWorth.data.sale.offer);
    const noTake = sale(OS, three, { bill_disc: 0, offer_id: "pct20" });
    check("an offer chosen but nothing taken off: the bill doesn't name it", noTake.success && noTake.data.sale.offer === "", noTake.success && noTake.data.sale.offer);
    check("a manager: no limit, as before", sale(OM, three, { bill_disc: 900 }).success);
    check("...and an offer is named on their bill too", sale(OM, three, { bill_disc: 345, offer_id: "pct15" }).data.sale.offer === "Festive 15%");
    check("a bill without an offer has none named", sale(OS, three, {}).data.sale.offer === "");

    // returns: the free amount is shared, so returning one item refunds its discounted share
    const items = b3.data.items;
    const cItem = items.find((i) => i.variant_id === C);
    check("buy 3 pay 2: the discount is shared across the three items", items.every((i) => i.bill_disc_share > 0) && Math.round(items.reduce((a, i) => a + i.line_total, 0) * 100) / 100 === 1800, items.map((i) => [i.price, i.bill_disc_share, i.line_total]));
    const back = oc("returnItems", { sale_id: b3.data.sale.id, items: [{ sale_item_id: cItem.id, qty: 1, restock: true }], refund_method: "cash", reason: "Wrong size" }, OM);
    check("...returning the cheapest item refunds its share, not ₹500 and not ₹0", back.success && back.data.returns[0].total === cItem.line_total && cItem.line_total > 0 && cItem.line_total < 500, back.message || [back.data.returns[0].total, cItem.line_total]);

    // the offer goes everywhere the bill goes
    const xc = oc("exchange", { client_ref: "of-x1", sale_id: s20.data.sale.id, items: [{ sale_item_id: s20.data.items[0].id, qty: 1, restock: true }], reason: "Wrong size",
        lines: three, bill_disc: 460, offer_id: "pct20", payments: [{ method: "cash", amount: 99999 }], refund_method: "cash" }, OS);
    check("an exchange's new bill can carry an offer above the salesperson's limit", xc.success && xc.data.sale.offer === "20% off", xc.message);
    const hb = oc("holdBill", { label: "Held offer", cart: { lines: three, bill_disc: 460, offer_id: "pct20" } }, OS);
    check("a held bill keeps its offer", hb.success && oc("listHeld", {}, OS).data.find((h) => h.id === hb.data.id).cart.offer_id === "pct20");
    const reg = oc("report", { type: "sales_register" }).data.rows.find((r) => r.invoice_no === s20.data.sale.invoice_no);
    check("the sales register (and its CSV) names the offer", reg && reg.offer === "20% off", reg);
    const pdf = oEnv.ctx.invoicePdfHtml_(oEnv.ctx.saleDetail_(oEnv.ctx.findById_("Sales", s20.data.sale.id), null));
    check("the invoice PDF names the offer beside the discount", pdf.indexOf("Discount · 20% off") >= 0);

    // offer dates: an offer runs only between its From and To, both days included, by the server's date
    const oToday = oEnv.ctx.todayStr_();
    const oDay = (n) => oEnv.ctx.daysAgoStr_(-n); // n days from today, before it when negative
    const dated = [
        { id: "xmas", name: "Christmas", type: "buy", buy: 3, pay: 2, active: true, from: oDay(-10), to: oDay(-1) }, // ended yesterday
        { id: "newyear", name: "New Year 20%", type: "pct", pct: 20, active: true, from: oDay(1), to: oDay(5) }, // starts tomorrow
        { id: "week", name: "This week 20%", type: "pct", pct: 20, active: true, from: oDay(-2), to: oDay(2) },
        { id: "firstday", name: "First day 20%", type: "pct", pct: 20, active: true, from: oToday, to: oDay(3) },
        { id: "lastday", name: "Last day 20%", type: "pct", pct: 20, active: true, from: oDay(-3), to: oToday },
        { id: "fromonly", name: "From only 20%", type: "pct", pct: 20, active: true, from: oDay(-3) },
        { id: "toonly", name: "To only 20%", type: "pct", pct: 20, active: true, to: oDay(3) },
    ];
    check("offer dates: a date that isn't real is refused", /Christmas: the To date is not a real date/.test(save(JSON.stringify([Object.assign({}, dated[0], { to: "2026-02-30" })])).message));
    check("...nor one written another way", /not a real date/.test(save(JSON.stringify([Object.assign({}, dated[0], { from: "20-12-2026" })])).message));
    check("...From after To is refused", /New Year 20%: the From date is after the To date/.test(save(JSON.stringify([Object.assign({}, dated[1], { from: oDay(6) })])).message));
    check("offer dates: the owner saves dated offers", save(JSON.stringify(after.concat(dated))).success);
    const withDates = offersNow(OS);
    const got = (id) => withDates.find((o) => o.id === id);
    check("...kept as given; offers without dates carry none", got("xmas").from === oDay(-10) && got("xmas").to === oDay(-1) && got("fromonly").to === undefined && got("toonly").from === undefined &&
        withDates.slice(0, 4).every((o) => o.from === undefined && o.to === undefined), withDates);
    const with20 = (id) => sale(OS, three, { bill_disc: 460, offer_id: id });
    check("offer dates: running today, a salesperson gives it", with20("week").success && with20("week").data.sale.offer === "This week 20%");
    const early = with20("newyear");
    check("...not started yet: refused, saying when it starts", !early.success && early.message === "New Year 20% is not available yet: it starts on " + oEnv.ctx.dateNice_(oDay(1)) + ". Choose another offer, or no offer.", early.message);
    const ended = sale(OS, three, { bill_disc: 500, offer_id: "xmas" });
    check("...ended yesterday, though still On: refused, saying when it ended", !ended.success && ended.message === "Christmas is no longer available: it ended on " + oEnv.ctx.dateNice_(oDay(-1)) + ". Choose another offer, or no offer.", ended.message);
    check("...a manager can't give an ended offer either", /ended on/.test(sale(OM, three, { bill_disc: 500, offer_id: "xmas" }).message));
    check("...its first day counts", with20("firstday").success);
    check("...its last day counts", with20("lastday").success);
    check("...From only: on and on", with20("fromonly").success);
    check("...To only: until then", with20("toonly").success);
    const sx = sale(OS, three, {});
    const xEnded = oc("exchange", { client_ref: "of-x2", sale_id: sx.data.sale.id, items: [{ sale_item_id: sx.data.items[0].id, qty: 1, restock: true }], reason: "Wrong size",
        lines: three, bill_disc: 500, offer_id: "xmas", payments: [{ method: "cash", amount: 99999 }], refund_method: "cash" }, OS);
    check("...an exchange's new bill can't carry an ended offer, and nothing is written", !xEnded.success && /ended on/.test(xEnded.message) && oc("getSale", { id: sx.data.sale.id }).data.sale.status === "completed", xEnded.message);
    // an app from before offer dates edits "This week" (its sheet sends no from/to): the dates stay
    const oldEdit = withDates.map((o) => (o.id === "week" ? { id: o.id, name: "This week 25%", type: "pct", pct: 25, active: true } : o));
    check("offer dates: an edit from an app without dates keeps them", save(JSON.stringify(oldEdit)).success && (() => {
        const w = offersNow(OS).find((o) => o.id === "week");
        return w.pct === 25 && w.from === oDay(-2) && w.to === oDay(2);
    })(), offersNow(OS).find((o) => o.id === "week"));
    const cleared = offersNow(OS).map((o) => (o.id === "week" ? Object.assign({}, o, { from: "", to: "" }) : o));
    check("...an edit with them blank clears them", save(JSON.stringify(cleared)).success && (() => {
        const w = offersNow(OS).find((o) => o.id === "week");
        return w.from === undefined && w.to === undefined;
    })());
    const offWithin = offersNow(OS).map((o) => (o.id === "firstday" ? Object.assign({}, o, { active: false }) : o));
    save(JSON.stringify(offWithin));
    check("...Off inside its dates is off", /switched off/.test(with20("firstday").message));

    // offers damaged in the Sheet by hand: billing carries on without offers, and other settings still save
    oEnv.ctx.resetReqCache_();
    oEnv.ctx.setSetting_("offers", "[{oops", 0);
    const damaged = oc("getSettings", {}).data.offers;
    check("(offers damaged by hand in the Sheet)", damaged === "[{oops", damaged);
    const other = oc("saveSettings", { settings: { business_name: "Groovy Test", offers: damaged } });
    check("...the owner still saves other settings, the page sending the offers back unchanged", other.success && oc("getSettings", {}).data.business_name === "Groovy Test", other.message);
    check("...checkout treats them as no offers", /no longer available/.test(sale(OS, three, { bill_disc: 460, offer_id: "pct20" }).message));
    check("...and changing them is checked as before", /could not be read/.test(save("[{still bad").message) && save(JSON.stringify(start)).success && offersNow(OS).length === 3);
}

// ---- Google reviews taken at the kiosk: once per number per branch, counted towards whoever took them ----
{
    const rEnv = createEnv();
    rEnv.ctx.setupSheets();
    const rPwd = /Password: (\S+)/.exec(rEnv.alerts.pop())[1];
    const RT = rEnv.call("login", { email: "owner@groovy.test", password: rPwd }).data.token;
    const rc = (a, p, t, b) => rEnv.call(a, p, t || RT, b === undefined ? 1 : b);
    const B2 = rc("saveBranch", { name: "Review Two", code: "RV" }).data.id;
    const rCat = rc("bootstrap", {}).data.catalog.categories[0].id;
    rc("saveProduct", { name: "Review Test", category_id: rCat, gst_rate: 18, variants: [{ size_label: "50ml", mrp: 500, sell_price: 500, cost: 200, opening_stock: 50, barcode: "RV1" }] });
    const RV = rc("getCatalog", {}).data.variants.find((v) => v.barcode === "RV1").id;
    const spId = rc("saveUser", { name: "Rev Sp", email: "rv-sp@x.in", role: "salesperson", password: "shop-pass-1", branch_id: 1, branch_ids: [1, B2] }).data.id;
    const sp2Id = rc("saveUser", { name: "Rev Sp Two", email: "rv-sp2@x.in", role: "salesperson", password: "shop-pass-3", branch_id: 1, branch_ids: [1] }).data.id;
    rc("saveUser", { name: "Rev Mgr", email: "rv-mgr@x.in", role: "manager", password: "shop-pass-2", branch_id: 1 });
    rc("saveUser", { name: "Rev Mover", email: "rv-mo@x.in", role: "stock_mover", password: "shop-pass-4", branch_id: 1, branch_ids: [1, B2] });
    const RS = rEnv.call("login", { email: "rv-sp@x.in", password: "shop-pass-1" }).data.token;
    const RS2 = rEnv.call("login", { email: "rv-sp2@x.in", password: "shop-pass-3" }).data.token;
    const RM = rEnv.call("login", { email: "rv-mgr@x.in", password: "shop-pass-2" }).data.token;
    const RMO = rEnv.call("login", { email: "rv-mo@x.in", password: "shop-pass-4" }).data.token;
    const PH = "9811177777";
    const mask = (d) => rEnv.ctx.maskPhone_(d);

    // recording one
    check("reviews: the mobile number is needed", /10-digit mobile/.test(rc("addReview", { google_name: "Asha" }, RS).message));
    const a1 = rc("addReview", { phone: PH, google_name: "Asha", sample: true }, RS);
    check("reviews: a salesperson records one, sample given", a1.success && a1.data.sample === 1 && a1.data.salesman_id === spId && a1.data.counted === 1, a1.message || a1.data);
    check("...the number comes back masked to them, as everywhere", a1.success && a1.data.customer_phone === mask(PH), a1.data && a1.data.customer_phone);
    check("reviews: the Google name is optional", rc("addReview", { phone: "9811177778" }, RS).success);
    const again = rc("addReview", { phone: PH }, RS2);
    check("reviews: the same number again at the same branch is refused, saying when and by whom", /already given a review here, on \d+ \w{3} \d{4} \(taken by Rev Sp\)/.test(again.message), again.message);
    check("...the same number at another branch counts there", rc("addReview", { phone: PH }, RS, B2).success);
    check("reviews: a salesperson can't record one under someone else's name", /under their own name/.test(rc("addReview", { phone: "9811177779", salesman_id: sp2Id }, RS).message));
    check("reviews: a manager records one for a salesperson", rc("addReview", { phone: "9811177780", salesman_id: sp2Id }, RM).success);
    check("reviews: someone not working at the branch can't be named", /does not work at Review Two/.test(rc("addReview", { phone: "9811177781", salesman_id: sp2Id }, RT, B2).message));
    check("reviews: a stock mover can't record them", rc("addReview", { phone: "9811177782" }, RMO).code === "FORBIDDEN");

    // the customer it makes
    const asha = rc("listCustomers", { q: PH }).data[0];
    check("reviews: a new reviewer becomes a customer with no bills, named as on Google", asha && asha.name === "Asha" && asha.bills === 0, asha);
    check("...who is not counted as a new customer (that count is of first bills)", rc("dashboard", {}).data.today.new_customers === 0);

    // after a sale: linked to the bill, a masked number standing for the bill's customer
    const sold = rc("completeSale", { client_ref: "rv-s1", lines: [{ variant_id: RV, qty: 1 }], payments: [{ method: "cash", amount: 500 }], customer: { phone: "9811177790", name: "Buyer" } }, RS).data;
    const linked = rc("addReview", { phone: sold.sale.customer_phone, from_sale_id: sold.sale.id, sale_id: sold.sale.id }, RS);
    check("reviews: one taken after a sale, from the masked number on the bill, goes through", linked.success && sold.sale.customer_phone === mask("9811177790"), linked.message);
    const listOwner = () => rc("report", { type: "google_reviews" }, RT, 0).data;
    const linkedRow = listOwner().rows.find((r) => r.id === linked.data.id);
    check("...linked to that bill, with the real number for the owner", linkedRow && linkedRow.sale_id === sold.sale.id && linkedRow.customer_phone === "9811177790", linkedRow);

    // the counts, beside items and new customers
    const rowOf = (rows, id) => rows.find((r) => r.salesman_id === id);
    const mine = rc("dashboard", {}, RS).data.leaderboard;
    check("My performance: a salesperson's own reviews and samples, today and this month", rowOf(mine.today, spId).reviews === 3 && rowOf(mine.today, spId).samples === 1 && rowOf(mine.month, spId).reviews === 3 && mine.today.length === 1, mine.today);
    const board = rc("dashboard", {}).data.leaderboard.today;
    check("leaderboard: someone with reviews but no sales is listed", rowOf(board, sp2Id) && rowOf(board, sp2Id).reviews === 1 && rowOf(board, sp2Id).bills === 0, board);
    check("leaderboard: reviews at another branch stay there", rowOf(rc("dashboard", {}, RT, B2).data.leaderboard.today, spId).reviews === 1);
    const dc = rc("report", { type: "day_close" }).data;
    check("day close: per salesperson counts", rowOf(dc.by_salesman, spId).reviews === 3 && rowOf(dc.by_salesman, sp2Id).reviews === 1, dc.by_salesman.map((r) => [r.name, r.reviews, r.samples]));
    const perf = rc("report", { type: "salesman_performance" }).data.rows;
    check("Salespeople report: per salesperson counts", rowOf(perf, spId).reviews === 3 && rowOf(perf, spId).samples === 1 && rowOf(perf, sp2Id).reviews === 1, perf.map((r) => [r.name, r.reviews, r.samples]));
    const mail = JSON.stringify(rEnv.ctx.dayCloseMail_(dc, rEnv.ctx.settingsMap_(), {}));
    check("the day-close email shows them under the name", /3 Google reviews · 1 sample/.test(mail) && /3 Google reviews, 1 sample/.test(mail));

    // the owner's list and say
    const all = listOwner();
    check("Google reviews report: every review, newest first", all.rows.length === 5 && all.rows[0].id > all.rows[1].id, all.rows.length);
    const wk1 = all.weeks.find((w) => w.branch_id === 1);
    check("...weekly totals per branch", wk1 && wk1.reviews === 4 && wk1.samples === 1 && all.weeks.find((w) => w.branch_id === B2).reviews === 1, all.weeks);
    const mgrList = rc("report", { type: "google_reviews" }, RM).data;
    check("managers get the list, numbers masked", mgrList.rows.length === 4 && JSON.stringify(mgrList).indexOf(PH) < 0 && mgrList.rows.some((r) => r.customer_phone === mask(PH)));
    check("a salesperson can't open the list", /Access denied/.test(rc("report", { type: "google_reviews" }, RS).message));
    check("only the owner can say a review doesn't count", rc("setReviewCounted", { id: a1.data.id, counted: false }, RM).code === "FORBIDDEN");
    check("the owner marks one 'doesn't count'", rc("setReviewCounted", { id: a1.data.id, counted: false }).success);
    const after = rowOf(rc("report", { type: "salesman_performance" }).data.rows, spId);
    check("...it leaves every count", after.reviews === 2 && after.samples === 0 && rowOf(rc("dashboard", {}, RS).data.leaderboard.today, spId).reviews === 2, after);
    check("...but stays listed, marked", listOwner().rows.find((r) => r.id === a1.data.id).counted === 0 && listOwner().totals.not_counted === 1);
    const redo = rc("addReview", { phone: PH }, RS2);
    check("...and the number can be recorded again (the customer reviewed after all)", redo.success, redo.message);
    check("...after which the old one can't count again too", /already counts/.test(rc("setReviewCounted", { id: a1.data.id, counted: true }).message));

    // the review-fix checks: a bill from another branch, a corrected number, whole weeks, the nightly email, reset
    rc("transferStock", { to_branch_id: B2, lines: [{ variant_id: RV, qty: 5 }] });
    const soldB2 = rc("completeSale", { client_ref: "rv-s2", lines: [{ variant_id: RV, qty: 1 }], payments: [{ method: "cash", amount: 500 }], customer: { phone: "9811177791" } }, RS, B2).data;
    check("a review can't be linked to a bill from another branch", /made at Review Two/.test(rc("addReview", { phone: "9811177791", sale_id: soldB2.sale.id }, RS, 1).message));
    const before = rc("listCustomers", { q: "9811177778" }).data[0];
    rc("saveCustomer", { id: before.id, name: before.name, phone: "9811177799" });
    const moved = rc("addReview", { phone: "9811177799" }, RS);
    check("once per customer: a number corrected after the review still finds them", /already given a review here/.test(moved.message), moved.message);
    const wk = listOwner().weeks[0];
    const dow = new Date(wk.week + "T00:00:00Z").getUTCDay();
    check("weekly totals run Monday to Sunday", dow === 1 && wk.to > wk.week && new Date(wk.to + "T00:00:00Z").getUTCDay() === 0, wk);
    const rName = listOwner().rows.find((r) => r.id === a1.data.id);
    check("the list shows the customer's name kept on the review", rName.customer_name === "Asha", rName);
    rc("saveBranch", { id: 1, name: "Main branch", code: "", report_emails: "owner-box@x.in" });
    rEnv.ctx.resetReqCache_();
    // a day with reviews and no bills at Review Two is still emailed when empty days are skipped
    rc("voidSale", { id: soldB2.sale.id, reason: "test" }, RT, B2);
    rc("saveBranch", { id: B2, name: "Review Two", code: "RV", report_emails: "two-box@x.in" });
    rEnv.ctx.resetReqCache_();
    const nightly = rEnv.ctx.sendBranchDayCloses_(true, "");
    check("nightly email: a branch with reviews is not skipped as empty", nightly.some((m) => /^Review Two: sent/.test(m)), nightly);
    rEnv.ctx.resetReqCache_();
    const reset = rEnv.ctx.resetTestData_();
    rEnv.ctx.resetReqCache_();
    check("Reset test data clears the reviews too", rEnv.ctx.rows_("Reviews").length === 0, reset);
}

// ---- Profit this month on Home: the same figure as Reports → Profit, for the owner and managers only ----
{
    const pEnv = createEnv();
    pEnv.ctx.setupSheets();
    const pPwd = /Password: (\S+)/.exec(pEnv.alerts.pop())[1];
    const PT = pEnv.call("login", { email: "owner@groovy.test", password: pPwd }).data.token;
    const pc = (a, p, t, b) => pEnv.call(a, p, t || PT, b === undefined ? 1 : b);
    const B2 = pc("saveBranch", { name: "Profit Two", code: "PF" }).data.id;
    const pCat = pc("bootstrap", {}).data.catalog.categories[0].id;
    // ₹1,180 with 18% GST in it = ₹1,000 without GST; it cost ₹400, so ₹600 profit a piece
    pc("saveProduct", { name: "Profit Test", category_id: pCat, gst_rate: 18, variants: [{ size_label: "50ml", mrp: 1180, sell_price: 1180, cost: 400, opening_stock: 50, barcode: "PF1" }] });
    const PV = pc("getCatalog", {}).data.variants.find((v) => v.barcode === "PF1").id;
    pc("transferStock", { to_branch_id: B2, lines: [{ variant_id: PV, qty: 5 }] });
    pc("saveUser", { name: "Profit Mgr", email: "pf-mgr@x.in", role: "manager", password: "shop-pass-2", branch_id: 1 });
    pc("saveUser", { name: "Profit Sp", email: "pf-sp@x.in", role: "salesperson", password: "shop-pass-1", branch_id: 1, branch_ids: [1] });
    const PM = pEnv.call("login", { email: "pf-mgr@x.in", password: "shop-pass-2" }).data.token;
    const PS = pEnv.call("login", { email: "pf-sp@x.in", password: "shop-pass-1" }).data.token;
    const today = pEnv.ctx.todayStr_();
    const home = (t, b) => pc("dashboard", {}, t, b).data;
    const report = (b) => pc("report", { type: "profit", from: today.slice(0, 8) + "01", to: today }, PT, b).data.net_profit;
    // Home and the report agree, at this branch and for All branches; returns the branch's figure
    const same = (what, expected) => {
        const h1 = home(PT, 1).month_profit;
        const hAll = home(PT, 0).month_profit;
        check("profit on Home " + what, h1 === expected && h1 === report(1) && hAll === report(0), { h1, expected, report: report(1), hAll, all: report(0) });
    };
    let n = 0;
    const sell = (qty, b, t) => pc("completeSale", { client_ref: "pf-" + ++n, lines: [{ variant_id: PV, qty }], payments: [{ method: "cash", amount: 1180 * qty }] }, t || PT, b).data;

    same("is 0 before any bill", 0);
    const s3 = sell(3, 1);
    same("is sales without GST less what they cost", 1800);
    sell(1, B2);
    check("...All branches adds the other branch", home(PT, 0).month_profit === 2400 && home(PT, B2).month_profit === 600);
    pc("saveExpense", { title: "Salary", category: "Salary", amount: 300, method: "cash" });
    same("takes off the month's expenses", 1500);
    check("...the expense tile shows the same expenses", home(PT, 1).month_expenses === 300);
    pc("returnItems", { sale_id: s3.sale.id, items: [{ sale_item_id: s3.items[0].id, qty: 1, restock: true }], refund_method: "cash", reason: "Wrong size" });
    same("loses a restocked return's profit only (the bottle is back on the shelf)", 900);
    pc("returnItems", { sale_id: s3.sale.id, items: [{ sale_item_id: s3.items[0].id, qty: 1, restock: false }], refund_method: "cash", reason: "Leaked" });
    same("loses the whole price of a return not restocked, and can go below 0", -100);
    const v = sell(1, 1);
    pc("voidSale", { id: v.sale.id, reason: "test" });
    same("leaves out a voided bill", -100);
    check("a manager sees the same figure", home(PM, 1).month_profit === -100);
    const sp = home(PS, 1);
    check("a salesperson's Home has no profit (nor the month's sales and expenses)", sp && !("month_profit" in sp) && !("month_expenses" in sp) && !("month_net" in sp), sp && Object.keys(sp));
}

// ---- Reports → Performance: Home's figures for any dates, month by month; finished months kept ----
{
    const fEnv = createEnv();
    const X = fEnv.ctx;
    X.setupSheets();
    const fPwd = /Password: (\S+)/.exec(fEnv.alerts.pop())[1];
    const FT = fEnv.call("login", { email: "owner@groovy.test", password: fPwd }).data.token;
    const fc = (a, p, t, b) => fEnv.call(a, p, t || FT, b === undefined ? 1 : b);
    const B2 = fc("saveBranch", { name: "Perf Two", code: "PT" }).data.id;
    const fCat = fc("bootstrap", {}).data.catalog.categories[0].id;
    // ₹1,180 with 18% GST = ₹1,000 without; cost ₹400
    fc("saveProduct", { name: "Perf Test", category_id: fCat, gst_rate: 18, variants: [{ size_label: "50ml", mrp: 1180, sell_price: 1180, cost: 400, opening_stock: 60, barcode: "PF2" }] });
    const FV = fc("getCatalog", {}).data.variants.find((v) => v.barcode === "PF2").id;
    fc("transferStock", { to_branch_id: B2, lines: [{ variant_id: FV, qty: 5 }] });
    fc("saveUser", { name: "Perf Mgr", email: "pe-mgr@x.in", role: "manager", password: "shop-pass-2", branch_id: 1 });
    fc("saveUser", { name: "Perf Sp", email: "pe-sp@x.in", role: "salesperson", password: "shop-pass-1", branch_id: 1, branch_ids: [1] });
    fc("saveUser", { name: "Perf Mover", email: "pe-mo@x.in", role: "stock_mover", password: "shop-pass-4", branch_id: 1, branch_ids: [1, B2] });
    const FM = fEnv.call("login", { email: "pe-mgr@x.in", password: "shop-pass-2" }).data.token;
    const FS = fEnv.call("login", { email: "pe-sp@x.in", password: "shop-pass-1" }).data.token;
    const FMO = fEnv.call("login", { email: "pe-mo@x.in", password: "shop-pass-4" }).data.token;

    const T0 = X.todayStr_();
    const ymAgo = (k) => {
        let y = Number(T0.slice(0, 4));
        let m = Number(T0.slice(5, 7)) - k;
        while (m < 1) (m += 12), y--;
        return y + "-" + String(m).padStart(2, "0");
    };
    const M2 = ymAgo(2);
    const M1 = ymAgo(1);
    const M0 = ymAgo(0);
    let n = 0;
    const sell = (qty, phone, b) =>
        fc("completeSale", { client_ref: "pe-" + ++n, lines: [{ variant_id: FV, qty }], payments: [{ method: "cash", amount: 1180 * qty }], customer: phone ? { phone } : undefined }, FT, b).data;
    // bills are made through the app, then moved back to the day they stand for
    const move = (tab, field, id, at) => {
        X.resetReqCache_();
        const row = X.rows_(tab).find((r) => r.id === id);
        row[field] = at;
        X.updateRows_(tab, [row]);
        X.resetReqCache_();
    };
    const kc1 = sell(2, "9822200001", 1); // two months ago: a new customer, 2 pieces
    const walk = sell(1, "", 1); // two months ago: a walk-in
    // last month: one of the two pieces comes back and goes on the shelf
    fc("returnItems", { sale_id: kc1.sale.id, items: [{ sale_item_id: kc1.items[0].id, qty: 1, restock: true }], refund_method: "cash", reason: "Wrong size" });
    X.resetReqCache_();
    const retId = X.rows_("Returns").find((r) => r.sale_id === kc1.sale.id).id;
    const again = sell(1, "9822200001", 1); // last month: the same customer again, so not new
    const kc2 = sell(1, "9822200002", 1); // last month: a new customer
    const atB2 = sell(1, "", B2); // last month, at the other branch
    sell(1, "9822200003", 1); // today: a new customer
    move("Sales", "date", kc1.sale.id, M2 + "-10 11:00:00");
    move("Sales", "date", walk.sale.id, M2 + "-11 11:00:00");
    move("Returns", "at", retId, M1 + "-05 11:00:00");
    move("Sales", "date", again.sale.id, M1 + "-08 11:00:00");
    move("Sales", "date", kc2.sale.id, M1 + "-12 11:00:00");
    move("Sales", "date", atB2.sale.id, M1 + "-12 12:00:00");
    fc("saveExpense", { title: "Rent", category: "Rent", amount: 500, method: "cash", date: M2 + "-10" });
    fc("saveExpense", { title: "Salary", category: "Salary", amount: 200, method: "cash", date: M1 + "-15" });

    const perf = (p, t, b) => fc("report", Object.assign({ type: "performance" }, p), t, b);
    const from3 = M2 + "-01";
    const keepable = X.monthPieces_(from3, T0).filter((pc) => pc.keep).length;
    const r1 = perf({ from: from3, to: T0 });
    const d1 = r1.data;
    const m = (d, ym) => d && d.months.find((x) => x.month === ym);
    check("performance: three months, oldest first, this month marked as part of a month when it is",
        r1.success && d1.months.map((x) => x.month).join() === [M2, M1, M0].join() && !m(d1, M2).partial && !m(d1, M1).partial && m(d1, M0).partial === (T0 !== X.monthEnd_(M0)),
        r1.message || d1.months.map((x) => [x.month, x.partial]));
    const m2 = m(d1, M2);
    check("performance: two months ago = 2 bills, 3 items, 1 new customer, ₹3,000 without GST less ₹1,200 cost less ₹500 rent",
        m2.bills === 2 && m2.items === 3 && m2.new_customers === 1 && m2.sales === 3540 && m2.revenue === 3000 && m2.cost === 1200 && m2.expenses === 500 && m2.profit === 1300 && m2.avg_bill === 1770, m2);
    const m1 = m(d1, M1);
    check("performance: last month = the restocked return taken off (its price and its cost), the returning customer not new",
        m1.bills === 2 && m1.new_customers === 1 && m1.returns === 1180 && m1.net === 1180 && m1.revenue === 1000 && m1.cost === 400 && m1.expenses === 200 && m1.profit === 400, m1);
    const t1 = d1.totals;
    const pr = fc("report", { type: "profit", from: from3, to: T0 }).data;
    const sm = fc("report", { type: "salesman_performance", from: from3, to: T0 }).data.rows;
    check("performance totals = Reports → Profit for the same dates",
        t1.profit === pr.net_profit && t1.revenue === pr.revenue_ex_gst && t1.cost === pr.cost_of_goods && t1.gst === pr.gst_collected && t1.sales === pr.sales_incl_gst && t1.expenses === pr.expenses && t1.margin === pr.margin_pct, { t1, pr });
    check("...and = Reports → Salespeople for bills, items and new customers (each customer new once)",
        t1.bills === sm.reduce((a, r) => a + r.bills, 0) && t1.items === sm.reduce((a, r) => a + r.items, 0) && t1.new_customers === 3 && t1.new_customers === sm.reduce((a, r) => a + r.new_customers, 0), { t1, sm });
    const monthNow = perf({ from: M0 + "-01", to: T0 }).data.totals;
    const home = fc("dashboard", {}).data;
    check("performance for this month = Home's This month", monthNow.net === home.month_net && monthNow.expenses === home.month_expenses && monthNow.profit === home.month_profit, { monthNow, home: [home.month_net, home.month_expenses, home.month_profit] });

    // kept months
    const keys = () => Object.keys(X.PropertiesService.getScriptProperties().getProperties()).filter((k) => k.indexOf("mt1_") === 0);
    check("performance: the first time nothing is kept yet; the finished months are kept after it", d1.kept === 0 && keys().includes("mt1_1_" + M2) && keys().length === keepable, keys());
    check("...this month is never kept", !keys().some((k) => k.endsWith("_" + M0)));
    const r2 = perf({ from: from3, to: T0 }).data;
    const same = (a, b) => JSON.stringify(Object.assign({}, a, { kept: 0 })) === JSON.stringify(Object.assign({}, b, { kept: 0 }));
    check("performance: opened again, the finished months come from what was kept, with the same figures", r2.kept === keepable && keepable >= 1 && same(r1.data, r2), { kept: r2.kept, keepable });
    fc("saveExpense", { title: "Late salary", category: "Salary", amount: 100, method: "cash", date: M2 + "-20" });
    const r3 = perf({ from: from3, to: T0 }).data;
    check("...a salary backdated into a kept month shows at once (expenses are never kept)", m(r3, M2).expenses === 600 && m(r3, M2).profit === 1200 && r3.kept === keepable, m(r3, M2));
    // a hand edit of the Google Sheet: the walk-in bill of two months ago marked voided there
    move("Sales", "status", walk.sale.id, "voided");
    check("...a hand edit to a kept month's bill isn't seen until it is worked out again", m(perf({ from: from3, to: T0 }).data, M2).bills === 2);
    check("...a manager asking to recalculate is ignored", m(perf({ from: from3, to: T0, recalc: 1 }, FM).data, M2).bills === 2);
    const fixed = perf({ from: from3, to: T0, recalc: 1 }).data;
    check("...the owner's Recalculate works it out from the bills again, and keeps that", m(fixed, M2).bills === 1 && fixed.kept === 0 && m(perf({ from: from3, to: T0 }).data, M2).bills === 1, m(fixed, M2));

    // branches and cut months
    const all = perf({ from: from3, to: T0 }, FT, 0).data;
    check("performance, All branches: the other branch's bill counts, kept under its own key", all.branch_name === "All branches" && m(all, M1).bills === 3 && keys().includes("mt1_0_" + M2));
    check("...the other branch on its own", m(perf({ from: from3, to: T0 }, FT, B2).data, M1).bills === 1);
    perf({ from: from3, to: T0, recalc: 1 });
    check("the owner's Recalculate lets go of every branch view's kept months, not just the one on screen",
        keys().length > 0 && keys().every((k) => k.indexOf("mt1_1_") === 0) && perf({ from: from3, to: T0 }, FT, 0).data.kept === 0, keys());
    check("performance: dates that aren't dates are refused", /Pick the dates again/.test(perf({ from: "2026", to: T0 }).message));
    const cut = perf({ from: M1 + "-10", to: T0 }).data;
    check("performance: dates that cut a month count only those days, marked, and aren't kept",
        m(cut, M1).partial && m(cut, M1).from === M1 + "-10" && m(cut, M1).bills === 1 && m(cut, M1).expenses === 200 && cut.kept === 0, m(cut, M1));
    const head = perf({ from: from3, to: M1 + "-11" }).data;
    check("...a kept month and a cut one together", m(head, M2).bills === 1 && m(head, M1).bills === 1 && m(head, M1).partial && head.kept === 1, head.months);

    // who
    const mgr = perf({ from: from3, to: T0 }, FM);
    check("performance: a manager gets their branch", mgr.success && mgr.data.branch_name === "Main branch" && m(mgr.data, M1).bills === 2, mgr.message);
    check("performance: a salesperson is refused", /Access denied/.test(perf({ from: from3, to: T0 }, FS).message));
    check("performance: a stock mover is refused", perf({ from: from3, to: T0 }, FMO, 1).code === "FORBIDDEN");
    check("performance: more than 24 months is refused", /at most 24 months/.test(perf({ from: ymAgo(26) + "-01", to: T0 }).message));

    // the store is shared and capped: kept months are bounded, written in one go, and a failed write is harmless
    const gsp = X.PropertiesService.getScriptProperties;
    let writes = 0;
    X.PropertiesService.getScriptProperties = () => {
        const real = gsp();
        return Object.assign({}, real, {
            setProperty: (k, v) => (writes++, real.setProperty(k, v)),
            setProperties: (o) => (writes++, real.setProperties(o)),
        });
    };
    const before = keys().length;
    const old3 = perf({ from: ymAgo(25) + "-01", to: X.monthEnd_(ymAgo(21)) });
    check("kept months: only the last 24 are kept (25 and 24 months ago are worked out, not kept)",
        old3.success && !keys().some((k) => k.endsWith("_" + ymAgo(25)) || k.endsWith("_" + ymAgo(24))) && keys().includes("mt1_1_" + ymAgo(23)) && keys().includes("mt1_1_" + ymAgo(21)), keys());
    check("...the three new months were kept in one write", writes === 1 && keys().length === before + 3, { writes, before, now: keys().length });
    gsp().setProperty("mt1_1_" + ymAgo(30), "{}");
    gsp().setProperty("mt1_0_" + ymAgo(28), "{}");
    perf({ from: ymAgo(20) + "-01", to: X.monthEnd_(ymAgo(20)) });
    check("...months older than that are let go the next time something is kept (any view)", !keys().some((k) => k.endsWith("_" + ymAgo(30)) || k.endsWith("_" + ymAgo(28))) && keys().includes("mt1_1_" + ymAgo(20)), keys());
    X.PropertiesService.getScriptProperties = () => Object.assign({}, gsp(), { setProperties: () => { throw new Error("store full"); } });
    const full = perf({ from: ymAgo(19) + "-01", to: X.monthEnd_(ymAgo(19)) });
    X.PropertiesService.getScriptProperties = gsp;
    check("...a store that can't take more doesn't stop the report; that month is simply not kept", full.success && full.data.months.length === 1 && !keys().includes("mt1_1_" + ymAgo(19)), full.message);
    check("...and it is kept on the next open", perf({ from: ymAgo(19) + "-01", to: X.monthEnd_(ymAgo(19)) }).success && keys().includes("mt1_1_" + ymAgo(19)));

    // ---- day by day: a range of 2–31 days also comes day by day ----
    const day = (d, date) => d.days.find((x) => x.date === date);
    const near = (a, b) => Math.abs(a - b) < 0.005;
    const SUMMED = ["bills", "items", "new_customers", "sales", "returns", "net", "gst", "revenue", "cost", "expenses", "profit", "reviews", "samples"];
    const addsUp = (d) => SUMMED.every((k) => near(d.days.reduce((a, x) => a + x[k], 0), d.totals[k]));
    // count the reads of the bills, to see a finished month's days come from the cache the second time
    const realWindow = X.windowRows_;
    let salesReads = 0;
    X.windowRows_ = function (name, ...a) {
        if (name === "Sales") salesReads++;
        return realWindow.call(this, name, ...a);
    };
    const reads = (fn) => {
        const was = salesReads;
        const out = fn();
        return { out, reads: salesReads - was };
    };
    const M1END = X.monthEnd_(M1);
    [...fEnv.cache.keys()].filter((k) => k.indexOf("dy1_") === 0).forEach((k) => fEnv.cache.delete(k));
    const firstOpen = reads(() => perf({ from: M1 + "-01", to: M1END }).data);
    const lastM = firstOpen.out;
    check("day by day: last month (a kept month) comes with one row per date, in order",
        lastM.kept === 1 && lastM.days && lastM.days.length === Number(M1END.slice(8)) && lastM.days[0].date === M1 + "-01" && lastM.days.every((x, i, a) => !i || x.date > a[i - 1].date),
        { kept: lastM.kept, n: lastM.days && lastM.days.length });
    check("...the 5th: the return; the 8th: the returning customer's bill, not new; the 12th: this branch's bill, a new customer",
        day(lastM, M1 + "-05").returns === 1180 && day(lastM, M1 + "-05").bills === 0 && day(lastM, M1 + "-08").bills === 1 && day(lastM, M1 + "-08").new_customers === 0 &&
            day(lastM, M1 + "-12").bills === 1 && day(lastM, M1 + "-12").new_customers === 1 && day(lastM, M1 + "-12").revenue === 1000 && day(lastM, M1 + "-12").cost === 400,
        [day(lastM, M1 + "-05"), day(lastM, M1 + "-08"), day(lastM, M1 + "-12")]);
    check("...the 15th: the salary as that day's expense, a loss that day", day(lastM, M1 + "-15").expenses === 200 && day(lastM, M1 + "-15").profit === -200, day(lastM, M1 + "-15"));
    check("...a day with nothing on it: all zeros, and no leaderboard in a day", ["bills", "net", "profit", "expenses", "reviews"].every((k) => day(lastM, M1 + "-02")[k] === 0) && lastM.days.every((x) => !("people" in x)));
    check("...the days add up to the totals at the top", addsUp(lastM), SUMMED.map((k) => [k, lastM.days.reduce((a, x) => a + x[k], 0), lastM.totals[k]]));
    check("...the first open reads the month's bills once (its total was kept, its days not yet)", firstOpen.reads === 1, firstOpen.reads);
    const secondOpen = reads(() => perf({ from: M1 + "-01", to: M1END }).data);
    check("...opened again: the days come from the cache — no read of the bills, the same answer", secondOpen.reads === 0 && JSON.stringify(secondOpen.out) === JSON.stringify(lastM), secondOpen.reads);
    const cutM = perf({ from: M1 + "-01", to: M1 + "-28" }).data;
    check("...and they are the very days a cut range (read from the bills) gives", cutM.kept === 0 && cutM.days.every((x) => JSON.stringify(x) === JSON.stringify(day(lastM, x.date))));
    // a hand edit of the Sheet moves last month's bill from the 12th to the 13th: the cache holds the old days until
    // the owner's Recalculate, which also lets the cached days go
    move("Sales", "date", kc2.sale.id, M1 + "-13 11:00:00");
    check("day by day, a hand edit: not seen until worked out again (like the month's total)", day(perf({ from: M1 + "-01", to: M1END }).data, M1 + "-12").bills === 1);
    const redo = perf({ from: M1 + "-01", to: M1END, recalc: 1 }).data;
    check("...the owner's Recalculate shows it on the 13th", day(redo, M1 + "-12").bills === 0 && day(redo, M1 + "-13").bills === 1, [day(redo, M1 + "-12").bills, day(redo, M1 + "-13").bills]);
    const afterRedo = reads(() => perf({ from: M1 + "-01", to: M1END }).data);
    check("...and the next open (kept again) reads the bills once and shows the 13th too — the old cached days are never used again",
        afterRedo.out.kept === 1 && afterRedo.reads === 1 && day(afterRedo.out, M1 + "-13").bills === 1 && day(afterRedo.out, M1 + "-12").bills === 0, afterRedo.reads);
    move("Sales", "date", kc2.sale.id, M1 + "-12 11:00:00");
    perf({ from: from3, to: T0, recalc: 1 });

    // this month, ranges across months, the edges of 2 and 31 days
    const nNow = Number(T0.slice(8));
    const thisM = perf({ from: M0 + "-01", to: T0 }).data;
    check("day by day: this month, a row per day so far (none on the 1st: one day only)", nNow >= 2 ? thisM.days.length === nNow && day(thisM, T0).bills === 1 && addsUp(thisM) : !thisM.days, thisM.days && thisM.days.length);
    const r31 = perf({ from: M2 + "-20", to: X.datesIn_(M2 + "-20", M1 + "-28")[30] }).data;
    check("...31 days across two months: day by day, the late salary on its day, adding up", r31.days.length === 31 && day(r31, M2 + "-20").expenses === 100 && r31.months.length === 2 && addsUp(r31), r31.days.length);
    const d32 = X.datesIn_(M2 + "-01", M1 + "-28")[31];
    check("...32 days: month by month only", !perf({ from: M2 + "-01", to: d32 }).data.days);
    check("...one day: no day bars", !perf({ from: T0, to: T0 }).data.days);
    check("...two days: day by day", perf({ from: M1 + "-11", to: M1 + "-12" }).data.days.length === 2);
    check("...three months: month by month only, as before", !perf({ from: from3, to: T0 }).data.days);
    // branch views keep their own cached days
    const allM = perf({ from: M1 + "-01", to: M1END }, FT, 0).data;
    const b2M = perf({ from: M1 + "-01", to: M1END }, FT, B2).data;
    check("day by day, All branches: the 12th has both branches' bills; the other branch alone has its one", day(allM, M1 + "-12").bills === 2 && day(b2M, M1 + "-12").bills === 1 && day(perf({ from: M1 + "-01", to: M1END }).data, M1 + "-12").bills === 1);
    check("...a manager gets the days too", day(perf({ from: M1 + "-01", to: M1END }, FM).data, M1 + "-12").bills === 1);
    X.windowRows_ = realWindow;

    X.resetReqCache_();
    const reset = X.resetTestData_();
    check("Reset test data clears the kept months", keys().length === 0 && reset.month_totals > 0, reset.month_totals);
}

// ---- Reports → Performance: the Salespeople leaderboard, = Reports → Salespeople, kept per person ----
{
    const lEnv = createEnv();
    const X = lEnv.ctx;
    X.setupSheets();
    const lPwd = /Password: (\S+)/.exec(lEnv.alerts.pop())[1];
    const LT = lEnv.call("login", { email: "owner@groovy.test", password: lPwd }).data.token;
    const lc = (a, p, t, b) => lEnv.call(a, p, t || LT, b === undefined ? 1 : b);
    const B2 = lc("saveBranch", { name: "Board Two", code: "BT" }).data.id;
    const lCat = lc("bootstrap", {}).data.catalog.categories[0].id;
    lc("saveProduct", { name: "Board Test", category_id: lCat, gst_rate: 18, variants: [{ size_label: "50ml", mrp: 1180, sell_price: 1180, cost: 400, opening_stock: 60, barcode: "BD1" }] });
    const LV = lc("getCatalog", {}).data.variants.find((v) => v.barcode === "BD1").id;
    lc("transferStock", { to_branch_id: B2, lines: [{ variant_id: LV, qty: 5 }] });
    const mgrId = lc("saveUser", { name: "Board Mgr", email: "bd-mgr@x.in", role: "manager", password: "shop-pass-2", branch_id: 1 }).data.id;
    const sp1 = lc("saveUser", { name: "Board One", email: "bd-sp1@x.in", role: "salesperson", password: "shop-pass-1", branch_id: 1, branch_ids: [1] }).data.id;
    const sp2 = lc("saveUser", { name: "Board Two Sp", email: "bd-sp2@x.in", role: "salesperson", password: "shop-pass-3", branch_id: 1, branch_ids: [1, B2] }).data.id;
    const LM = lEnv.call("login", { email: "bd-mgr@x.in", password: "shop-pass-2" }).data.token;

    const T0 = X.todayStr_();
    const ymAgo = (k) => {
        let y = Number(T0.slice(0, 4));
        let m = Number(T0.slice(5, 7)) - k;
        while (m < 1) (m += 12), y--;
        return y + "-" + String(m).padStart(2, "0");
    };
    const M2 = ymAgo(2);
    const M1 = ymAgo(1);
    let n = 0;
    const sell = (qty, who, phone, b) =>
        lc("completeSale", { client_ref: "bd-" + ++n, lines: [{ variant_id: LV, qty }], payments: [{ method: "cash", amount: 1180 * qty }], salesman_id: who, customer: phone ? { phone } : undefined }, LT, b).data;
    const move = (tab, field, id, at) => {
        X.resetReqCache_();
        const row = X.rows_(tab).find((r) => r.id === id);
        row[field] = at;
        X.updateRows_(tab, [row]);
        X.resetReqCache_();
    };
    const a1 = sell(2, sp1, "9833300001", 1); // two months ago, Board One, a new customer
    const w1 = sell(1, 0, "", 1); // two months ago, the owner, a walk-in
    lc("returnItems", { sale_id: a1.sale.id, items: [{ sale_item_id: a1.items[0].id, qty: 1, restock: true }], refund_method: "cash", reason: "Wrong size" });
    X.resetReqCache_();
    const retId = X.rows_("Returns").find((r) => r.sale_id === a1.sale.id).id;
    const a2 = sell(1, sp1, "9833300001", 1); // last month, Board One, the same customer
    const b1 = sell(1, sp2, "9833300002", 1); // last month, Board Two Sp, a new customer
    const b2 = sell(1, sp2, "", B2); // last month, Board Two Sp at the other branch
    sell(1, sp1, "9833300003", 1); // today, Board One
    const rv = lc("addReview", { phone: "9833300009", sample: true, salesman_id: sp2 }).data; // a review by Board Two Sp
    const rvM = lc("addReview", { phone: "9833300008" }, LM).data; // the manager took one, and sold nothing
    move("Sales", "date", a1.sale.id, M2 + "-10 11:00:00");
    move("Sales", "date", w1.sale.id, M2 + "-11 11:00:00");
    move("Returns", "at", retId, M1 + "-05 11:00:00");
    move("Sales", "date", a2.sale.id, M1 + "-08 11:00:00");
    move("Sales", "date", b1.sale.id, M1 + "-12 11:00:00");
    move("Sales", "date", b2.sale.id, M1 + "-12 12:00:00");
    move("Reviews", "at", rv.id, M2 + "-15 12:00:00");
    move("Reviews", "at", rvM.id, M1 + "-20 12:00:00");

    const range = { from: M2 + "-01", to: T0 };
    const perf = (t, b) => lc("report", Object.assign({ type: "performance" }, range), t, b).data;
    const board = (t, b) => lc("report", Object.assign({ type: "salesman_performance" }, range), t, b).data.rows;
    const F = ["bills", "items", "new_customers", "sales", "returns", "net", "avg_bill", "reviews", "samples"];
    const sameAs = (people, rows) =>
        people.length === rows.length && rows.every((r) => { const q = people.find((x) => x.salesman_id === r.salesman_id); return q && q.name === r.name && F.every((k) => q[k] === r[k]); });
    const who = (people, id) => people.find((x) => x.salesman_id === id);
    const p1 = perf();
    check("leaderboard in Performance = Reports → Salespeople for the same dates, person by person", sameAs(p1.people, board()) && p1.people.length === 4, { perf: p1.people, board: board() });
    check("...ranked by net sales", p1.people.every((x, i, a) => !i || a[i - 1].net >= x.net), p1.people.map((x) => x.net));
    check("...the return taken off the one whose bill it was; new customers once each", who(p1.people, sp1).returns === 1180 && who(p1.people, sp1).new_customers === 2 && who(p1.people, sp1).bills === 3, who(p1.people, sp1));
    check("...someone who only took a Google review is listed", who(p1.people, mgrId) && who(p1.people, mgrId).bills === 0 && who(p1.people, mgrId).reviews === 1, who(p1.people, mgrId));
    const p2 = perf();
    check("opened again: the finished months' people come from what was kept, the same leaderboard", p2.kept >= 1 && JSON.stringify(p2.people) === JSON.stringify(p1.people), p2.kept);
    const keptM2 = JSON.parse(X.PropertiesService.getScriptProperties().getProperty("mt1_1_" + M2));
    check("...kept per person: [id, name, bills, items, new customers, sales, returns]", Array.isArray(keptM2.people) && keptM2.people.some((x) => x[0] === sp1 && x[2] === 1 && x[5] === 2360), keptM2.people);
    lc("setReviewCounted", { id: rv.id, counted: false });
    const p3 = perf();
    check("a kept month's review marked 'Doesn't count' leaves the leaderboard at once (reviews are never kept)", who(p3.people, sp2).reviews === 0 && who(p3.people, sp2).samples === 0 && p3.kept === p2.kept && sameAs(p3.people, board()), who(p3.people, sp2));
    // a month kept before the leaderboard was added (no people in it) is worked out again
    X.PropertiesService.getScriptProperties().setProperty("mt1_1_" + M2, JSON.stringify(Object.assign({}, keptM2, { people: undefined })));
    const p4 = perf();
    check("...a kept month without people is worked out again, and kept with them", p4.kept === p2.kept - 1 && sameAs(p4.people, board()) && Array.isArray(JSON.parse(X.PropertiesService.getScriptProperties().getProperty("mt1_1_" + M2)).people), p4.kept);
    check("a manager's leaderboard is their branch's: the other branch's bill isn't in it", who(perf(LM).people, sp2).bills === 1 && sameAs(perf(LM).people, board(LM)));
    const allP = perf(LT, 0);
    check("All branches: everyone, every branch, = Reports → Salespeople for All branches", who(allP.people, sp2).bills === 2 && sameAs(allP.people, board(LT, 0)), who(allP.people, sp2));

    // Google reviews tiles: Home today and this month, Performance's totals and months
    const sp1Tok = lEnv.call("login", { email: "bd-sp1@x.in", password: "shop-pass-1" }).data.token;
    const t1 = lc("addReview", { phone: "9833300007", sample: true, salesman_id: sp1 }).data; // today, Board One, a sample given
    lc("addReview", { phone: "9833300006", salesman_id: sp2 }); // today, Board Two Sp
    const sumOf = (rows, k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
    const dash = lc("dashboard", {}).data;
    check("Home today: Google reviews and samples = the Today leaderboard's; last month's review isn't in it",
        dash.today.reviews === 2 && dash.today.samples === 1 && dash.today.reviews === sumOf(dash.leaderboard.today, "reviews") && dash.today.samples === sumOf(dash.leaderboard.today, "samples"), dash.today);
    check("Home this month: = the This month leaderboard's",
        dash.month_reviews === 2 && dash.month_samples === 1 && dash.month_reviews === sumOf(dash.leaderboard.month, "reviews") && dash.month_samples === sumOf(dash.leaderboard.month, "samples"), [dash.month_reviews, dash.month_samples]);
    const spDash = lc("dashboard", {}, sp1Tok).data;
    check("a salesperson's Home: today's reviews are their own, and no month figures", spDash.today.reviews === 1 && spDash.today.samples === 1 && !("month_reviews" in spDash), spDash.today);
    const pr = perf();
    const gr = lc("report", Object.assign({ type: "google_reviews" }, range)).data.totals;
    check("Performance: Google reviews and samples = Reports → Google reviews (counted) for the same dates, and = the leaderboard's",
        pr.totals.reviews === gr.reviews && pr.totals.samples === gr.samples && pr.totals.reviews === sumOf(pr.people, "reviews") && pr.totals.reviews === 3, { perf: [pr.totals.reviews, pr.totals.samples], report: gr });
    check("...the months add up to it", sumOf(pr.months, "reviews") === pr.totals.reviews && sumOf(pr.months, "samples") === pr.totals.samples, pr.months.map((x) => [x.month, x.reviews, x.samples]));
    lc("setReviewCounted", { id: t1.id, counted: false });
    const pr2 = perf();
    check("...'Doesn't count' takes it out at once, on Home too", pr2.totals.reviews === pr.totals.reviews - 1 && pr2.totals.samples === pr.totals.samples - 1 && lc("dashboard", {}).data.today.reviews === 1);
    check("...a manager's is their branch's", perf(LM).totals.reviews === lc("report", Object.assign({ type: "google_reviews" }, range), LM).data.totals.reviews);

    // a request can't date a bill (dispatch_ drops "_" keys): otherwise a bill could land in a kept month
    const dated = lc("completeSale", { client_ref: "bd-at", lines: [{ variant_id: LV, qty: 1 }], payments: [{ method: "cash", amount: 1180 }], _at: M2 + "-03 10:00:00" }, sp1Tok).data;
    check("a salesperson's sale sent with a past _at is dated now", dated && dated.sale.date.slice(0, 10) === T0, dated && dated.sale.date);
    const swap = lc("exchange", { client_ref: "bd-ex", sale_id: dated.sale.id, items: [{ sale_item_id: dated.items[0].id, qty: 1, restock: true }], reason: "Wrong size",
        lines: [{ variant_id: LV, qty: 1 }], payments: [], refund_method: "cash", _at: M2 + "-03 10:00:00" }, sp1Tok);
    check("...and so is an exchange's new bill", swap.success && swap.data.sale.date.slice(0, 10) === T0, swap.message || swap.data.sale.date);
    check("...so the kept months are as they were", perf().months.find((x) => x.month === M2).bills === p1.months.find((x) => x.month === M2).bills);
}

// ---- "Fill up to": a low item says how many to put back on the shelf (max_level − stock) ----
{
    const fEnv = createEnv();
    fEnv.ctx.setupSheets();
    const fPwd = /Password: (\S+)/.exec(fEnv.alerts.pop())[1];
    const FT = fEnv.call("login", { email: "owner@groovy.test", password: fPwd }).data.token;
    const oc = (a, p, b) => fEnv.call(a, p, FT, b);
    const fCat = oc("bootstrap", {}).data.catalog.categories[0].id;
    const size = (o) => Object.assign({ size_label: "50ml", mrp: 500, sell_price: 450, barcode: "FL1", reorder_level: 10 }, o);
    const save = (v, id) => oc("saveProduct", { id, name: "Fill Test", category_id: fCat, gst_rate: 18, variants: [v] }, 1);
    const fv = (code) => oc("getCatalog", {}, 1).data.variants.find((v) => v.barcode === (code || "FL1"));

    const r0 = save(size({ cost: 200, opening_stock: 8, max_level: 30 }));
    check("Fill up to: a size saves with one", r0.success, r0.message);
    const PID = r0.data.id;
    const FV = fv().id;
    check("...and the catalogue carries it", fv().max_level === 30 && fv().reorder_level === 10, fv());
    const old = save(size({ id: FV, sell_price: 440 }), PID);
    check("a save from an older app (no max_level sent) keeps it", old.success && fv().max_level === 30 && fv().sell_price === 440, fv());
    const atAlert = save(size({ id: FV, max_level: 10 }), PID);
    check("Fill up to at the low alert is refused, and nothing changes", /Fill up to must be more than the low stock alert \(50ml\)/.test(atAlert.message) && fv().max_level === 30, atAlert.message);
    check("...below it too", !save(size({ id: FV, max_level: 4 }), PID).success && fv().max_level === 30);
    check("...and a negative one", /cannot be negative/.test(save(size({ id: FV, max_level: -1, reorder_level: 0 }), PID).message));
    check("with no low alert any Fill up to is allowed", save(size({ id: FV, reorder_level: 0, max_level: 5 }), PID).success && fv().max_level === 5);
    check("blank clears it (0 = not set)", save(size({ id: FV, max_level: "" }), PID).success && fv().max_level === 0 && fv().reorder_level === 10);
    check("set again", save(size({ id: FV, max_level: 30 }), PID).success && fv().max_level === 30);

    // Home's low-stock list: 8 left, alert 10, fill up to 30 → put back 22
    const low = (b, id) => oc("dashboard", {}, b).data.low_stock.find((x) => x.variant_id === (id || FV));
    check("Home: 8 left, alert 10, Fill up to 30 → fill 22", low(1) && low(1).stock_qty === 8 && low(1).fill === 22 && low(1).max_level === 30, low(1));
    check("...a shop with one branch: 'All branches' is that one shelf", low(0) && low(0).fill === 22, low(0));
    const B2 = oc("saveBranch", { name: "Second Shop", code: "S2" }).data.id;
    check("...two branches: 'All branches' adds up two shelves, so no fill number", low(0) && low(0).fill === undefined, low(0));
    check("...out of stock at the second branch → fill 30", low(B2) && low(B2).stock_qty === 0 && low(B2).fill === 30, low(B2));
    oc("adjustStock", { variant_id: FV, mode: "set", qty: 11 }, 1);
    check("above the alert: not low, so no fill", !low(1));
    oc("adjustStock", { variant_id: FV, mode: "set", qty: 10 }, 1);
    check("at the alert: low, fill 20", low(1) && low(1).fill === 20, low(1));
    const lp = oc("saveProduct", { name: "Fill Loose", category_id: fCat, gst_rate: 18, sale_type: "loose", variants: [{ mrp: 30, sell_price: 25, opening_stock: 60.5, reorder_level: 100, max_level: 500, barcode: "FL2" }] }, 1);
    check("loose attar: 60.5 ml of 500 → fill 439.5 ml", lp.success && low(1, fv("FL2").id) && low(1, fv("FL2").id).fill === 439.5, low(1, fv("FL2").id));
    check("stock below zero is an empty shelf: fill = Fill up to", fEnv.ctx.fillQty_({ max_level: 30, reorder_level: 10 }, -2) === 30 && fEnv.ctx.fillQty_({ max_level: 0, reorder_level: 10 }, 3) === 0);

    // Day close: the sold item to refill says how many
    oc("adjustStock", { variant_id: FV, mode: "set", qty: 8 }, 1);
    const sold = oc("completeSale", { client_ref: "fill-1", lines: [{ variant_id: FV, qty: 1 }], payments: [{ method: "cash", amount: 1000 }] }, 1);
    check("Fill up to: a sale goes through", sold.success, sold.message);
    const dcItem = (b) => oc("report", { type: "day_close" }, b).data.items.find((i) => i.variant_id === FV);
    check("Day close: sold, 7 left → refill, fill 23", dcItem(1) && dcItem(1).refill && dcItem(1).stock_left === 7 && dcItem(1).fill === 23 && dcItem(1).max_level === 30, dcItem(1));
    check("...'All branches' (two shops): still refill, no fill number", dcItem(0) && dcItem(0).refill && dcItem(0).fill === 0, dcItem(0));
    const mail = fEnv.ctx.dayCloseMail_(oc("report", { type: "day_close" }, 1).data, {}, { salesperson: "", footer: "" });
    check("the day-close email says REFILL 23", /<< REFILL 23\b/.test(mail.text) && />REFILL 23</.test(mail.html), mail.text);

    // who is told how many to fill: the owner, managers and stock movers — not a salesperson, who can
    // neither Stock In nor Transfer (they still see what is low or out)
    const mkUser = (name, email, role) => oc("saveUser", { name, email, role, password: "shop-pass-1", branch_id: 1, branch_ids: [1, B2] });
    [["Fill Seller", "fill-sp@x.in", "salesperson"], ["Fill Manager", "fill-mg@x.in", "manager"], ["Fill Mover", "fill-mv@x.in", "stock_mover"]].forEach((u) => mkUser(u[0], u[1], u[2]));
    const as = (email) => {
        const t = fEnv.call("login", { email, password: "shop-pass-1" }).data.token;
        return (a, p, b) => fEnv.call(a, p, t, b === undefined ? 1 : b);
    };
    const sp = as("fill-sp@x.in");
    const mg = as("fill-mg@x.in");
    const mv = as("fill-mv@x.in");
    const spSold = sp("completeSale", { client_ref: "fill-sp-1", lines: [{ variant_id: FV, qty: 1 }], payments: [{ method: "cash", amount: 1000 }] });
    check("salesperson: sells it as before", spSold.success, spSold.message);
    const spVar = sp("getCatalog", {}).data.variants.find((v) => v.id === FV);
    check("salesperson: the catalogue carries no Fill up to (as with cost), the rest as before", spVar && !("max_level" in spVar) && spVar.reorder_level === 10 && spVar.stock_qty === 6, spVar);
    check("...nor does the app's first load", sp("bootstrap", {}).data.catalog.variants.every((v) => !("max_level" in v)));
    const spLow = sp("dashboard", {}).data.low_stock.find((x) => x.variant_id === FV);
    check("salesperson: Home still lists it as low, with no max_level or fill", spLow && spLow.stock_qty === 6 && !("fill" in spLow) && !("max_level" in spLow), spLow);
    const spDc = sp("report", { type: "day_close" }).data;
    const spItem = spDc.items.find((i) => i.variant_id === FV);
    check("salesperson: their day close says refill, with no number", spItem && spItem.refill && !("fill" in spItem) && !("max_level" in spItem), spItem);
    const spMail = fEnv.ctx.dayCloseMail_(spDc, {}, { salesperson: "Fill Seller", footer: "" });
    check("...and so does its email copy", /<< REFILL$/m.test(spMail.text) && !/REFILL \d/.test(spMail.text) && />REFILL</.test(spMail.html), spMail.text);
    const mgLow = mg("dashboard", {}).data.low_stock.find((x) => x.variant_id === FV);
    check("manager: Home has the fill (30 − 6 = 24)", mgLow && mgLow.fill === 24 && mgLow.max_level === 30, mgLow);
    check("manager: the catalogue carries Fill up to", mg("getCatalog", {}).data.variants.find((v) => v.id === FV).max_level === 30);
    check("manager: the day close has the fill", mg("report", { type: "day_close" }).data.items.find((i) => i.variant_id === FV).fill === 24);
    check("stock mover: the catalogue carries Fill up to (moving stock to where it is short is their job)", mv("getCatalog", {}).data.variants.find((v) => v.id === FV).max_level === 30);
    fEnv.mails.length = 0;
    fEnv.ctx.sendBranchDayCloses_(false, "test");
    check("the nightly email (sent as the owner) still says how many: REFILL 24", fEnv.mails.some((m) => /<< REFILL 24\b/.test(m.body || "")), fEnv.mails.map((m) => m.subject));

    // import: a blank cell keeps it; a value changes it; a bad pair skips the row
    const imp = (o) => oc("importCatalog", { rows: [Object.assign({ brand: "", product: "Fill Test", size_label: "50ml", barcode: "FL1" }, o)] }, 1).data;
    const i1 = imp({ max_level: "" });
    check("import: blank max_level keeps it, nothing to update", i1.unchanged === 1 && !i1.errors.length && fv().max_level === 30, i1);
    const i2 = imp({ max_level: "40" });
    check("import: a value updates it", i2.updated === 1 && fv().max_level === 40, i2);
    const i3 = imp({ max_level: "5" });
    check("import: Fill up to under the alert skips the row with the reason", i3.errors.length === 1 && /Fill up to must be more/.test(i3.errors[0].message) && fv().max_level === 40, i3);
    const i4 = imp({ reorder_level: "50" });
    check("import: an alert raised above the saved Fill up to is refused too", i4.errors.length === 1 && fv().reorder_level === 10, i4);
    const i5 = imp({ reorder_level: "", reorder_fallback: 2 });
    check("import: a website-style row (no max_level column) leaves it alone", i5.unchanged === 1 && fv().max_level === 40, i5);
    const i6 = oc("importCatalog", { rows: [{ brand: "", product: "Fill Test", category: "Eau De Parfum", size_label: "100ml", sell_price: 800, barcode: "FL3", reorder_level: 3, max_level: 12 }, { brand: "", product: "Fill Test", category: "Eau De Parfum", size_label: "10ml", sell_price: 100, barcode: "FL4" }] }, 1).data;
    check("import: new sizes take the file's Fill up to, or none", i6.variants === 2 && fv("FL3").max_level === 12 && fv("FL4").max_level === 0, i6);

    // a Sheet from before this version (no max_level, nor sold_at, added after it): asks for Setup; Setup
    // adds both columns; every size reads "not set"
    const vSh = fEnv.ss.getSheetByName("Variants");
    const vKeys = Object.keys(require("vm").runInContext("SCHEMA.Variants", fEnv.ctx));
    const col = vKeys.indexOf("max_level") + 1;
    check("max_level is followed only by sold_at (Setup adds columns only at the end)", vKeys.slice(col - 1).join() === "max_level,sold_at", vKeys);
    const rng = vSh.getRange(1, col, vSh.getLastRow(), 2);
    rng.setValues(rng.getValues().map(() => ["", ""]));
    const stale = oc("dashboard", {}, 1);
    check("a Sheet without the column asks for Setup", !stale.success && stale.code === "SETUP", stale);
    fEnv.ctx.setupSheets();
    check(
        "Setup adds the columns back, and sizes read as not set",
        vSh.getRange(1, col).getValue() === "max_level" && vSh.getRange(1, col + 1).getValue() === "sold_at" && low(1) && low(1).max_level === 0 && low(1).fill === 0,
        low(1),
    );
}

// ---- Home's low-stock card, most to fill first: the order of the app's Low stock list (byFill, lib/catalog.js) ----
{
    const oEnv = createEnv();
    oEnv.ctx.setupSheets();
    const oPwd = /Password: (\S+)/.exec(oEnv.alerts.pop())[1];
    const OT = oEnv.call("login", { email: "owner@groovy.test", password: oPwd }).data.token;
    const oc = (a, p, b) => oEnv.call(a, p, OT, b === undefined ? 1 : b);
    const oCat = oc("bootstrap", {}).data.catalog.categories[0].id;
    oc("saveSettings", { settings: { allow_negative_stock: "yes" } });
    const names = [];
    const mk = (name, sizes) => {
        names.push(name);
        const r = oc("saveProduct", {
            name, category_id: oCat, gst_rate: 18,
            variants: sizes.map((s, i) => Object.assign({ size_label: "50ml", size_ml: 50, mrp: 500, sell_price: 450, barcode: "LO-" + name.replace(/\W/g, "") + i, reorder_level: 5 }, s)),
        });
        if (!r.success) throw new Error(name + ": " + r.message);
    };
    // stock, low alert, Fill up to → fill at this branch
    mk("Big Fill", [{ opening_stock: 3, reorder_level: 10, max_level: 40 }]); // 3 left → 37
    mk("Mid Low", [{ opening_stock: 8, reorder_level: 10, max_level: 30 }]); // 8 left → 22
    mk("Zed Below", [{ max_level: 22 }]); // below zero (made so just below) → 22, an empty shelf
    mk("Alpha Out", [{ max_level: 22 }]); // none → 22
    mk("Small Fill", [{ opening_stock: 5, reorder_level: 5, max_level: 10 }]); // 5 left → 5
    mk("No Max Low", [{ opening_stock: 3 }]); // low, no Fill up to → 0
    mk("No Max Out", [{}]); // out, no Fill up to → 0
    mk("Twin", [{ size_label: "100ml", size_ml: 100, reorder_level: 0 }, { size_label: "50ml", size_ml: 50, reorder_level: 0 }]); // out, 100ml saved first
    const zed = oc("getCatalog", {}).data.variants.find((v) => v.barcode === "LO-ZedBelow0").id;
    check("low order: stock can be taken below zero for the test", oc("adjustStock", { variant_id: zed, mode: "remove", qty: 2 }).success);

    const mine = (x) => names.indexOf(x.name) >= 0;
    const card = (b, as) => (as || oc)("dashboard", {}, b).data;
    const order = (b, as) => card(b, as).low_stock.filter(mine).map((x) => x.name + " " + x.size);
    const ownerHere = order(1);
    check("Home's low list (owner, one branch): most to fill first; equal fills emptiest first (below zero = empty), then A–Z; no Fill up to last, emptiest first, then A–Z, then size",
        ownerHere.join() === ["Big Fill 50ml", "Alpha Out 50ml", "Zed Below 50ml", "Mid Low 50ml", "Small Fill 50ml", "No Max Out 50ml", "Twin 50ml", "Twin 100ml", "No Max Low 50ml"].join(), ownerHere);

    // a salesperson is never sent Fill up to: emptiest first, as before
    oc("saveUser", { name: "Order Seller", email: "order-sp@x.in", role: "salesperson", password: "shop-pass-1", branch_id: 1, branch_ids: [1] });
    const spTok = oEnv.call("login", { email: "order-sp@x.in", password: "shop-pass-1" }).data.token;
    const sp = (a, p, b) => oEnv.call(a, p, spTok, b === undefined ? 1 : b);
    const emptiest = ["Alpha Out 50ml", "No Max Out 50ml", "Twin 50ml", "Twin 100ml", "Zed Below 50ml", "Big Fill 50ml", "No Max Low 50ml", "Small Fill 50ml", "Mid Low 50ml"].join();
    check("...a salesperson's (no fill): emptiest first, then A–Z", order(1, sp).join() === emptiest && card(1, sp).low_stock.every((x) => !("fill" in x)), order(1, sp));

    // two branches: each shelf has its own order; "All branches" has no fill, so emptiest first
    const B2 = oc("saveBranch", { name: "Order Shop", code: "OS" }).data.id;
    const ownerB2 = order(B2);
    check("...at the second branch (none of anything): the biggest Fill up to first",
        ownerB2.join() === ["Big Fill 50ml", "Mid Low 50ml", "Alpha Out 50ml", "Zed Below 50ml", "Small Fill 50ml", "No Max Low 50ml", "No Max Out 50ml", "Twin 50ml", "Twin 100ml"].join(), ownerB2);
    const allB = card(0);
    check("...'All branches' (two shelves, no fill): emptiest first, as before", order(0).join() === emptiest && allB.low_stock.every((x) => !("fill" in x)), order(0));

    // the card's 15 are taken after the order: a big fill shows even with more than 15 empty shelves
    for (let i = 1; i <= 16; i++) mk("Empty " + String(i).padStart(2, "0"), [{ reorder_level: 0 }]);
    const many = card(1);
    const top = many.low_stock.map((x) => x.name);
    check("...with 16 more empty ones (no Fill up to): the card still starts with the 5 to fill, then empty ones A–Z",
        many.low_stock.length === 15 && many.low_stock_count === 25 && top.slice(0, 6).join() === "Big Fill,Alpha Out,Zed Below,Mid Low,Small Fill,Empty 01" && top[14] === "Empty 10", top);
    const spMany = card(1, sp).low_stock;
    check("...a salesperson's card: empty shelves only (emptiest first, as before)", spMany.length === 15 && spMany.every((x) => x.stock_qty <= 0), spMany.map((x) => x.name + ":" + x.stock_qty));
}

// ---- "Sold at": a size only some branches sell is not shown, nor called out of stock, where it isn't sold ----
{
    const sEnv = createEnv();
    sEnv.ctx.setupSheets();
    const sPwd = /Password: (\S+)/.exec(sEnv.alerts.pop())[1];
    const ST = sEnv.call("login", { email: "owner@groovy.test", password: sPwd }).data.token;
    const oc = (a, p, b) => sEnv.call(a, p, ST, b === undefined ? 1 : b);
    const sCat = oc("bootstrap", {}).data.catalog.categories[0].id;
    const KD = 1;
    const KN = oc("saveBranch", { name: "Kalyani Nagar", code: "KN" }).data.id;
    oc("saveBranch", { id: KD, name: "Kondhwa", code: "" });
    const cv = (code, b) => oc("getCatalog", {}, b).data.variants.find((v) => v.barcode === code);
    const stored = (code) => {
        sEnv.ctx.resetReqCache_();
        return sEnv.ctx.rows_("Variants").find((v) => v.barcode === code);
    };
    const stockAt = (code, b) => {
        sEnv.ctx.resetReqCache_();
        return sEnv.ctx.stockOf_(stored(code).id, b);
    };

    // Agarbatti: the 1 pack only at Kondhwa, the 2 pack everywhere (no ticks sent: a new size is sold everywhere)
    const pack = (code, label, o) => Object.assign({ size_label: label, mrp: 100, sell_price: 90, barcode: code, reorder_level: 3 }, o);
    const r0 = oc("saveProduct", { name: "Agarbatti", category_id: sCat, gst_rate: 5, variants: [pack("SA1", "1 pack", { opening_stock: 10, sold_at: [KD] }), pack("SA2", "2 pack", { opening_stock: 10 })] });
    check("Sold at: a size saves as Kondhwa only", r0.success && stored("SA1").sold_at === String(KD), r0.message);
    check("...a new size with no ticks sent is sold everywhere (stored blank)", stored("SA2").sold_at === "");
    check("...the catalogue carries sold_at only where it is set", cv("SA1").sold_at === String(KD) && !("sold_at" in cv("SA2")), [cv("SA1"), cv("SA2")]);
    const PID = r0.data.id;
    const ids = { SA1: stored("SA1").id, SA2: stored("SA2").id };
    const save = (o1, o2) => oc("saveProduct", { id: PID, name: "Agarbatti", category_id: sCat, gst_rate: 5, variants: [pack("SA1", "1 pack", Object.assign({ id: ids.SA1 }, o1)), pack("SA2", "2 pack", Object.assign({ id: ids.SA2 }, o2))] });
    check("a save from an older app (no sold_at sent) keeps it", save({ sell_price: 85 }).success && stored("SA1").sold_at === String(KD) && stored("SA1").sell_price === 85);
    check("every branch ticked is stored blank: a branch opened later sells it too", save({ sold_at: [KD, KN] }).success && stored("SA1").sold_at === "");
    const none = save({ sold_at: [] });
    check("no branch ticked is refused, and nothing changes", /Tick at least one branch that sells 1 pack\. To stop selling it everywhere, hide it instead/.test(none.message) && stored("SA1").sold_at === "", none.message);
    check("an unknown branch is refused", /Unknown branch \(id 99\)/.test(save({ sold_at: [99] }).message) && stored("SA1").sold_at === "");
    check("ticks as stored ('1') are taken too", save({ sold_at: String(KD) }).success && stored("SA1").sold_at === String(KD));
    const notHere = (r) => /Agarbatti 1 pack is not sold at Kalyani Nagar\. Tick Kalyani Nagar for it in the product first\./.test(r.message);

    // Home's low-stock list: at Kalyani Nagar the 1 pack is not low, it isn't sold there; the 2 pack is out
    const low = (b, code) => oc("dashboard", {}, b).data.low_stock.find((x) => x.variant_id === ids[code]);
    check("Home at Kalyani Nagar: a size it doesn't sell is not listed as out of stock", !low(KN, "SA1"));
    check("...one it does sell is, as before", low(KN, "SA2") && low(KN, "SA2").stock_qty === 0);
    check("...Kondhwa (10 left) lists neither, as before", !low(KD, "SA1") && !low(KD, "SA2"));

    // Stock In and transfers bring stock only into a branch that sells the size; nothing is half-done
    const batches = () => (sEnv.ctx.resetReqCache_(), sEnv.ctx.rows_("Stock_In_Batches").length);
    const b0 = batches();
    const in1 = oc("stockIn", { lines: [{ variant_id: ids.SA2, qty: 2 }, { variant_id: ids.SA1, qty: 5 }] }, KN);
    check("Stock In at Kalyani Nagar of the Kondhwa-only size is refused, with how to fix it", !in1.success && notHere(in1), in1.message);
    check("...and the other line in it is not taken in either", stockAt("SA2", KN) === 0 && stockAt("SA1", KN) === 0 && batches() === b0);
    check("Stock In of the size it does sell goes through", oc("stockIn", { lines: [{ variant_id: ids.SA2, qty: 2 }] }, KN).success && stockAt("SA2", KN) === 2);
    check("Stock In at Kondhwa of the Kondhwa-only size goes through", oc("stockIn", { lines: [{ variant_id: ids.SA1, qty: 1 }] }, KD).success && stockAt("SA1", KD) === 11);
    const tr1 = oc("transferStock", { to_branch_id: KN, lines: [{ variant_id: ids.SA2, qty: 1 }, { variant_id: ids.SA1, qty: 2 }] }, KD);
    check("a transfer to a branch that doesn't sell the size is refused, nothing moved", !tr1.success && notHere(tr1) && stockAt("SA1", KD) === 11 && stockAt("SA2", KD) === 10, tr1.message);
    check("a transfer of what it does sell goes through", oc("transferStock", { to_branch_id: KN, lines: [{ variant_id: ids.SA2, qty: 1 }] }, KD).success && stockAt("SA2", KN) === 3);

    // selling: never at a branch that doesn't sell it — even with negative stock allowed
    const sell = (b, code, qty, ref) => oc("completeSale", { client_ref: ref, lines: [{ variant_id: ids[code] || stored(code).id, qty }], payments: [{ method: "cash", amount: 1000 }] }, b);
    const s1 = sell(KN, "SA1", 1, "sold-at-1");
    check("a bill at Kalyani Nagar for the Kondhwa-only size is refused", !s1.success && /Agarbatti 1 pack is not sold at Kalyani Nagar$/.test(s1.message), s1.message);
    oc("saveSettings", { settings: { allow_negative_stock: "yes" } });
    const s2 = sell(KN, "SA1", 1, "sold-at-2");
    check("...also with negative stock allowed", !s2.success && /is not sold at Kalyani Nagar$/.test(s2.message), s2.message);
    check("...while a size it sells may still go below zero there, as before", sell(KN, "SA2", 4, "sold-at-3").success && stockAt("SA2", KN) === -1);
    check("Kondhwa sells the 1 pack as before", sell(KD, "SA1", 1, "sold-at-4").success && stockAt("SA1", KD) === 10);

    // leftover stock: Kalyani Nagar stops selling a size it still has — those stay on sale there until gone
    save({ sold_at: [KD, KN] });
    oc("transferStock", { to_branch_id: KN, lines: [{ variant_id: ids.SA1, qty: 3 }] }, KD);
    check("leftover: Kalyani Nagar has 3, then stops selling the size", save({ sold_at: [KD] }).success && stockAt("SA1", KN) === 3 && stored("SA1").sold_at === String(KD));
    const left = cv("SA1", KN);
    check("...the catalogue still has it there, with its 3 and where it is sold (the app shows it while some are left)", left && left.stock_qty === 3 && left.sold_at === String(KD), left);
    check("...1 of them sells", sell(KN, "SA1", 1, "sold-at-5").success && stockAt("SA1", KN) === 2);
    const s6 = sell(KN, "SA1", 3, "sold-at-6");
    check("...but never more than are left, negative stock allowed or not", !s6.success && /Only 2 pcs of Agarbatti 1 pack in stock at Kalyani Nagar/.test(s6.message), s6.message);
    check("...2 left, at or under the low alert of 3: still not listed as low there (no refill for it)", !low(KN, "SA1"));
    const dc = oc("report", { type: "day_close" }, KN).data.items.find((i) => i.variant_id === ids.SA1);
    check("...Day close lists it as sold, with no refill and no fill", dc && dc.qty === 1 && dc.stock_left === 2 && dc.refill === false && !dc.fill, dc);
    const dcKD = oc("report", { type: "day_close" }, KD).data.items.find((i) => i.variant_id === ids.SA1);
    check("...Kondhwa's Day close as before", dcKD && dcKD.qty === 1 && dcKD.refill === false);
    const sv = (b, code) => oc("report", { type: "stock_valuation" }, b).data.items.find((i) => i.barcode === code);
    check("Stock value at Kalyani Nagar lists the leftover (2 still worth money)", sv(KN, "SA1") && sv(KN, "SA1").stock_qty === 2);
    check("...a transfer back out of a branch that doesn't sell it is allowed (that is how leftovers go back)", oc("transferStock", { to_branch_id: KD, lines: [{ variant_id: ids.SA1, qty: 2 }] }, KN).success && stockAt("SA1", KN) === 0);
    // Kondhwa: 10 opening + 1 in − 1 sold − 3 sent + 2 back = 9
    check("...and once none are left there, it is gone from Stock value there", !sv(KN, "SA1") && sv(KD, "SA1").stock_qty === 9);
    check("...sizes it sells stay listed, none left or not", sv(KN, "SA2") !== undefined);
    check("'All branches' shows it as always", sv(0, "SA1") && sv(0, "SA1").stock_qty === 9 && !low(0, "SA1"));
    const sp = oc("saveUser", { name: "Sold Seller", email: "sold-sp@x.in", role: "salesperson", password: "shop-pass-1", branch_id: KN, branch_ids: [KN] });
    const spT = sp.success && sEnv.call("login", { email: "sold-sp@x.in", password: "shop-pass-1" }).data.token;
    check("a salesperson's catalogue carries sold_at too (their app hides it)", sEnv.call("getCatalog", {}, spT, KN).data.variants.find((v) => v.id === ids.SA1).sold_at === String(KD));
    oc("saveSettings", { settings: { allow_negative_stock: "no" } });

    // opening stock is brought in where the product is added: a branch that sells it, or nothing is saved
    const op = oc("saveProduct", { name: "Dhoop", category_id: sCat, gst_rate: 5, variants: [pack("SD1", "1 box", { opening_stock: 5, sold_at: [KD] })] }, KN);
    check("opening stock at a branch that doesn't sell the new size is refused, and nothing is saved", !op.success && /Dhoop 1 box is not sold at Kalyani Nagar/.test(op.message) && !stored("SD1") && !oc("getCatalog", {}).data.products.some((p) => p.name === "Dhoop"), op.message);
    check("...with no opening stock it saves", oc("saveProduct", { name: "Dhoop", category_id: sCat, gst_rate: 5, variants: [pack("SD1", "1 box", { sold_at: [KD] })] }, KN).success && stored("SD1").sold_at === String(KD));

    // import: names as Export writes them, "all", blank keeps, an unknown name skips the row
    const imp = (o, b) => oc("importCatalog", { rows: [Object.assign({ brand: "", product: "Agarbatti", size_label: "2 pack", barcode: "SA2" }, o)] }, b).data;
    const i1 = imp({ sold_at: "Kondhwa" });
    check("import: sold_at 'Kondhwa' updates the size", i1.updated === 1 && stored("SA2").sold_at === String(KD), i1);
    const i2 = imp({ sold_at: "" });
    check("import: a blank cell keeps it", i2.unchanged === 1 && stored("SA2").sold_at === String(KD), i2);
    check("import: a file without the column keeps it", imp({}).unchanged === 1 && stored("SA2").sold_at === String(KD));
    const i3 = imp({ sold_at: "kondhwa; KALYANI NAGAR" });
    check("import: every branch named (any case, ; between) is stored blank", i3.updated === 1 && stored("SA2").sold_at === "", i3);
    imp({ sold_at: "Kalyani Nagar" });
    const i4 = imp({ sold_at: "All" });
    check("import: 'all' is every branch", i4.updated === 1 && stored("SA2").sold_at === "", i4);
    const i5 = imp({ sold_at: "Kondhwa, Baner" });
    check("import: an unknown branch skips the row with the reason, nothing changes", i5.errors.length === 1 && /Unknown branch "Baner" in sold_at/.test(i5.errors[0].message) && stored("SA2").sold_at === "", i5);
    const i6 = oc("importCatalog", { rows: [
        { brand: "", product: "Agarbatti", category: "Incense Sticks", size_label: "5 pack", sell_price: 400, barcode: "SA5", sold_at: "Kalyani Nagar", opening_stock: 4 },
        { brand: "", product: "Agarbatti", category: "Incense Sticks", size_label: "10 pack", sell_price: 700, barcode: "SA10", sold_at: "Kalyani Nagar" },
    ] }, KD).data;
    check("import: a new size with opening stock at a branch that doesn't sell it skips that row; the other is added with its branches", i6.variants === 1 && i6.errors.length === 1 && /Agarbatti 5 pack is not sold at Kondhwa/.test(i6.errors[0].message) && !stored("SA5") && stored("SA10").sold_at === String(KN), i6);

    // import: a branch name that itself holds a comma is still read as one branch
    oc("saveBranch", { id: KD, name: "Kondhwa, Pune", code: "" });
    const c1 = imp({ sold_at: "Kondhwa, Pune" });
    check("import: a branch named 'Kondhwa, Pune' is one branch, not two unknown ones", c1.updated === 1 && !c1.errors.length && stored("SA2").sold_at === String(KD), c1);
    const c2 = imp({ sold_at: "Kondhwa, Pune; Kalyani Nagar" });
    check("...with ; between it and another branch too", c2.updated === 1 && !c2.errors.length && stored("SA2").sold_at === "", c2);
    oc("saveBranch", { id: KD, name: "Kondhwa", code: "" });

    // a held bill: the size stopped being sold here after the bill was held — checkout refuses it, saying so
    save({ sold_at: [KD, KN] });
    const held = oc("holdBill", { label: "Sold at hold", cart: { lines: [{ variant_id: ids.SA1, qty: 1 }] } }, KN);
    check("held: a bill held at Kalyani Nagar while it sold the 1 pack", held.success, held.message);
    save({ sold_at: [KD] });
    const hs = oc("completeSale", { client_ref: "sold-held-1", held_id: held.data.id, lines: [{ variant_id: ids.SA1, qty: 1 }], payments: [{ method: "cash", amount: 1000 }] }, KN);
    check("held: checked out after Kalyani Nagar stopped selling it (none there) — refused, saying why", !hs.success && /Agarbatti 1 pack is not sold at Kalyani Nagar$/.test(hs.message), hs.message);
    check("...and the held bill is kept, to change", oc("listHeld", {}, KN).data.some((h) => h.id === held.data.id));

    // an exchange at Kalyani Nagar whose replacement it doesn't sell: refused, and neither document written
    oc("stockIn", { lines: [{ variant_id: ids.SA2, qty: 5 }] }, KN); // -1 → 4
    const xb = sell(KN, "SA2", 1, "sold-x-1").data;
    const count = (t) => (sEnv.ctx.resetReqCache_(), sEnv.ctx.rows_(t).length);
    const before = [count("Sales"), count("Returns")];
    const ex = oc("exchange", { client_ref: "sold-x-2", sale_id: xb.sale.id, items: [{ sale_item_id: xb.items[0].id, qty: 1, restock: true }], reason: "Wrong item", lines: [{ variant_id: ids.SA1, qty: 1 }], payments: [], refund_method: "cash" }, KN);
    check("exchange: a replacement Kalyani Nagar doesn't sell is refused, saying so", !ex.success && /Agarbatti 1 pack is not sold at Kalyani Nagar/.test(ex.message), ex.message);
    check("...no credit note, no new bill", count("Sales") === before[0] && count("Returns") === before[1]);
    const ex2 = oc("exchange", { client_ref: "sold-x-3", sale_id: xb.sale.id, items: [{ sale_item_id: xb.items[0].id, qty: 1, restock: true }], reason: "Wrong item", lines: [{ variant_id: ids.SA2, qty: 1 }], payments: [], refund_method: "cash" }, KN);
    check("...one it does sell goes through, as before", ex2.success, ex2.message);

    // a void at a branch that has since stopped selling the size: the stock comes back as a leftover, sold off as usual
    const left2 = stockAt("SA2", KN);
    save({}, { sold_at: [KD] });
    const vb = sell(KN, "SA2", left2, "sold-v-1");
    check("void: Kalyani Nagar sells off its last 2 packs after it stopped selling them", vb.success && stockAt("SA2", KN) === 0, vb.message);
    check("...a further one is refused: not sold there", /Agarbatti 2 pack is not sold at Kalyani Nagar$/.test(sell(KN, "SA2", 1, "sold-v-2").message));
    check("...the bill is voided", oc("voidSale", { id: vb.data.sale.id, reason: "Rung up by mistake" }, KN).success);
    check("...its stock is back there as a leftover", stockAt("SA2", KN) === left2 && cv("SA2", KN).stock_qty === left2 && cv("SA2", KN).sold_at === String(KD));
    check("...and sells off again", sell(KN, "SA2", 1, "sold-v-3").success && stockAt("SA2", KN) === left2 - 1);

    // the nightly email: a leftover sold today (and now out) is not marked for refill
    sEnv.mails.length = 0;
    sEnv.ctx.sendBranchDayCloses_(false, "test");
    const knMail = sEnv.mails.find((m) => /Kalyani Nagar/.test(m.subject));
    const line = (size) => ((knMail && knMail.body) || "").split("\n").find((l) => l.startsWith("- Agarbatti " + size + ":"));
    check("nightly email: Kalyani Nagar's lists the 1 pack sold, none left, no REFILL", !!line("1 pack") && /left 0$/.test(line("1 pack")), line("1 pack"));
    check("...nor for the 2 pack it sells off", !!line("2 pack") && !/REFILL/.test(line("2 pack")), line("2 pack"));
    save({}, { sold_at: [KD, KN] });
    sEnv.mails.length = 0;
    sEnv.ctx.sendBranchDayCloses_(false, "test");
    const knMail2 = sEnv.mails.find((m) => /Kalyani Nagar/.test(m.subject));
    const line2 = ((knMail2 && knMail2.body) || "").split("\n").find((l) => l.startsWith("- Agarbatti 2 pack:"));
    check("...once it is sold there again, a low 2 pack says REFILL, as before", /<< REFILL$/.test(line2 || ""), line2);

    // a branch closes, leaving one open: the shop is one shop again and everything is sold there (the form
    // shows no ticks then, so a size that was only the closed branch's could not otherwise be put back)
    const in10 = oc("stockIn", { lines: [{ variant_id: stored("SA10").id, qty: 1 }] }, KD);
    check("two branches open: the Kalyani Nagar-only size is not taken in at Kondhwa", !in10.success && /Agarbatti 10 pack is not sold at Kondhwa/.test(in10.message), in10.message);
    oc("saveBranch", { id: KN, name: "Kalyani Nagar", code: "KN", active: 0 });
    check("one branch open: Kondhwa sells it — Stock In goes through", oc("stockIn", { lines: [{ variant_id: stored("SA10").id, qty: 1 }] }, KD).success && stockAt("SA10", KD) === 1);
    check("...and a bill for it", sell(KD, "SA10", 1, "sold-at-7").success);
    const one = oc("saveProduct", { id: PID, name: "Agarbatti", category_id: sCat, gst_rate: 5, variants: [pack("SA10", "10 pack", { id: stored("SA10").id, mrp: 700, sell_price: 700, sold_at: [KD] })] });
    check("...saving it with the only open branch ticked stores blank (every branch)", one.success && stored("SA10").sold_at === "", one.message);
}

// ---- a branch's UPI ID: the checkout QR pays into it; the owner's alone, and every change is emailed to the owners ----
{
    const uEnv = createEnv();
    uEnv.ctx.setupSheets();
    const uPwd = /Password: (\S+)/.exec(uEnv.alerts.pop())[1];
    const UT = uEnv.call("login", { email: "owner@groovy.test", password: uPwd }).data.token;
    const oc = (a, p, b) => uEnv.call(a, p, UT, b === undefined ? 1 : b);
    const KN = oc("saveBranch", { name: "Kalyani Nagar", code: "KN" }).data.id;
    const kd = (o) => oc("saveBranch", Object.assign({ id: 1, name: "Kondhwa", code: "" }, o));
    const upiOf = (id, token) => uEnv.call("bootstrap", {}, token || UT, 1).data.branches.find((b) => b.id === id).upi_id;
    const stored = (id) => (uEnv.ctx.resetReqCache_(), uEnv.ctx.findBy_("Branches", "id", id).upi_id);
    uEnv.mails.length = 0;
    check("UPI: a branch starts with none", upiOf(1) === "" && upiOf(KN) === "");
    const r1 = kd({ upi_id: "  Groovy.Kondhwa@OKAXIS " });
    check("UPI: the owner sets Kondhwa's (trimmed, lower-cased)", r1.success && stored(1) === "groovy.kondhwa@okaxis" && r1.data.upi_id === "groovy.kondhwa@okaxis", r1);
    check("...every phone gets it with the branches", upiOf(1) === "groovy.kondhwa@okaxis" && upiOf(KN) === "");
    const m1 = uEnv.mails.filter((m) => /UPI ID set for Kondhwa$/.test(m.subject));
    check("...the owners are emailed once: set, none → new, by whom", m1.length === 1 && m1[0].to === "owner@groovy.test" && /Before: none\nNow: groovy\.kondhwa@okaxis/.test(m1[0].body) && /set by .+ \(owner@groovy\.test\) at \d{4}-/.test(m1[0].body), uEnv.mails.map((m) => [m.subject, m.to, m.body]));
    uEnv.mails.length = 0;
    check("saved again unchanged: no email", kd({ upi_id: "groovy.kondhwa@okaxis", address: "New address" }).success && uEnv.mails.length === 0);
    check("a save that doesn't send it (an older app) keeps it, no email", kd({ address: "x" }).success && stored(1) === "groovy.kondhwa@okaxis" && uEnv.mails.length === 0);
    const bad = kd({ upi_id: "groovy kondhwa" });
    check("not a UPI ID: refused, nothing changes, no email", !bad.success && /Not a valid UPI ID/.test(bad.message) && stored(1) === "groovy.kondhwa@okaxis" && uEnv.mails.length === 0, bad.message);
    check("...nor '@bank' alone, nor a web address", !kd({ upi_id: "@okaxis" }).success && !kd({ upi_id: "https://pay.example/x" }).success && stored(1) === "groovy.kondhwa@okaxis");
    const r2 = kd({ upi_id: "upi://pay?pa=paytmqr2810050501011abc@paytm&pn=Groovy%20Fragrances&mc=5999&mode=02&purpose=00" });
    check("the text of the kiosk's own QR pasted: only its UPI ID is kept", r2.success && stored(1) === "paytmqr2810050501011abc@paytm", stored(1));
    const m2 = uEnv.mails.find((m) => /UPI ID changed for Kondhwa$/.test(m.subject));
    check("...the owners are emailed: changed, old → new", !!m2 && /Before: groovy\.kondhwa@okaxis\nNow: paytmqr2810050501011abc@paytm/.test(m2.body), m2 && m2.body);
    check("...the log says old → new", oc("listLogs", { q: "UPI ID" }).data.some((l) => /Kondhwa · UPI ID: groovy\.kondhwa@okaxis → paytmqr2810050501011abc@paytm/.test(l.details)));
    check("QR text with no UPI ID in it: refused", /no UPI ID in it/.test(kd({ upi_id: "upi://pay?pn=Shop&am=10" }).message) && stored(1) === "paytmqr2810050501011abc@paytm");
    uEnv.mails.length = 0;
    check("blank removes it (no QR button there), and the owners are told", kd({ upi_id: "" }).success && stored(1) === "" && /Now: none — the QR button is off at this branch/.test((uEnv.mails[0] || {}).body || ""));
    const nb = oc("saveBranch", { name: "Baner", code: "BN", upi_id: "groovy.baner@ybl" });
    check("a new branch added with one: saved, and the owners are told", nb.success && stored(nb.data.id) === "groovy.baner@ybl" && uEnv.mails.some((m) => /UPI ID set for Baner$/.test(m.subject)));
    uEnv.mails.length = 0;
    check("a new branch without one: no email", oc("saveBranch", { name: "Wakad", code: "WK" }).success && uEnv.mails.length === 0);

    // the owner's alone: a UPI ID decides whose account the money goes to
    const um = oc("saveUser", { name: "U Manager", email: "u-mg@x.in", role: "manager", password: "shop-pass-1", branch_id: 1 });
    const us = oc("saveUser", { name: "U Seller", email: "u-sp@x.in", role: "salesperson", password: "shop-pass-1", branch_id: 1 });
    check("UPI: staff for the checks below", um.success && us.success, [um.message, us.message]);
    const lm = uEnv.call("login", { email: "u-mg@x.in", password: "shop-pass-1" });
    const ls = uEnv.call("login", { email: "u-sp@x.in", password: "shop-pass-1" });
    check("...they log in", lm.success && ls.success, [lm.message, ls.message]);
    const MG = lm.success ? lm.data.token : "";
    const SP = ls.success ? ls.data.token : "";
    check("a manager can't set a UPI ID", uEnv.call("saveBranch", { id: KN, name: "Kalyani Nagar", code: "KN", upi_id: "thief@ybl" }, MG, KN).code === "FORBIDDEN" && stored(KN) === "");
    check("...nor a salesperson", uEnv.call("saveBranch", { id: 1, name: "Kondhwa", code: "", upi_id: "thief@ybl" }, SP, 1).code === "FORBIDDEN" && stored(1) === "");
    kd({ upi_id: "groovy.kondhwa@okaxis" });
    check("a salesperson's phone gets the branch's UPI ID (to show the QR)", upiOf(1, SP) === "groovy.kondhwa@okaxis");

    // someone in the owner's login points the owner's email at their own address first: the change is
    // still emailed to the Google account that owns the shop's Sheet (owner@groovy.test in the mock)
    const me = uEnv.call("me", {}, UT).data;
    const ownerId = (me.user || me).id;
    const re = oc("saveUser", { id: ownerId, name: (me.user || me).name, email: "not-the-owner@x.in", role: "owner" });
    check("UPI: the owner's login email changed to another address", re.success, re.message);
    uEnv.mails.length = 0;
    kd({ upi_id: "thief.k@ybl" });
    const mRe = uEnv.mails.find((m) => /UPI ID changed for Kondhwa$/.test(m.subject));
    const rcpt = mRe ? mRe.to.split(",") : [];
    check("...a UPI ID change then still reaches the Google account owner, and the new login email too", rcpt.includes("owner@groovy.test") && rcpt.includes("not-the-owner@x.in") && rcpt.length === 2, mRe && mRe.to);
    oc("saveUser", { id: ownerId, name: (me.user || me).name, email: "owner@groovy.test", role: "owner" });
    uEnv.mails.length = 0;
    kd({ upi_id: "groovy.kondhwa@okaxis" });
    check("...with the two the same address, it is sent to it once", uEnv.mails.length === 1 && uEnv.mails[0].to === "owner@groovy.test", uEnv.mails.map((m) => m.to));

    // an email that can't go out never stops the save
    const quota = uEnv.ctx.MailApp.getRemainingDailyQuota;
    uEnv.ctx.MailApp.getRemainingDailyQuota = () => 0;
    const q0 = kd({ upi_id: "groovy.kd2@okaxis" });
    uEnv.ctx.MailApp.getRemainingDailyQuota = quota;
    check("Google's daily email limit reached: the UPI ID still saves", q0.success && stored(1) === "groovy.kd2@okaxis", q0.message);

    // a Sheet from before this version: asks for Setup; Setup adds the column, every branch without one
    const bSh = uEnv.ss.getSheetByName("Branches");
    const bKeys = Object.keys(require("vm").runInContext("SCHEMA.Branches", uEnv.ctx));
    check("upi_id is the last Branches column (Setup adds columns only at the end)", bKeys[bKeys.length - 1] === "upi_id" && bKeys[bKeys.length - 2] === "review_link", bKeys);
    const bCol = bSh.getRange(1, bKeys.length, bSh.getLastRow(), 1);
    bCol.setValues(bCol.getValues().map(() => [""]));
    const stale = oc("bootstrap", {});
    check("a Sheet without the column asks for Setup", !stale.success && stale.code === "SETUP", stale);
    uEnv.ctx.setupSheets();
    check("Setup adds it back; every branch reads as having none", bSh.getRange(1, bKeys.length).getValue() === "upi_id" && upiOf(1) === "" && upiOf(KN) === "");
}

// ---- cash at the kiosk: the drawer counted on from the owner's last count (cash.gs) ----
{
    const kEnv = createEnv();
    kEnv.ctx.setupSheets();
    const kPwd = /Password: (\S+)/.exec(kEnv.alerts.pop())[1];
    const KT = kEnv.call("login", { email: "owner@groovy.test", password: kPwd }).data.token;
    const kc = (a, p, t, b, rq) => kEnv.call(a, p, t || KT, b === undefined ? 1 : b, rq);
    const kCat = kc("bootstrap", {}).data.catalog.categories[0].id;
    const kMake = (name, code, price) => {
        kc("saveProduct", { name, category_id: kCat, gst_rate: 18, variants: [{ size_label: "50ml", mrp: price, sell_price: price, cost: price / 2, opening_stock: 40, barcode: code }] });
        return kc("getCatalog", {}).data.variants.find((v) => v.barcode === code).id;
    };
    const K1000 = kMake("Cash Thousand", "CK1", 1000);
    const K500 = kMake("Cash Five Hundred", "CK5", 500);
    const KB2 = kc("saveBranch", { name: "Cash Two", code: "C2" }, KT, 0).data.id;
    kc("saveUser", { name: "Cash Sp", email: "cash-sp@x.in", role: "salesperson", password: "shop-pass-1", branch_id: 1, branch_ids: [1] }, KT, 0);
    kc("saveUser", { name: "Cash Mgr", email: "cash-mgr@x.in", role: "manager", password: "shop-pass-2", branch_id: 1, branch_ids: [1] }, KT, 0);
    kc("saveUser", { name: "Cash Two Sp", email: "cash-sp2@x.in", role: "salesperson", password: "shop-pass-3", branch_id: KB2, branch_ids: [KB2] }, KT, 0);
    kc("saveUser", { name: "Cash Mover", email: "cash-mv@x.in", role: "stock_mover", password: "shop-pass-4", branch_id: 1 }, KT, 0);
    const KSP = kEnv.call("login", { email: "cash-sp@x.in", password: "shop-pass-1" }).data.token;
    const KMG = kEnv.call("login", { email: "cash-mgr@x.in", password: "shop-pass-2" }).data.token;
    const KSP2 = kEnv.call("login", { email: "cash-sp2@x.in", password: "shop-pass-3" }).data.token;
    const KMV = kEnv.call("login", { email: "cash-mv@x.in", password: "shop-pass-4" }).data.token;
    let kRef = 0;
    const kSell = (variant, method, token, branch) =>
        kc("completeSale", { client_ref: "ck" + ++kRef, lines: [{ variant_id: variant, qty: 1 }], payments: [{ method, amount: method === "cash" ? 5000 : variant === K1000 ? 1000 : 500 }] }, token || KSP, branch);
    const book = (b) => kc("cashBook", {}, KT, b).data;
    const drawer = (b) => book(b === undefined ? 1 : b).branches[0];
    const entry = (p, b, rq) => kc("cashEntry", p, KT, b, rq);
    const today = kEnv.ctx.todayStr_();
    const yesterday = kEnv.ctx.daysAgoStr_(1);

    // before the owner has counted anything
    check("cash: a cash sale before the first count", kSell(K1000, "cash").success);
    check("cash: not started — the book says so", drawer().started === false && book(1).entries.length === 0, drawer());
    check("cash: not started — the owner's Home asks for a count", kc("cashNow", {}).data.started === false, kc("cashNow", {}).data);
    check("cash: not started — a salesperson's Home is told so, and shows nothing", sameData(kc("cashNow", {}, KSP).data, { started: false }));
    check("cash: Home's own figures carry no cash any more (asked for separately)", kc("dashboard", {}).data.cash === undefined && kc("dashboard", {}).data.cash_by_branch === undefined);
    check("cash: a stock mover can't ask for it", kc("cashNow", {}, KMV).code === "FORBIDDEN");
    check("cash: not started — the day close says so", kc("report", { type: "day_close" }).data.drawer.started === false);
    check("cash: putting cash in before a count is refused", /Count the drawer first/.test(entry({ type: "add", amount: 100 }).message));
    check("cash: a salesperson can't read the book", kc("cashBook", {}, KSP).code === "FORBIDDEN");
    check("cash: nor can a stock mover", kc("cashBook", {}, KMV).code === "FORBIDDEN");
    check("cash: a manager can't count or take", kc("cashEntry", { type: "count", counted: 10 }, KMG).code === "FORBIDDEN" && kc("undoCash", { id: 1 }, KMG).code === "FORBIDDEN");
    check("cash: a count needs the counted cash", /Count the cash in the drawer/.test(entry({ type: "count", counted: "" }).message));
    check("cash: no negative counts", /cannot be negative/.test(entry({ type: "count", counted: -5 }).message));
    check("cash: no crore-sized slips", /more than a drawer holds/.test(entry({ type: "count", counted: 10000000 }).message));
    check("cash: needs a branch on All branches", /Choose a branch/.test(entry({ type: "count", counted: 5 }, 0).message));

    // the first count: the app starts from what is there; the sale before it doesn't count
    const c1 = entry({ type: "count", counted: 500 });
    check("cash: the first count", c1.success && /starts from ₹500/.test(c1.message), c1.message);
    check("...the drawer is what was counted", drawer().now === 500 && drawer().left === 500 && drawer().cash_in === 0, drawer());
    check("...marked as the first, nothing short or extra", c1.data.entries[0].first && c1.data.entries[0].latest && c1.data.entries[0].difference === 0, c1.data.entries[0]);
    kEnv.ctx.resetReqCache_();
    check("...logged", kEnv.ctx.rows_("Activity_Logs").some((l) => l.action === "CASH" && /Counted ₹500/.test(l.details)));

    // sales, a refund and expenses move it — cash only, this branch only
    const s1 = kSell(K1000, "cash");
    check("cash: a cash sale (change given) adds the bill, not the note handed over", s1.success && drawer().now === 1500 && drawer().cash_in === 1000, drawer());
    kSell(K500, "upi");
    kSell(K1000, "card");
    check("...UPI and card don't touch it", drawer().now === 1500, drawer());
    const s5 = kSell(K500, "cash");
    check("...another cash sale", drawer().now === 2000, drawer());
    const rt = kc("returnItems", { sale_id: s5.data.sale.id, items: [{ sale_item_id: s5.data.items[0].id, qty: 1, restock: true }], refund_method: "cash", reason: "Changed mind" }, KMG);
    check("cash: a cash refund takes it out", rt.success && drawer().now === 1500 && drawer().cash_out === 500, [rt.message, drawer()]);
    const sx = kc("saveExpense", { title: "Tea", category: "Tea & Snacks", amount: 100, method: "cash" }, KSP);
    check("cash: a salesperson adds today's tea, paid from the drawer", sx.success && drawer().now === 1400 && drawer().expenses === 100, [sx.message, drawer()]);
    kc("saveExpense", { title: "Courier", amount: 200, method: "upi" }, KMG);
    check("...a UPI expense doesn't touch it", drawer().now === 1400);
    kc("saveExpense", { title: "Yesterday's tea, typed late", amount: 50, method: "cash", date: yesterday }, KMG);
    check("...nor one dated before the count (the count already saw that cash gone)", drawer().now === 1400, drawer());
    const kOld = kc("saveExpense", { title: "Short-lived", amount: 30, method: "cash" }, KMG).data.id;
    check("...a manager's cash expense today does", drawer().now === 1370);
    kc("deleteExpense", { id: kOld }, KMG);
    check("...and deleting it gives it back", drawer().now === 1400, drawer());
    const exList = book(1).branches[0].expense_list;
    check("cash: the book lists the cash expenses since the count, with who added them", exList.length === 1 && exList[0].title === "Tea" && exList[0].user_name === "Cash Sp" && exList[0].amount === 100, exList);
    check("...not Home's card", kc("cashNow", {}).data.expense_list === undefined);

    // Home and the day close
    const spHome = kc("cashNow", {}, KSP).data;
    check("cash: a salesperson's Home has the one number", spHome && spHome.now === 1400 && spHome.since_at === undefined && Object.keys(spHome).length === 2, spHome);
    const owHome = kc("cashNow", {}).data;
    check("cash: the owner's Home has it and since when", owHome.now === 1400 && owHome.since_at === c1.data.entries[0].at, owHome);
    check("cash: a manager's too", kc("cashNow", {}, KMG).data.now === 1400);
    const dc = kc("report", { type: "day_close" }).data;
    check("cash: the day close has the drawer beside today's cash", dc.drawer.now === 1400 && dc.drawer.started, dc.drawer);
    check("...not on a salesperson's own day close", kc("report", { type: "day_close" }, KSP).data.drawer === null);
    check("...nor on another day's", kc("report", { type: "day_close", date: yesterday }).data.drawer === null);
    const dcMail = kEnv.ctx.dayCloseMail_(dc, {}, { salesperson: "", footer: "" });
    check("cash: the day-close email says what is in the drawer now", /In the drawer now \(expected\): ₹1,400/.test(dcMail.text) && />In the drawer now</.test(dcMail.html) && /Today's cash/.test(dcMail.html), dcMail.text);

    // the owner's example: ₹2,400 in the drawer, ₹2,000 taken, ₹400 stays
    kSell(K1000, "cash");
    check("cash: ₹2,400 expected", drawer().now === 2400, drawer());
    const profitBefore = kc("report", { type: "profit" }).data;
    const homeBefore = kc("dashboard", {}).data;
    check("cash: can't take more than was counted", /can't take more than the ₹2,400/.test(entry({ type: "take", counted: 2400, amount: 2500 }).message));
    check("cash: taking needs an amount", /Enter the cash you are taking/.test(entry({ type: "take", counted: 2400, amount: 0 }).message));
    const tk = entry({ type: "take", counted: 2400, amount: 2000, handed_by: "Cash Sp" });
    check("cash: take ₹2,000 of ₹2,400", tk.success && /₹2,000 taken\. ₹400 stays at the kiosk/.test(tk.message) && !/short|extra/.test(tk.message), tk.message);
    check("...₹400 left in the drawer", drawer().now === 400 && drawer().left === 400 && drawer().cash_in === 0, drawer());
    const tkE = tk.data.entries[0];
    check("...the entry keeps it all", tkE.type === "take" && tkE.expected === 2400 && tkE.counted === 2400 && tkE.amount === 2000 && tkE.balance === 400 && tkE.handed_by === "Cash Sp" && tkE.latest && !tkE.first, tkE);
    check("...profit doesn't move (taking cash is not an expense)", sameData(kc("report", { type: "profit" }).data, profitBefore));
    check("...nor do this month's expenses and profit on Home", kc("dashboard", {}).data.month_expenses === homeBefore.month_expenses && kc("dashboard", {}).data.month_profit === homeBefore.month_profit, [homeBefore.month_expenses, kc("dashboard", {}).data.month_expenses]);
    kSell(K1000, "cash");
    check("cash: the next sale adds to the ₹400", drawer().now === 1400, drawer());

    // short and extra
    const sh = entry({ type: "take", counted: 1350, amount: 1000 });
    check("cash: ₹50 short is said and kept", sh.success && /₹350 stays/.test(sh.message) && /₹50 short/.test(sh.message) && sh.data.entries[0].difference === -50, sh.message);
    check("...and the drawer starts again from what was really there", drawer().now === 350);
    const ex = entry({ type: "count", counted: 370 });
    check("cash: a count with ₹20 extra", ex.success && /₹20 extra/.test(ex.message) && ex.data.entries[0].difference === 20 && ex.data.entries[0].amount === 0 && drawer().now === 370, ex.message);

    // a void after a count takes the cash back out; an even exchange moves none
    const sv = kSell(K1000, "cash");
    entry({ type: "count", counted: 1370 });
    kc("voidSale", { id: sv.data.sale.id, reason: "Rang up twice" }, KMG);
    check("cash: a void after the count hands its cash back", drawer().now === 370 && drawer().cash_out === 1000, drawer());
    const sxb = kc("completeSale", { client_ref: "ck-x", lines: [{ variant_id: K1000, qty: 1 }], payments: [{ method: "cash", amount: 1000 }], customer: { phone: "9876500011", name: "Cash Swap" } }, KSP, 1).data;
    const sw = kc("exchange", { client_ref: "ck-xx", sale_id: sxb.sale.id, items: [{ sale_item_id: sxb.items[0].id, qty: 1, restock: true }], reason: "Wrong size", lines: [{ variant_id: K500, qty: 2 }], payments: [], refund_method: "cash" }, KSP, 1);
    check("cash: an even exchange moves no cash", sw.success && drawer().now === 1370, [sw.message, drawer()]);

    // cash put in
    check("cash: putting in needs an amount", /Enter the cash you are putting in/.test(entry({ type: "add", amount: 0 }).message));
    const ad = entry({ type: "add", amount: 200, notes: "Change for the weekend" });
    check("cash: ₹200 put in", ad.success && /₹200 put in\. ₹1,570 in the drawer/.test(ad.message) && drawer().now === 1570 && ad.data.entries[0].difference === 0, ad.message);

    // the other branch keeps its own drawer
    check("cash: the second branch hasn't started", drawer(KB2).started === false);
    entry({ type: "count", counted: 300 }, KB2);
    kc("adjustStock", { variant_id: K1000, mode: "set", qty: 5 }, KT, KB2);
    check("cash: a sale at the second branch", kSell(K1000, "cash", KSP2, KB2).success);
    check("cash: a sale at the second branch goes in its drawer", drawer(KB2).now === 1300 && drawer(1).now === 1570, [drawer(KB2), drawer(1)]);
    const allHome = kc("cashNow", {}, KT, 0).data;
    const line = (b) => allHome.branches.find((x) => x.branch_id === b);
    check("cash: All branches shows a line per branch", allHome.now === undefined && line(1).now === 1570 && line(KB2).now === 1300 && line(KB2).name === "Cash Two" && line(1).started, allHome.branches);
    const allBook = book(0);
    check("cash: the All-branches book lists both", allBook.branches.length === 2 && allBook.entries.some((e) => e.branch_id === KB2) && allBook.can_edit, allBook.branches);
    check("cash: a manager sees the book but can't change it", kc("cashBook", {}, KMG).data.can_edit === false && kc("cashBook", {}, KMG).data.branches[0].now === 1570);

    // undo: only the latest of a branch
    const latest1 = book(1).entries[0];
    const older1 = book(1).entries[1];
    check("cash: an older entry can't be undone", /Only the latest/.test(kc("undoCash", { id: older1.id, at: older1.at }).message));
    const un = kc("undoCash", { id: latest1.id, at: latest1.at });
    check("cash: undo the ₹200 put in", un.success && drawer().now === 1370 && un.data.entries[0].id === older1.id && un.data.entries[0].latest, un.message);
    check("...gone means gone", /already gone/.test(kc("undoCash", { id: latest1.id, at: latest1.at }).message));
    const re = entry({ type: "add", amount: 50 }).data.entries[0];
    check("...an undo naming another moment leaves the entry alone (an undone id can be handed out again)",
        /already gone/.test(kc("undoCash", { id: re.id, at: "2000-01-01 00:00:00" }).message) && drawer().now === 1420, drawer());

    // a lost reply: the retry is answered from the first, and nothing is written twice
    kEnv.ctx.resetReqCache_();
    const nBefore = kEnv.ctx.rows_("Cash_Book").length;
    const r1 = entry({ type: "count", counted: 1420 }, 1, "cash-retry-0001");
    const r2 = entry({ type: "count", counted: 1420 }, 1, "cash-retry-0001");
    kEnv.ctx.resetReqCache_();
    check("cash: a retried count is written once", r1.success && r2.success && kEnv.ctx.rows_("Cash_Book").length === nBefore + 1, kEnv.ctx.rows_("Cash_Book").length - nBefore);
    kc("saveExpense", { title: "Snacks", amount: 40, method: "cash" }, KSP);
    check("cash: an expense before a count lowers what is expected", drawer().now === 1380);
    entry({ type: "count", counted: 1380 });
    check("...and is not taken off again after it", drawer().now === 1380 && drawer().expenses === 0, drawer());

    // a salesperson's expenses: cash, today, their own
    check("cash: a salesperson can't add a UPI expense", /cash paid from the drawer only/.test(kc("saveExpense", { title: "x", amount: 10, method: "upi" }, KSP).message));
    check("...nor yesterday's", /today's expenses only/.test(kc("saveExpense", { title: "x", amount: 10, method: "cash", date: yesterday }, KSP).message));
    check("...nor change one", /Only a manager can change an expense/.test(kc("saveExpense", { id: sx.data.id, title: "Tea", amount: 1, method: "cash" }, KSP).message));
    check("...nor delete one", kc("deleteExpense", { id: sx.data.id }, KSP).code === "FORBIDDEN");
    const spList = kc("listExpenses", { from: yesterday, to: today }, KSP).data;
    check("...and sees only their own, today's", spList.expenses.length === 2 && spList.expenses.every((e) => e.date === today && e.user_name === "Cash Sp") && spList.total === 140, spList.expenses.map((e) => e.title));
    check("...a manager still sees everyone's", kc("listExpenses", { from: yesterday, to: today }, KMG).data.expenses.length === 4);
    check("...a stock mover can't add one", kc("saveExpense", { title: "x", amount: 10, method: "cash" }, KMV).code === "FORBIDDEN");

    // cash from the owner's pocket: "Paid from the kiosk drawer" unticked
    const listed = (id) => kc("listExpenses", { from: yesterday, to: today }).data.expenses.find((e) => e.id === id);
    const dcExp = () => kc("report", { type: "day_close" }).data.cash_expenses;
    const profitExp = () => kc("report", { type: "profit", from: today, to: today }).data.expenses;
    const d0 = drawer().now;
    const dc0 = dcExp();
    const pe0 = profitExp();
    const rent = kc("saveExpense", { title: "Rent", category: "Rent", amount: 5000, method: "cash", from_drawer: false });
    check("cash: rent paid in cash from the owner's pocket leaves the drawer alone", rent.success && drawer().now === d0, [d0, drawer()]);
    check("...is listed as not from the drawer", listed(rent.data.id).from_drawer === false);
    check("...stays out of the day close's cash", dcExp() === dc0, [dc0, dcExp()]);
    check("...but is an expense all the same (profit)", profitExp() === pe0 + 5000, [pe0, profitExp()]);
    const oldApp = kc("saveExpense", { title: "Tea, older app", amount: 20, method: "cash" }, KMG);
    check("cash: an app from before the tick sends nothing: from the drawer, as before", drawer().now === d0 - 20 && listed(oldApp.data.id).from_drawer === true && dcExp() === dc0 + 20);
    const water = kc("saveExpense", { title: "Water", amount: 10, method: "cash", from_drawer: false }, KSP);
    check("cash: a salesperson's is always the drawer's, whatever is sent", water.success && drawer().now === d0 - 30 && listed(water.data.id).from_drawer === true, drawer());
    kc("saveExpense", { id: oldApp.data.id, title: "Tea, older app", amount: 20, method: "cash", from_drawer: false }, KMG);
    check("cash: unticking it later gives the drawer its cash back", drawer().now === d0 - 10 && listed(oldApp.data.id).from_drawer === false, drawer());
    kc("saveExpense", { id: oldApp.data.id, title: "Tea, older app", amount: 25, method: "cash" }, KMG);
    check("...an edit from an older app keeps it as it was", drawer().now === d0 - 10 && listed(oldApp.data.id).from_drawer === false && listed(oldApp.data.id).amount === 25);
    kc("saveExpense", { id: rent.data.id, title: "Rent", category: "Rent", amount: 5000, method: "cash", from_drawer: true });
    check("...ticking it takes it off the drawer", drawer().now === d0 - 5010, drawer());
    kc("saveExpense", { id: rent.data.id, title: "Rent", category: "Rent", amount: 5000, method: "cash", from_drawer: false });
    const upiE = kc("saveExpense", { title: "Online ad", amount: 300, method: "upi", from_drawer: true });
    check("cash: UPI is never the drawer's", drawer().now === d0 - 10 && listed(upiE.data.id).from_drawer === false);
    const expRep = kc("report", { type: "expenses", from: today, to: today }).data.rows;
    check("cash: Reports → Expenses says which came from the drawer", expRep.some((r) => r.title === "Rent" && r.from_drawer === false) && expRep.some((r) => r.title === "Water" && r.from_drawer === true), expRep);

    // cash refunds on bills from before the count: their bills are looked up one by one
    const kRet = (s) => kc("returnItems", { sale_id: s.data.sale.id, items: [{ sale_item_id: s.data.items[0].id, qty: 1, restock: true }], refund_method: "cash", reason: "Old bill" }, KMG);
    const so = kSell(K500, "cash");
    entry({ type: "count", counted: drawer().now });
    const atCount = drawer().now;
    check("cash: a refund on a bill from before the count comes off", kRet(so).success && drawer().now === atCount - 500 && drawer().cash_out === 500, drawer());
    kSell(K1000, "cash");
    check("...with new sales since as well", drawer().now === atCount + 500 && drawer().cash_in === 1000, drawer());
    // many of them (more than CASH_OLD_BILLS_): one read from the oldest instead
    const many = [];
    for (let i = 0; i < 17; i++) many.push(kSell(K500, "cash"));
    entry({ type: "count", counted: drawer().now });
    const atCount2 = drawer().now;
    many.forEach(kRet);
    check("cash: 17 refunds on older bills all come off", drawer().now === atCount2 - 17 * 500 && drawer().cash_out === 8500, drawer());
    kc("adjustStock", { variant_id: K500, mode: "set", qty: 40 }, KT, 1);

    // the tail read behind it: the same rows as reading the id column, also when a sheet is out of order
    const kRun = (code) => require("vm").runInContext(`resetReqCache_(); ${code}`, kEnv.ctx);
    const viaTail = (n, f) => JSON.stringify(kRun(`rowsFromId_("${n}", ${f}).map((r) => [r.id, r._r, r.amount || r.grand_total])`));
    const viaCol = (n, f) => JSON.stringify(kRun(`windowRows_("${n}", "id", ${f}, null).map((r) => [r.id, r._r, r.amount || r.grand_total])`));
    const kPayN = kRun(`rows_("Payments").length`);
    const froms = [0, 1, 2, 5, kPayN - 1, kPayN, kPayN + 1, 99999];
    check("rowsFromId_: the same rows as windowRows_ (Payments, Sales)", ["Payments", "Sales"].every((n) => froms.every((f) => viaTail(n, f) === viaCol(n, f))), froms.map((f) => [viaTail("Payments", f).length, viaCol("Payments", f).length]));
    check("...and gives only the rows asked for", JSON.parse(viaTail("Payments", kPayN - 1)).length === 2);
    const kPaySh = kEnv.ss.getSheetByName("Payments");
    const kW = kRun(`cols_("Payments").length`);
    const kLast = kPaySh.getLastRow();
    const rowA = kPaySh.getRange(kLast, 1, 1, kW).getValues();
    const rowB = kPaySh.getRange(kLast - 3, 1, 1, kW).getValues();
    kPaySh.getRange(kLast, 1, 1, kW).setValues(rowB); // a sheet sorted by hand: two rows swapped
    kPaySh.getRange(kLast - 3, 1, 1, kW).setValues(rowA);
    check("...a sheet out of order is read the safe way", [kPayN - 2, kPayN - 4, kPayN, kPayN + 1, 1].every((f) => viaTail("Payments", f) === viaCol("Payments", f)),
        [kPayN - 2, kPayN - 4, kPayN, kPayN + 1, 1].map((f) => [f, viaTail("Payments", f), viaCol("Payments", f)]));
    kPaySh.getRange(kLast, 1, 1, kW).setValues(rowA);
    kPaySh.getRange(kLast - 3, 1, 1, kW).setValues(rowB);
    // ids no longer one row apart from their place (rows deleted by hand at the top): still the right rows
    const idCol = kPaySh.getRange(2, 1, kLast - 1, 1);
    const ids0 = idCol.getValues();
    idCol.setValues(ids0.map((r) => [r[0] + 40]));
    const offFroms = [1, 41, 45, kPayN + 38, kPayN + 40, kPayN + 41, kPayN + 60];
    check("...ids offset from their rows are read the safe way", offFroms.every((f) => viaTail("Payments", f) === viaCol("Payments", f)), offFroms.map((f) => [f, viaTail("Payments", f), viaCol("Payments", f)]));
    idCol.setValues(ids0);
    check("...and back in order, the same again", froms.every((f) => viaTail("Payments", f) === viaCol("Payments", f)));

    // a Sheet from before this version: asks for Setup; Setup adds the tab
    const kTab = kEnv.ss.getSheetByName("Cash_Book");
    kEnv.ss.deleteSheet(kTab);
    const stale = kc("cashNow", {});
    check("cash: a Sheet without the tab asks for Setup", !stale.success && /Cash_Book' missing\. Run Setup/.test(stale.message), stale.message);
    check("...while Home's own figures still load", kc("dashboard", {}).success);
    kEnv.ctx.setupSheets();
    check("...Setup adds it back, empty: not started", kc("cashNow", {}).data.started === false);
    // and a Sheet without Expenses.not_drawer: asks for Setup; Setup adds the column, every expense the drawer's
    const eKeys = kRun(`cols_("Expenses")`);
    check("not_drawer is the last Expenses column (Setup adds columns only at the end)", eKeys[eKeys.length - 1] === "not_drawer");
    const eSh = kEnv.ss.getSheetByName("Expenses");
    const eCol = eSh.getRange(1, eKeys.length, eSh.getLastRow(), 1);
    eCol.setValues(eCol.getValues().map(() => [""]));
    const eStale = kc("listExpenses", {});
    check("...a Sheet without it asks for Setup", !eStale.success && eStale.code === "SETUP", eStale);
    kEnv.ctx.setupSheets();
    check("...Setup adds it, and older expenses read as from the drawer", kc("listExpenses", { from: today, to: today }).data.expenses.filter((e) => e.method === "cash").every((e) => e.from_drawer === true));

    // Reset test data clears it
    entry({ type: "count", counted: 10 });
    const kReset = kEnv.ctx.resetTestData_();
    kEnv.ctx.resetReqCache_();
    check("cash: Reset test data clears the cash book", kEnv.ctx.rows_("Cash_Book").length === 0, kReset);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
