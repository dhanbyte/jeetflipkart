import { ArrowDownLeft, ArrowUpRight, ArrowUpRightFromSquare, ChevronDown, ChevronRight, ClipboardList, Download, Eye, KeyRound, PackageCheck, PackageOpen, Pencil, Plus, Printer, ScanSearch, Search, ShieldAlert, Trash2, WalletCards, X } from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { clientPendingAmount, getShipmentLabelUrl, loadClientHistory } from "../lib/data";
import { isDisplayableCustomerName, isDisplayableProductName } from "../lib/labelParser";
import type { Client, ClientBalance, LedgerEntry, ReturnRecord, Shipment, StockMovement, StockProduct, WorkspaceData } from "../lib/types";

const currency = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });

export function formatMoney(amount: number) {
  return currency.format(Number.isFinite(amount) ? amount : 0);
}

export function timestampDate(value: unknown): Date | null {
  const date = value instanceof Date
    ? value
    : typeof value === "string" || typeof value === "number"
      ? new Date(value)
      : value && typeof value === "object" && "toDate" in value && typeof value.toDate === "function"
        ? value.toDate()
        : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
}

function dayMatches(value: unknown, selectedDate: string) {
  const date = timestampDate(value);
  if (!date || !selectedDate) return false;
  const local = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return local === selectedDate;
}

export function todayInputValue() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

interface AccountStatementRow {
  id: string;
  createdAt: Date | null;
  description: string;
  reference: string;
  debit: number;
  credit: number;
  balance: number;
  allocations: string[];
  advanceCreated: number;
  advanceUsed: number;
  coveredByAdvance: number;
}

function buildAccountStatement(shipments: Shipment[], ledgerEntries: LedgerEntry[]) {
  const rows: AccountStatementRow[] = [];
  const shipmentIds = new Set(shipments.map((shipment) => shipment.id));

  for (const shipment of shipments) {
    let shipmentAmount = 0;
    for (const [index, item] of (shipment.items ?? []).entries()) {
      const quantity = Math.max(0, Number(item.quantity) || 0);
      const amount = Math.max(0, Number(item.unitCost) || 0) * quantity;
      shipmentAmount += amount;
      if (amount <= 0) continue;
      rows.push({
        id: `shipment:${shipment.id}:${index}`,
        createdAt: timestampDate(shipment.createdAt),
        description: `${item.productName || "Product"} × ${quantity} @ ${preciseMoney(item.unitCost)}`,
        reference: [`Order ${shipment.orderNumber}`, shipment.awb ? `AWB ${shipment.awb}` : ""].filter(Boolean).join(" · "),
        debit: amount,
        credit: 0,
        balance: 0,
        allocations: [],
        advanceCreated: 0,
        advanceUsed: 0,
        coveredByAdvance: 0,
      });
    }

    if (shipmentAmount <= 0) {
      const charges = ledgerEntries.filter((entry) => entry.shipmentId === shipment.id && entry.type === "shipment_charge");
      const amount = charges.reduce((sum, entry) => sum + entry.receivableDelta - (entry.walletDelta ?? 0), 0);
      if (amount > 0) {
        rows.push({
          id: `shipment:${shipment.id}:charge`,
          createdAt: timestampDate(shipment.createdAt),
          description: `Product amount · Order ${shipment.orderNumber}`,
          reference: shipment.awb ? `AWB ${shipment.awb}` : shipment.orderNumber,
          debit: amount,
          credit: 0,
          balance: 0,
          allocations: [],
          advanceCreated: 0,
          advanceUsed: 0,
          coveredByAdvance: 0,
        });
      }
    }
  }

  for (const entry of ledgerEntries) {
    if (entry.type === "shipment_charge" && entry.shipmentId && shipmentIds.has(entry.shipmentId)) continue;

    let debit = 0;
    let credit = 0;
    if (entry.type === "client_receipt" || entry.type === "wallet_credit") {
      credit = Math.max(0, Number(entry.amount) || 0);
    } else if (entry.type === "wallet_debit") {
      debit = Math.max(0, Number(entry.amount) || 0);
    } else {
      const receivableDelta = Number(entry.receivableDelta) || 0;
      const walletDelta = Number(entry.walletDelta) || 0;
      debit = Math.max(0, receivableDelta) + Math.max(0, -walletDelta);
      credit = Math.max(0, -receivableDelta) + Math.max(0, walletDelta);
      if (entry.type === "shipment_charge" && debit === 0 && credit === 0) debit = Math.max(0, Number(entry.amount) || 0);
    }
    if (debit <= 0 && credit <= 0) continue;
    rows.push({
      id: `ledger:${entry.id}`,
      createdAt: timestampDate(entry.createdAt),
      description: entry.description || ledgerLabel(entry),
      reference: entry.reference || entry.orderNumber || "",
      debit,
      credit,
      balance: 0,
      allocations: [],
      advanceCreated: 0,
      advanceUsed: 0,
      coveredByAdvance: 0,
    });
  }

  rows.sort((left, right) => {
    const timeDelta = (left.createdAt?.getTime() ?? 0) - (right.createdAt?.getTime() ?? 0);
    if (timeDelta !== 0) return timeDelta;
    return Number(right.debit > 0) - Number(left.debit > 0);
  });

  const openDebits: Array<{ row: AccountStatementRow; remaining: number }> = [];
  const advanceCredits: Array<{ row: AccountStatementRow; remaining: number }> = [];
  let balance = 0;

  for (const row of rows) {
    if (row.debit > 0) {
      let remaining = row.debit;
      for (const advance of advanceCredits) {
        if (remaining <= 0) break;
        const applied = Math.min(remaining, advance.remaining);
        if (applied <= 0) continue;
        advance.remaining -= applied;
        remaining -= applied;
        row.coveredByAdvance += applied;
        advance.row.advanceUsed += applied;
        advance.row.allocations.push(`Advance later applied to ${row.description} (${row.reference}): ${preciseMoney(applied)}`);
      }
      if (remaining > 0) openDebits.push({ row, remaining });
    }

    if (row.credit > 0) {
      let remaining = row.credit;
      for (const due of openDebits) {
        if (remaining <= 0) break;
        const applied = Math.min(remaining, due.remaining);
        if (applied <= 0) continue;
        due.remaining -= applied;
        remaining -= applied;
        row.allocations.push(`Applied to ${due.row.description} (${due.row.reference}): ${preciseMoney(applied)}`);
      }
      if (remaining > 0) {
        row.advanceCreated = remaining;
        advanceCredits.push({ row, remaining });
      }
    }

    balance += row.debit - row.credit;
    row.balance = balance;
  }

  return {
    rows,
    totalDebit: rows.reduce((sum, row) => sum + row.debit, 0),
    totalCredit: rows.reduce((sum, row) => sum + row.credit, 0),
    closingBalance: balance,
  };
}

const statementCurrency = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2, maximumFractionDigits: 2 });
function preciseMoney(amount: number) { return statementCurrency.format(Number.isFinite(amount) ? amount : 0); }

function escapeHtml(value: unknown) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

function clientDisplayName(client: Client, fallbackName = "") {
  return client.businessName?.trim() || client.name?.trim() || fallbackName.trim() || "Client name missing";
}

function panelDisplayName(client: Client) {
  return client.panelName?.trim() || "Panel not set";
}

async function loadLabelPreviews(shipments: Shipment[]) {
  const shipmentsWithLabels = shipments.filter((shipment) => shipment.labelPath || shipment.labelUrl);
  if (!shipmentsWithLabels.length) return new Map<string, { src?: string; error?: string }>();
  const { makeLabelPreview } = await import("../lib/labelPreview");
  const previews = new Map<string, { src?: string; error?: string }>();
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < shipmentsWithLabels.length) {
      const shipment = shipmentsWithLabels[nextIndex];
      nextIndex += 1;
      try {
        const url = await getShipmentLabelUrl(shipment);
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Label download failed (${response.status}).`);
        previews.set(shipment.id, { src: await makeLabelPreview(await response.blob(), shipment.labelPath || shipment.labelUrl || url) });
      } catch (issue) {
        previews.set(shipment.id, { error: issue instanceof Error ? issue.message : "Label preview could not be loaded." });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, shipmentsWithLabels.length) }, () => worker()));
  return previews;
}

function labelPreviewMarkup(shipment: Shipment, previews: Map<string, { src?: string; error?: string }>) {
  if (!shipment.labelPath && !shipment.labelUrl) return "Not available";
  const preview = previews.get(shipment.id);
  if (preview?.src) return `<img class="label-preview" src="${escapeHtml(preview.src)}" alt="Label preview for ${escapeHtml(shipment.awb)}">`;
  return `Preview unavailable${preview?.error ? `: ${escapeHtml(preview.error)}` : ""}`;
}

function shipmentRowsForPrint(shipments: Shipment[], previews: Map<string, { src?: string; error?: string }>, client: Client) {
  return shipments.flatMap((shipment) => {
    const items = shipment.items?.length ? shipment.items : [null];
    return items.map((item, index) => {
      const quantity = Math.max(0, Number(item?.quantity) || 0);
      const unitCost = Math.max(0, Number(item?.unitCost) || 0);
      const productName = isDisplayableProductName(item?.productName ?? "") ? item?.productName.trim() : "Product name unavailable";
      const sku = item?.sku?.trim() ?? "";
      const storedCustomerName = shipment.customerName?.trim() ?? "";
      const customerName = isDisplayableCustomerName(storedCustomerName) ? storedCustomerName : "Customer name unavailable";
      const labelMarkup = index === 0 ? labelPreviewMarkup(shipment, previews) : "";
      return `<tr class="shipment-row"><td>${escapeHtml(formatDateTime(shipment.createdAt))}</td><td>${escapeHtml(clientDisplayName(client, shipment.clientName))}</td><td>${escapeHtml(productName)}${sku ? `<small>SKU ${escapeHtml(sku)}</small>` : ""}</td><td>${escapeHtml(customerName)}</td><td>${escapeHtml([shipment.orderNumber ? `Order ${shipment.orderNumber}` : "", shipment.awb ? `AWB ${shipment.awb}` : ""].filter(Boolean).join(" · ") || "—")}</td><td class="label-preview-cell">${labelMarkup}</td><td class="amount">${quantity}</td><td class="amount">${escapeHtml(preciseMoney(unitCost))}</td><td class="amount">${escapeHtml(preciseMoney(quantity * unitCost))}</td></tr>`;
    });
  }).join("");
}

function renderPrintDocument(popup: Window, html: string) {
  popup.document.open();
  popup.document.write(html);
  popup.document.close();
  window.setTimeout(async () => {
    const images = Array.from(popup.document.images);
    await Promise.all(images.map(async (image) => {
      try {
        await image.decode();
      } catch {
        image.replaceWith(popup.document.createTextNode("Preview could not be printed"));
      }
    }));
    if (popup.closed) return;
    popup.focus();
    popup.print();
  }, 250);
}

async function printAccountStatement(client: Client, statement: ReturnType<typeof buildAccountStatement>, shipments: Shipment[]) {
  const popup = window.open("", "_blank", "width=1000,height=800");
  if (!popup) return false;
  popup.document.write("<!doctype html><title>Preparing PDF</title><p>Preparing statement and label previews…</p>");
  const previews = await loadLabelPreviews(shipments);
  const shipmentRows = shipmentRowsForPrint(shipments, previews, client);
  const balanceLabel = statement.closingBalance > 0
    ? `Due from client ${preciseMoney(statement.closingBalance)}`
    : statement.closingBalance < 0
      ? `Advance / client credit ${preciseMoney(Math.abs(statement.closingBalance))}`
      : "Settled";
  const rows = statement.rows.map((row) => {
    const runningBalance = row.balance > 0
      ? `Due ${preciseMoney(row.balance)}`
      : row.balance < 0
        ? `Advance ${preciseMoney(Math.abs(row.balance))}`
        : "Settled";
    const allocations = [
      ...row.allocations,
      row.advanceCreated > 0 ? `Advance created: ${preciseMoney(row.advanceCreated)}` : "",
      row.coveredByAdvance > 0 ? `Covered by previous advance: ${preciseMoney(row.coveredByAdvance)}` : "",
    ].filter(Boolean).map(escapeHtml).join("<br>");
    return `<tr><td>${escapeHtml(formatDateTime(row.createdAt))}</td><td>${escapeHtml(row.description)}${allocations ? `<small>${allocations}</small>` : ""}</td><td>${escapeHtml(row.reference || "—")}</td><td class="amount">${row.debit > 0 ? escapeHtml(preciseMoney(row.debit)) : "—"}</td><td class="amount">${row.credit > 0 ? escapeHtml(preciseMoney(row.credit)) : "—"}</td><td class="amount">${escapeHtml(runningBalance)}</td></tr>`;
  }).join("");
  renderPrintDocument(popup, `<!doctype html><html><head><meta charset="utf-8"><title>Account statement - ${escapeHtml(clientDisplayName(client))}</title><style>
    @page{size:A4 landscape;margin:12mm}body{font:12px Arial,sans-serif;color:#1c2633;margin:0}header{border-bottom:2px solid #253b52;padding-bottom:14px;margin-bottom:18px}h1{font-size:22px;margin:0 0 5px}h2{font-size:17px;margin:0;color:#526174}.meta{display:grid;grid-template-columns:1fr 1fr;gap:6px 24px;margin:18px 0}.summary{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:18px 0}.summary div{border:1px solid #d5dce5;border-radius:6px;padding:10px}.summary small{display:block;color:#526174;margin-bottom:4px}.summary strong{font-size:15px}table{width:100%;border-collapse:collapse;font-size:10px}th,td{border-bottom:1px solid #dfe4ea;padding:7px 5px;text-align:left;vertical-align:top}th{background:#f2f5f8}.amount{text-align:right;white-space:nowrap}td small{display:block;color:#526174;line-height:1.5;margin-top:4px}.label-preview-cell{width:100px}.label-preview{display:block;width:75px;max-height:110px;object-fit:contain;border:1px solid #d5dce5;background:#fff}.note{margin-top:18px;color:#526174;font-size:10px}.actions{margin:0 0 16px}.actions button{padding:9px 14px}.shipment-row{break-inside:avoid}@media print{.actions{display:none}}
    </style></head><body><div class="actions"><button onclick="window.print()">Print / Save as PDF</button></div><header><h1>Parcel Desk</h1><h2>Client account statement · All available history</h2></header><div class="meta"><div><strong>Client:</strong> ${escapeHtml(clientDisplayName(client))}</div><div><strong>Meesho panel:</strong> ${escapeHtml(panelDisplayName(client))}</div><div><strong>Contact:</strong> ${escapeHtml(client.contactName?.trim() || client.name?.trim() || "Not set")}</div><div><strong>Email:</strong> ${escapeHtml(client.email?.trim() || "Not set")}</div><div><strong>Generated:</strong> ${escapeHtml(formatDateTime(new Date()))}</div><div><strong>Period:</strong> All available account history</div></div><div class="summary"><div><small>Total debits · product charges</small><strong>${escapeHtml(preciseMoney(statement.totalDebit))}</strong></div><div><small>Total credits · payments and advances</small><strong>${escapeHtml(preciseMoney(statement.totalCredit))}</strong></div><div><small>Closing balance</small><strong>${escapeHtml(balanceLabel)}</strong></div></div><h3>Products / orders / label previews (${shipments.length} orders)</h3><table><thead><tr><th>Date / time</th><th>Client</th><th>Product</th><th>Customer</th><th>Order / AWB</th><th>Label preview</th><th class="amount">Qty</th><th class="amount">Unit amount</th><th class="amount">Line total</th></tr></thead><tbody>${shipmentRows || `<tr><td colspan="9">No orders are recorded.</td></tr>`}</tbody></table><h3>Debit / credit history</h3><table><thead><tr><th>Date / time</th><th>Product / payment details</th><th>Order / reference</th><th class="amount">Debit</th><th class="amount">Credit</th><th class="amount">Balance</th></tr></thead><tbody>${rows || `<tr><td colspan="6">No account activity is recorded.</td></tr>`}</tbody><tfoot><tr><th colspan="3">Totals</th><th class="amount">${escapeHtml(preciseMoney(statement.totalDebit))}</th><th class="amount">${escapeHtml(preciseMoney(statement.totalCredit))}</th><th class="amount">${escapeHtml(balanceLabel)}</th></tr></tfoot></table><p class="note">Payments are applied to the oldest unpaid product charges first. Any extra payment is shown as advance / client credit. This is an operational account statement, not a GST tax invoice.</p></body></html>`);
  return true;
}

export function DashboardPage({ clients, balances, shipments, returns, ledgerEntries, dailyActivity, dailyLoading = false, selectedDate, onDateChange, onGoOrders, profileRole = "admin" }: {
  clients: Client[];
  balances: ClientBalance[];
  shipments: Shipment[];
  returns: ReturnRecord[];
  ledgerEntries: LedgerEntry[];
  dailyActivity?: Pick<WorkspaceData, "shipments" | "returns" | "ledgerEntries">;
  dailyLoading?: boolean;
  selectedDate: string;
  onDateChange: (value: string) => void;
  onGoOrders: () => void;
  profileRole?: string;
}) {
  const dailyShipments = dailyActivity?.shipments ?? shipments.filter((shipment) => dayMatches(shipment.createdAt, selectedDate));
  const dailyReturns = dailyActivity?.returns ?? returns.filter((record) => dayMatches(record.createdAt, selectedDate));
  const dailyLedger = dailyActivity?.ledgerEntries ?? ledgerEntries.filter((entry) => dayMatches(entry.createdAt, selectedDate));
  const cashIn = dailyLedger.reduce((sum, entry) => sum + Math.max(entry.cashDelta, 0), 0);
  const cashOut = dailyLedger.reduce((sum, entry) => sum + Math.max(-entry.cashDelta, 0), 0);
  const payable = balances.reduce((sum, balance) => sum + balance.payable, 0);
  const receivable = clients.reduce((sum, client) => sum + clientPendingAmount(client.id, shipments, balances), 0);
  const waitingInspection = returns.filter((record) => record.condition === "quarantine").length;
  const ownBalance = balances[0] ?? { payable: 0, receivable: 0 };
  const recentEntries = [...ledgerEntries].sort((left, right) => (timestampDate(right.createdAt)?.getTime() ?? 0) - (timestampDate(left.createdAt)?.getTime() ?? 0)).slice(0, 5);

  return <div className="page-stack">
    {profileRole === "client" ? (
      <section className="panel-card">
        <div className="panel-heading">
          <div><span className="eyebrow">MY WALLET</span><h3>Account balance</h3><p>Orders, returns and payment entries linked to your panel.</p></div>
          <WalletCards size={22} />
        </div>
        <div className="stat-grid stat-grid-four">
          <StatCard label="Available for payout" value={formatMoney(ownBalance.payable)} detail="Parcel Desk owes you" icon={<ArrowDownLeft size={18} />} tone="green" />
          <StatCard label="Due from you" value={formatMoney(ownBalance.receivable)} detail="Open product and account charges" icon={<ArrowUpRightFromSquare size={18} />} tone="amber" />
          <StatCard label="Prepaid wallet" value={formatMoney(ownBalance.walletBalance ?? 0)} detail="Wallet after label charges" icon={<WalletCards size={18} />} tone="blue" />
          <StatCard label="Orders tracked" value={String(shipments.length)} detail={`${returns.length} return${returns.length === 1 ? "" : "s"} recorded`} icon={<PackageCheck size={18} />} tone="blue" />
        </div>
        <div className="client-detail-section">
          <h3>Recent account activity</h3>
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>Activity</th><th>Details</th><th>Cash movement</th><th>Recorded</th></tr></thead>
              <tbody>
                {recentEntries.map((entry) => (
                  <tr key={entry.id}>
                    <td>{ledgerLabel(entry)}</td><td>{entry.description}</td>
                    <td className={entry.cashDelta < 0 ? "money-negative" : entry.cashDelta > 0 ? "money-positive" : ""}>
                      {entry.cashDelta ? `${entry.cashDelta > 0 ? "+" : "−"}${formatMoney(Math.abs(entry.cashDelta))}` : "—"}
                    </td>
                    <td>{formatDateTime(entry.createdAt)}</td>
                  </tr>
                ))}
                {!recentEntries.length ? <tr><td colSpan={4}>No account activity yet.</td></tr> : null}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    ) : null}
    <div className="daily-toolbar"><div><span className="eyebrow">DAILY REPORT</span><h2>What moved today?</h2><p>Orders and money entries created on this date. Balances show current totals.{dailyLoading ? " Updating report…" : ""}</p></div><label className="date-field"><span>Date</span><input className="input" type="date" value={selectedDate} onChange={(event) => onDateChange(event.target.value)} /></label></div>
    <div className="stat-grid">
      <StatCard label="Labels added" value={String(dailyShipments.length)} detail="Uploaded on selected date" icon={<PackageOpen size={19} />} tone="blue" />
      <StatCard label="Returns recorded" value={String(dailyReturns.length)} detail={`${waitingInspection} waiting for inspection`} icon={<ShieldAlert size={19} />} tone="amber" />
      <StatCard label="Money received" value={formatMoney(cashIn)} detail="Ledger entries for selected date" icon={<ArrowDownLeft size={19} />} tone="green" />
      <StatCard label="Money paid out" value={formatMoney(cashOut)} detail="Ledger entries for selected date" icon={<ArrowUpRight size={19} />} tone="rose" />
    </div>
    <div className="stat-grid stat-grid-secondary">
      <StatCard label="Due to clients" value={formatMoney(payable)} detail="Current payable balance" icon={<WalletCards size={18} />} tone="green" />
      <StatCard label="Due from clients" value={formatMoney(receivable)} detail="Current receivable balance" icon={<ArrowUpRightFromSquare size={18} />} tone="blue" />
      <StatCard label="Delivered orders" value={String(shipments.filter((shipment) => shipment.status === "delivered").length)} detail="Current status across loaded orders" icon={<PackageCheck size={18} />} tone="violet" />
      <StatCard label="RTO orders" value={String(shipments.filter((shipment) => shipment.status === "rto").length)} detail="Current status across loaded orders" icon={<ClipboardList size={18} />} tone="amber" />
    </div>
    <section className="panel-card">
      <div className="panel-heading"><div><h3>Client balances</h3><p>Current amounts, with activity for the selected day.</p></div><button className="button button-secondary button-small" onClick={onGoOrders} type="button">View orders</button></div>
      <div className="table-wrap"><table className="data-table"><thead><tr><th>Client / panel</th><th>Labels added</th><th>Money received</th><th>Money paid</th><th>Due to client</th><th>Due from client</th></tr></thead><tbody>
        {clients.map((client) => {
          const balance = balances.find((row) => row.clientId === client.id);
          const clientOrders = dailyShipments.filter((row) => row.clientId === client.id).length;
          const clientLedger = dailyLedger.filter((row) => row.clientId === client.id);
          return <tr key={client.id}><td><div className="table-primary">{client.businessName || client.name}</div><div className="table-secondary">{client.panelName}</div></td><td>{clientOrders}</td><td className="money-positive">{formatMoney(clientLedger.reduce((sum, entry) => sum + Math.max(entry.cashDelta, 0), 0))}</td><td>{formatMoney(clientLedger.reduce((sum, entry) => sum + Math.max(-entry.cashDelta, 0), 0))}</td><td className="money-positive">{formatMoney(balance?.payable ?? 0)}</td><td>{formatMoney(clientPendingAmount(client.id, shipments, balances))}</td></tr>;
        })}
        {clients.length === 0 ? <tr><td colSpan={6}><EmptyState title="No clients yet" text="Add your first client to start tracking panels and balances." /></td></tr> : null}
      </tbody></table></div>
    </section>
    <p className="data-note">Invoice totals are reference only; record actual Meesho settlements in Money.</p>
  </div>;
}

export function OrdersPage({ shipments, clients, canManage, canUpload = canManage, search, onSearch, onUpload, onRecoverNames, onBulkLabelPdf, onBulkDelete, onEdit, onDelete, onDownloadLabel }: {
  shipments: Shipment[];
  clients: Client[];
  canManage: boolean;
  canUpload?: boolean;
  search: string;
  onSearch: (value: string) => void;
  onUpload: () => void;
  onRecoverNames?: () => void;
  onBulkLabelPdf?: () => void;
  onBulkDelete?: () => void;
  onEdit: (shipment: Shipment) => void;
  onDelete?: (shipment: Shipment) => void;
  onDownloadLabel: (shipment: Shipment) => void;
}) {
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 50;
  const clientsById = useMemo(() => new Map(clients.map((client) => [client.id, client])), [clients]);
  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return shipments.filter((shipment) => {
      if (!needle) return true;
      const client = clientsById.get(shipment.clientId);
      return [shipment.orderNumber, shipment.subOrderNumber, shipment.awb, shipment.customerName, shipment.customerAddress, client?.name, ...shipment.items.flatMap((item) => [item.productName, item.sku])].some((value) => value?.toLowerCase().includes(needle));
    });
  }, [shipments, clientsById, search]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const visiblePage = Math.min(currentPage, pageCount);
  const pageShipments = filtered.slice((visiblePage - 1) * pageSize, visiblePage * pageSize);

  useEffect(() => {
    setCurrentPage(1);
  }, [search]);

  useEffect(() => {
    setCurrentPage((page) => Math.min(page, pageCount));
  }, [pageCount]);

  return <div className="page-stack">
    <div className="page-toolbar"><div className="search-box"><Search size={17} /><input aria-label="Search orders" placeholder="Search order, AWB, SKU or customer" value={search} onChange={(event) => onSearch(event.target.value)} /></div>{canUpload || onRecoverNames || onBulkLabelPdf || onBulkDelete ? <div className="page-toolbar-actions">{onBulkLabelPdf ? <button className="button button-secondary" type="button" onClick={onBulkLabelPdf}><Download size={15} />Bulk label PDF</button> : null}{onBulkDelete ? <button className="button button-secondary danger-button" type="button" onClick={onBulkDelete}><Trash2 size={15} />Bulk delete by AWB</button> : null}{onRecoverNames ? <button className="button button-secondary" type="button" onClick={onRecoverNames}><ScanSearch size={15} />Recover names from labels</button> : null}{canUpload ? <button className="button button-primary" type="button" onClick={onUpload}><Plus size={17} />Upload label</button> : null}</div> : null}</div>
    <section className="panel-card table-panel"><div className="panel-heading"><div><h3>Shipment ledger</h3><p>{filtered.length} shipment{filtered.length === 1 ? "" : "s"} · order details and tracking IDs</p></div><span className="date-range-chip">Latest activity</span></div>
      <div className="table-wrap"><table className="data-table"><thead><tr><th>Order / customer</th><th>Product</th><th>Client / panel</th><th>AWB</th><th>Product amount</th><th>Action</th></tr></thead><tbody>
        {pageShipments.map((shipment) => {
          const client = clientsById.get(shipment.clientId);
          const productAmount = (shipment.items ?? []).reduce((sum, item) => sum + Math.max(0, Number(item.unitCost) || 0) * Math.max(0, Number(item.quantity) || 0), 0);
          const invoiceAmount = Number(shipment.invoiceTotal);
          const amountToShow = productAmount || (Number.isFinite(invoiceAmount) ? invoiceAmount : 0);
          const storedCustomerName = shipment.customerName?.trim() ?? "";
          const customerName = isDisplayableCustomerName(storedCustomerName) ? storedCustomerName : "Customer name unavailable";
          const storedProductName = shipment.items[0]?.productName ?? "";
          const productName = isDisplayableProductName(storedProductName) ? storedProductName.trim() : "Product name unavailable";
          const clientName = client?.businessName?.trim() || client?.name?.trim() || shipment.clientName?.trim() || "Client name missing";
          const panelName = client?.panelName?.trim() || client?.name?.trim() || "";
          const hasLabel = Boolean(shipment.labelPath || shipment.labelUrl);
          return <tr key={shipment.id}>
            <td><div className="table-primary">{customerName}</div><div className="table-secondary">{shipment.orderNumber}{shipment.subOrderNumber ? ` · ${shipment.subOrderNumber}` : ""}</div><div className="table-tertiary">{formatDateTime(shipment.createdAt)}</div><div className="table-tertiary truncate-address">{shipment.customerAddress}</div></td>
            <td><div className="table-primary">{productName}</div><div className="table-secondary">{shipment.items[0]?.sku?.trim() || "No SKU"}{shipment.items.length > 1 ? ` · +${shipment.items.length - 1} more` : ""} · Qty {shipment.items.reduce((sum, item) => sum + item.quantity, 0)}</div></td>
            <td><div className="table-primary">{clientName}</div><div className="table-secondary">{panelName}</div></td>
            <td><span className="mono-chip">{shipment.awb}</span>{shipment.courier ? <div className="table-secondary">{shipment.courier}</div> : null}</td>
            <td>{formatMoney(amountToShow)}</td>
            <td><div className="table-actions-stack"><button className="button button-secondary button-small" type="button" onClick={() => onDownloadLabel(shipment)} disabled={!hasLabel} title={hasLabel ? "Download this shipment label" : "No label file is saved for this shipment"}><Download size={13} />{hasLabel ? "Download label" : "Label unavailable"}</button>{canManage ? <button className="button button-secondary button-small" type="button" onClick={() => onEdit(shipment)}><Pencil size={13} />Edit</button> : null}{onDelete ? <button className="button button-secondary button-small danger-button" type="button" onClick={() => onDelete(shipment)} title={`Delete order ${shipment.orderNumber}; its linked wallet charge will be reversed`} aria-label={`Delete order ${shipment.orderNumber}`}><Trash2 size={14} />Delete</button> : null}</div></td>
          </tr>;
        })}
        {filtered.length === 0 ? <tr><td colSpan={6}><EmptyState title="No shipments match" text={shipments.length ? "Try another search." : "Upload a label to create the first shipment."} action={canUpload && shipments.length === 0 ? onUpload : undefined} /></td></tr> : null}
      </tbody></table></div>
      {filtered.length > 0 ? <div className="orders-pagination"><span>Showing {(visiblePage - 1) * pageSize + 1}–{Math.min(visiblePage * pageSize, filtered.length)} of {filtered.length}</span><div><button className="button button-secondary button-small" type="button" onClick={() => setCurrentPage((page) => Math.max(1, page - 1))} disabled={visiblePage === 1} aria-label="Previous orders page">Previous</button><span>Page {visiblePage} of {pageCount}</span><button className="button button-secondary button-small" type="button" onClick={() => setCurrentPage((page) => Math.min(pageCount, page + 1))} disabled={visiblePage === pageCount} aria-label="Next orders page">Next</button></div></div> : null}
    </section>
  </div>;
}

export function StockPage({ products, movements, loading = false, selectedDate, onDateChange, onAddStock, onRestock }: {
  products: StockProduct[];
  movements: StockMovement[];
  loading?: boolean;
  selectedDate: string;
  onDateChange: (value: string) => void;
  onAddStock: (product?: StockProduct) => void;
  onRestock: (product: StockProduct) => void;
}) {
  const received = movements.filter((movement) => movement.movementType === "stock_in");
  const dispatched = movements.filter((movement) => movement.movementType === "shipment_out");
  const unitsReceived = received.reduce((sum, movement) => sum + movement.quantityDelta, 0);
  const unitsDispatched = dispatched.reduce((sum, movement) => sum + Math.abs(movement.quantityDelta), 0);
  const dailyMargin = dispatched.reduce((sum, movement) => sum + Math.abs(movement.quantityDelta) * movement.marginPerUnit, 0);
  const dailyByProduct = new Map<string, { received: number; dispatched: number }>();
  for (const movement of movements) {
    const totals = dailyByProduct.get(movement.stockProductId) ?? { received: 0, dispatched: 0 };
    if (movement.movementType === "stock_in") totals.received += movement.quantityDelta;
    else totals.dispatched += Math.abs(movement.quantityDelta);
    dailyByProduct.set(movement.stockProductId, totals);
  }
  const currentUnits = products.reduce((sum, product) => sum + product.quantityOnHand, 0);
  const stockValue = products.reduce((sum, product) => sum + Math.max(0, product.quantityOnHand) * product.unitPurchaseCost, 0);

  return <div className="page-stack">
    <div className="page-toolbar">
      <div className="toolbar-description"><span className="eyebrow">ADMIN-ONLY INVENTORY</span><strong>Stock reduces when an order is marked dispatched. Negative stock is allowed and flagged.</strong></div>
      <div className="stock-toolbar-actions"><label className="date-field"><span>Movement date</span><input className="input" type="date" value={selectedDate} onChange={(event) => onDateChange(event.target.value)} /></label><button className="button button-primary" type="button" onClick={() => onAddStock()}><Plus size={16} />Receive stock</button></div>
    </div>
    <div className="stat-grid">
      <StatCard label="Units on hand" value={currentUnits.toLocaleString("en-IN")} detail={`${products.length} tracked products`} icon={<PackageOpen size={19} />} tone={currentUnits < 0 ? "rose" : "blue"} />
      <StatCard label="Stock received" value={unitsReceived.toLocaleString("en-IN")} detail="Units added on selected date" icon={<ArrowDownLeft size={19} />} tone="green" />
      <StatCard label="Stock dispatched" value={unitsDispatched.toLocaleString("en-IN")} detail="Units deducted on selected date" icon={<ArrowUpRight size={19} />} tone="amber" />
      <StatCard label="Internal margin" value={formatMoney(dailyMargin)} detail="Fixed margin on dispatched units · admin only" icon={<WalletCards size={19} />} tone="violet" />
    </div>
    <section className="panel-card table-panel">
      <div className="panel-heading"><div><h3>Product stock</h3><p>Purchase cost and margin stay private to administrators. Current stock value: {formatMoney(stockValue)}.</p></div></div>
      <div className="table-wrap"><table className="data-table"><thead><tr><th>Product / SKU</th><th>On hand</th><th>Purchase cost / unit</th><th>Margin / unit</th><th>Stock value</th><th>Received on date</th><th>Dispatched on date</th><th>Action</th></tr></thead><tbody>
        {products.map((product) => {
          const daily = dailyByProduct.get(product.id) ?? { received: 0, dispatched: 0 };
          return <tr key={product.id}>
            <td><div className="table-primary">{product.productName}</div><div className="table-secondary">{product.sku || "No SKU"}</div></td>
            <td className={product.quantityOnHand <= 0 ? "money-negative" : ""}>{product.quantityOnHand <= 0 ? `${product.quantityOnHand} · OUT OF STOCK` : product.quantityOnHand}</td>
            <td>{formatMoney(product.unitPurchaseCost)}</td><td>{formatMoney(product.marginPerUnit)}</td>
            <td>{formatMoney(Math.max(0, product.quantityOnHand) * product.unitPurchaseCost)}</td>
            <td>{daily.received}</td><td className={product.quantityOnHand < 0 && daily.dispatched > 0 ? "money-negative" : ""}>{daily.dispatched}</td>
            <td><button className="button button-secondary button-small" type="button" onClick={() => onRestock(product)}><Plus size={13} />Receive stock</button></td>
          </tr>;
        })}
        {!products.length ? <tr><td colSpan={8}>{loading ? "Loading stock…" : <EmptyState title="No stock recorded" text="Add a product, opening quantity, purchase cost and internal margin to begin." action={() => onAddStock()} />}</td></tr> : null}
      </tbody></table></div>
    </section>
    <section className="panel-card table-panel">
      <div className="panel-heading"><div><h3>Stock movements</h3><p>{movements.length} movement{movements.length === 1 ? "" : "s"} on {formatInputDate(selectedDate)}.</p></div></div>
      <div className="table-wrap"><table className="data-table"><thead><tr><th>Recorded</th><th>Movement</th><th>Product</th><th>Quantity</th><th>Purchase cost / unit</th><th>Internal margin / unit</th><th>Order / note</th></tr></thead><tbody>
        {movements.map((movement) => <tr key={movement.id}>
          <td>{formatDateTime(movement.createdAt)}</td>
          <td>{movement.movementType === "stock_in" ? "Stock received" : "Shipment dispatched"}</td>
          <td><div className="table-primary">{movement.productName}</div><div className="table-secondary">{movement.sku || "No SKU"}</div></td>
          <td className={movement.quantityDelta < 0 ? "money-negative" : "money-positive"}>{movement.quantityDelta > 0 ? `+${movement.quantityDelta}` : movement.quantityDelta}</td>
          <td>{formatMoney(movement.unitPurchaseCost)}</td><td>{formatMoney(movement.marginPerUnit)}</td><td>{movement.note || "—"}</td>
        </tr>)}
        {!movements.length ? <tr><td colSpan={7}>{loading ? "Loading stock movements…" : "No stock movements for this date."}</td></tr> : null}
      </tbody></table></div>
    </section>
  </div>;
}

function normalizedReturnCode(value: string) {
  return value.replace(/[^a-z0-9]/gi, "").toUpperCase();
}

function returnIdentity(record: ReturnRecord) {
  const shipmentKey = record.shipmentId || normalizedReturnCode(record.awb) || record.id;
  const trackingKey = normalizedReturnCode(record.returnAwb ?? "") || normalizedReturnCode(record.awb) || record.id;
  return `${record.clientId}:${shipmentKey}:${trackingKey}`;
}

export function ReturnsPage({ returns, clients, canManage, profileRole, onAdd, onView, onShare, onClaimUpdate, onDelete }: {
  returns: ReturnRecord[];
  clients: Client[];
  canManage: boolean;
  profileRole: string;
  onAdd: () => void;
  onView: (record: ReturnRecord, fileIndex: number) => void;
  onShare: (record: ReturnRecord) => void;
  onClaimUpdate: (id: string, status: ReturnRecord["claimStatus"]) => void;
  onDelete?: (record: ReturnRecord) => void;
}) {
  const clientSummaries = useMemo(() => {
    const grouped = new Map<string, { records: number; uniqueReturns: Map<string, ReturnRecord> }>();
    for (const record of returns) {
      const summary = grouped.get(record.clientId) ?? { records: 0, uniqueReturns: new Map<string, ReturnRecord>() };
      summary.records += 1;
      const key = returnIdentity(record);
      const existing = summary.uniqueReturns.get(key);
      if (!existing || record.quantity > existing.quantity) summary.uniqueReturns.set(key, record);
      grouped.set(record.clientId, summary);
    }
    return Array.from(grouped, ([clientId, summary]) => ({
      clientId,
      records: summary.records,
      uniqueReturns: summary.uniqueReturns.size,
      units: Array.from(summary.uniqueReturns.values()).reduce((sum, record) => sum + Math.max(0, Number(record.quantity) || 0), 0),
    })).sort((left, right) => right.uniqueReturns - left.uniqueReturns);
  }, [returns]);
  const duplicateCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const record of returns) {
      const key = returnIdentity(record);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [returns]);
  const uniqueReturnCount = clientSummaries.reduce((sum, summary) => sum + summary.uniqueReturns, 0);

  return <div className="page-stack">
    <div className="page-toolbar"><div className="toolbar-description"><span className="eyebrow">REVERSE LOGISTICS</span><strong>Returns and RTO are tracked separately from delivered orders.</strong></div>{canManage ? <button className="button button-primary" type="button" onClick={onAdd}><Plus size={17} />Record return</button> : null}</div>
    <section className="panel-card table-panel"><div className="panel-heading"><div><h3>Returns by client</h3><p>{uniqueReturnCount} unique return tracking record{uniqueReturnCount === 1 ? "" : "s"} · duplicate scans are counted once</p></div></div>
      <div className="table-wrap"><table className="data-table"><thead><tr><th>Client / panel</th><th>Inspection records</th><th>Unique returns</th><th>Returned units</th></tr></thead><tbody>
        {clientSummaries.map((summary) => {
          const client = clients.find((row) => row.id === summary.clientId);
          return <tr key={summary.clientId}><td><div className="table-primary">{client?.businessName || client?.name || "Client"}</div><div className="table-secondary">{client?.panelName ?? ""}</div></td><td>{summary.records}</td><td>{summary.uniqueReturns}</td><td>{summary.units}</td></tr>;
        })}
        {!clientSummaries.length ? <tr><td colSpan={4}>No returns have been recorded.</td></tr> : null}
      </tbody></table></div>
    </section>
    <section className="panel-card table-panel"><div className="panel-heading"><div><h3>Return inspections</h3><p>{returns.length} inspection record{returns.length === 1 ? "" : "s"} · {uniqueReturnCount} unique AWBs · {returns.filter((record) => record.condition === "quarantine").length} records waiting for inspection</p></div><span className="date-range-chip">Evidence is private</span></div>
      <div className="table-wrap"><table className="data-table"><thead><tr><th>Order / AWB</th><th>Product / client</th><th>Condition</th><th>Evidence</th><th>Claim</th><th>Received</th>{onDelete ? <th>Action</th> : null}</tr></thead><tbody>
        {returns.map((record) => {
          const client = clients.find((row) => row.id === record.clientId);
          const isDuplicate = (duplicateCounts.get(returnIdentity(record)) ?? 0) > 1;
          return <tr key={record.id} className={isDuplicate ? "return-duplicate-row" : ""}><td><div className="table-primary">{record.orderNumber}</div><div className="table-secondary">AWB {record.awb}{record.returnAwb ? ` · Return ${record.returnAwb}` : ""}</div>{isDuplicate ? <div className="table-tertiary">Duplicate tracking record</div> : null}</td>
            <td><div className="table-primary">{record.productName}</div><div className="table-secondary">{client?.name ?? "Client"} · Qty {record.quantity}</div><div className="table-tertiary">{record.reason || "No reason recorded"}</div></td>
            <td><span className={`condition-pill condition-${record.condition}`}>{conditionLabel(record.condition)}</span></td>
            <td><div className="evidence-buttons">{record.evidence.map((file, index) => <button key={file.path} className="button button-ghost button-small" type="button" onClick={() => onView(record, index)}>{file.contentType.startsWith("video/") ? "Video" : "Photo"} {index + 1}</button>)}{record.evidence.length === 0 ? <span className="table-secondary">No evidence</span> : null}</div>{canManage ? <button className={`share-button ${record.sharedWithClient ? "is-shared" : ""}`} type="button" onClick={() => onShare(record)}>{record.sharedWithClient ? "Visible to client" : "Share with client"}</button> : profileRole === "client" ? <span className="table-secondary">Shared with your panel</span> : null}</td>
            <td>{canManage ? <select className={`claim-select claim-${record.claimStatus}`} value={record.claimStatus} onChange={(event) => onClaimUpdate(record.id, event.target.value as ReturnRecord["claimStatus"])} aria-label={`Claim status for order ${record.orderNumber}`}><option value="not_raised">Not raised</option><option value="raised">Raised</option><option value="approved">Approved</option><option value="rejected">Rejected</option></select> : <span className={`condition-pill condition-${record.claimStatus}`}>{record.claimStatus.replace("_", " ")}</span>}{record.claimAmount > 0 ? <div className="table-secondary">{formatMoney(record.claimAmount)}</div> : null}</td><td>{formatDate(record.createdAt)}</td>{onDelete ? <td><button className="button button-secondary button-small danger-button" type="button" onClick={() => onDelete(record)} aria-label={`Delete return record for AWB ${record.awb}`}><Trash2 size={14} />Delete</button></td> : null}</tr>;
        })}
        {returns.length === 0 ? <tr><td colSpan={onDelete ? 7 : 6}><EmptyState title="No returns recorded" text={profileRole === "client" ? "Shared return inspections will appear here." : "Scan the original AWB to load its client and order details, then record the return."} action={canManage ? onAdd : undefined} /></td></tr> : null}
      </tbody></table></div>
    </section>
  </div>;
}

export function ClientsPage({ clients, balances, shipments, ledgerEntries, canAdd, canRecordPayment, canManageWallet, onAdd, onRecordPayment, onWalletEntry, onEditClient, onManageLogin, onDeleteClient }: { clients: Client[]; balances: ClientBalance[]; shipments: Shipment[]; ledgerEntries: LedgerEntry[]; canAdd: boolean; canRecordPayment: boolean; canManageWallet: boolean; onAdd: () => void; onRecordPayment: (clientId: string, dueFromClient?: number) => void; onWalletEntry: (clientId: string, action: "wallet-credit" | "wallet-debit") => void; onEditClient: (client: Client) => void; onManageLogin: (client: Client) => void; onDeleteClient?: (client: Client) => void }) {
  const [selectedClientId, setSelectedClientId] = useState("");
  const activeClients = clients.filter((client) => client.active);
  const selectedClient = activeClients.find((client) => client.id === selectedClientId);
  return <div className="page-stack">
    <div className="page-toolbar"><div className="toolbar-description"><span className="eyebrow">CLIENT DIRECTORY</span><strong>{activeClients.length} active client{activeClients.length === 1 ? "" : "s"}</strong></div>{canAdd ? <button className="button button-primary" type="button" onClick={onAdd}><Plus size={17} />Add client</button> : null}</div>
    <div className="client-grid">{activeClients.map((client) => {
      const balance = balances.find((row) => row.clientId === client.id);
      const clientShipments = shipments.filter((row) => row.clientId === client.id);
      const clientOrders = clientShipments.length;
      const pending = clientPendingAmount(client.id, shipments, balances);
      return <article className="client-card" key={client.id}>
        <div className="client-card-main" role="button" tabIndex={0} onClick={() => setSelectedClientId(client.id)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setSelectedClientId(client.id); } }} aria-label={`Open full profile for ${client.businessName || client.name}`}>
          <div className="client-card-top"><span className="client-avatar">{initials(client.businessName || client.name)}</span><span className={`live-dot ${client.active ? "" : "inactive"}`} title={client.active ? "Active" : "Inactive"} /></div>
          <h3>{client.businessName || client.name}</h3><p>{client.panelName}</p>
          <span className="client-details-trigger"><Eye size={13} />Open full client profile</span>
          <div className="client-stats">
            <div><small>Shipments</small><strong>{clientOrders}</strong></div>
            <div><small>Prepaid wallet</small><strong className={(balance?.walletBalance ?? 0) < 0 ? "money-negative" : ""}>{formatMoney(balance?.walletBalance ?? 0)}</strong></div>
            <div><small>Due to client</small><strong className="money-positive">{formatMoney(balance?.payable ?? 0)}</strong></div>
            <div><small>{pending < 0 ? "Client credit" : "Pending from client"}</small><strong>{formatMoney(Math.abs(pending))}</strong></div>
          </div>
        </div>
        <div className="client-card-footer"><span>{client.serviceFeePercent}% service fee</span>{canRecordPayment ? <button className="button button-secondary button-small client-payment-button" type="button" onClick={() => onRecordPayment(client.id, pending)}><ArrowDownLeft size={13} />Record payment</button> : <span className="active-label"><i />Active</span>}{onDeleteClient ? <button className="button button-secondary button-small danger-button" type="button" onClick={(event) => { event.stopPropagation(); onDeleteClient(client); }}><X size={13} />Archive</button> : null}</div>
      </article>;
    })}{activeClients.length === 0 ? <div className="empty-card"><EmptyState title="No active clients" text={clients.length ? "All client records are archived. Their orders and payment history remain saved." : "Add a client and panel to begin tracking orders and payments."} action={canAdd ? onAdd : undefined} /></div> : null}</div>
    {selectedClient ? <ClientDetailsModal client={selectedClient} shipments={shipments.filter((shipment) => shipment.clientId === selectedClient.id)} ledgerEntries={ledgerEntries.filter((entry) => entry.clientId === selectedClient.id)} clientBalance={balances.find((balance) => balance.clientId === selectedClient.id)} canRecordPayment={canRecordPayment} canManageWallet={canManageWallet} canEdit={canAdd} onRecordPayment={(clientId, due) => { setSelectedClientId(""); onRecordPayment(clientId, due); }} onWalletEntry={(clientId, action) => { setSelectedClientId(""); onWalletEntry(clientId, action); }} onEditClient={(client) => { setSelectedClientId(""); onEditClient(client); }} onManageLogin={(client) => { setSelectedClientId(""); onManageLogin(client); }} onClose={() => setSelectedClientId("")} /> : null}
  </div>;
}

function ClientDetailsModal({ client, shipments, ledgerEntries, clientBalance, canRecordPayment, canManageWallet, canEdit, onRecordPayment, onWalletEntry, onEditClient, onManageLogin, onClose }: { client: Client; shipments: Shipment[]; ledgerEntries: LedgerEntry[]; clientBalance?: ClientBalance; canRecordPayment: boolean; canManageWallet: boolean; canEdit: boolean; onRecordPayment: (clientId: string, dueFromClient?: number) => void; onWalletEntry: (clientId: string, action: "wallet-credit" | "wallet-debit") => void; onEditClient: (client: Client) => void; onManageLogin: (client: Client) => void; onClose: () => void }) {
  const demoClient = client.id.startsWith("demo-");
  const [fullHistory, setFullHistory] = useState<{ shipments: Shipment[]; ledgerEntries: LedgerEntry[] } | null>(null);
  const [historyLoading, setHistoryLoading] = useState(!demoClient);
  const [historyError, setHistoryError] = useState("");
  const [statementError, setStatementError] = useState("");
  const [statementLoading, setStatementLoading] = useState(false);

  useEffect(() => {
    if (demoClient) return;
    let active = true;
    setFullHistory(null);
    setHistoryError("");
    setHistoryLoading(true);
    loadClientHistory(client.id).then((history) => {
      if (active) setFullHistory(history);
    }).catch((issue: unknown) => {
      if (active) setHistoryError(issue instanceof Error ? issue.message : "Full client history could not be loaded.");
    }).finally(() => {
      if (active) setHistoryLoading(false);
    });
    return () => { active = false; };
  }, [client.id, demoClient]);

  const allShipments = demoClient ? shipments : fullHistory?.shipments ?? shipments;
  const allLedgerEntries = demoClient ? ledgerEntries : fullHistory?.ledgerEntries ?? ledgerEntries;
  const orderedShipments = [...allShipments].sort((left, right) => (timestampDate(right.createdAt)?.getTime() ?? 0) - (timestampDate(left.createdAt)?.getTime() ?? 0));
  const orderedEntries = [...allLedgerEntries].sort((left, right) => (timestampDate(right.createdAt)?.getTime() ?? 0) - (timestampDate(left.createdAt)?.getTime() ?? 0));
  const products = useMemo(() => {
    const totals = new Map<string, { productName: string; sku: string; quantity: number; amount: number }>();
    for (const shipment of allShipments) {
      for (const item of shipment.items ?? []) {
        const sku = item.sku?.trim() ?? "";
        const productName = item.productName?.trim() || "Unknown product";
        const key = sku ? `sku:${sku.toLowerCase()}` : `name:${productName.toLowerCase()}`;
        const total = totals.get(key) ?? { productName, sku, quantity: 0, amount: 0 };
        total.quantity += Math.max(0, Number(item.quantity) || 0);
        total.amount += Math.max(0, Number(item.unitCost) || 0) * Math.max(0, Number(item.quantity) || 0);
        totals.set(key, total);
      }
    }
    return [...totals.values()].sort((left, right) => right.quantity - left.quantity);
  }, [allShipments]);
  const totalUnits = products.reduce((sum, product) => sum + product.quantity, 0);
  const totalProductAmount = products.reduce((sum, product) => sum + product.amount, 0);
  const accountStatement = useMemo(() => buildAccountStatement(allShipments, allLedgerEntries), [allShipments, allLedgerEntries]);
  const deliveredCount = allShipments.filter((shipment) => shipment.status === "delivered").length;
  const returnCount = allShipments.filter((shipment) => ["rto", "return_initiated", "returned"].includes(shipment.status)).length;
  const dueFromClient = clientPendingAmount(client.id, allShipments, clientBalance ? [clientBalance] : []);
  const dueToClient = clientBalance?.payable ?? 0;

  async function handlePrintAccountStatement() {
    setStatementError("");
    setStatementLoading(true);
    try {
      if (!await printAccountStatement(client, accountStatement, allShipments)) {
        setStatementError("Allow pop-ups in your browser to print or save this statement as PDF.");
      }
    } catch (issue) {
      setStatementError(issue instanceof Error ? issue.message : "The account statement could not be prepared.");
    } finally {
      setStatementLoading(false);
    }
  }

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="modal-card modal-wide client-details-modal" role="dialog" aria-modal="true" aria-labelledby="client-details-title">
      <header className="modal-header"><div><span className="modal-icon"><Eye size={18} /></span><div><h2 id="client-details-title">{client.businessName || client.name}</h2><p>{client.panelName} · full client profile and account history</p></div></div><button className="icon-button" type="button" onClick={onClose} aria-label="Close client details"><X size={19} /></button></header>
      <div className="modal-body client-details-body">
        <div className="client-detail-summary" aria-label="Client shipment totals">
          <div><small>Label orders</small><strong>{allShipments.length}</strong></div>
          <div><small>Products shipped</small><strong>{totalUnits}</strong></div>
          <div><small>Product amount</small><strong>{formatMoney(totalProductAmount)}</strong></div>
          <div><small>{dueFromClient < 0 ? "Client advance" : dueFromClient > 0 ? "Pending from client" : "Account balance"}</small><strong className={dueFromClient > 0 ? "money-negative" : dueFromClient < 0 ? "money-positive" : ""}>{formatMoney(Math.abs(dueFromClient))}</strong></div>
          <div><small>Delivered</small><strong>{deliveredCount}</strong></div>
          <div><small>RTO / returned</small><strong>{returnCount}</strong></div>
        </div>
        <div className="client-detail-grid">
          <div><small>Business name</small><strong>{client.businessName || client.name}</strong></div>
          <div><small>Account / contact name</small><strong>{client.contactName || client.name}</strong></div>
          <div><small>Phone</small><strong>{client.phone || "Not added"}</strong></div>
          <div><small>Contact email</small><strong>{client.email || "Not added"}</strong></div>
          <div><small>Parcel Desk login ID</small><strong>{client.loginEmail || "Not set"}</strong></div>
          <div><small>Password</small><strong>{client.authUid ? "Hidden · reset with admin control" : "No linked login"}</strong></div>
          <div><small>Meesho panel</small><strong>{client.panelName}</strong></div>
          <div><small>Client record ID</small><strong className="mono-chip">{client.id}</strong></div>
          <div><small>Supabase login UID</small><strong className="mono-chip">{client.authUid || "Not linked"}</strong></div>
          <div><small>{dueFromClient < 0 ? "Client credit" : "Pending from client"}</small><strong>{formatMoney(Math.abs(dueFromClient))}</strong></div>
          <div><small>Due to client</small><strong>{formatMoney(dueToClient)}</strong></div>
        </div>
        {canRecordPayment || canManageWallet || canEdit ? <div className="client-detail-actions">{canRecordPayment ? <button className="button button-primary button-small" type="button" disabled={historyLoading} onClick={() => onRecordPayment(client.id, dueFromClient)}><ArrowDownLeft size={14} />{historyLoading ? "Loading balance…" : "Record payment received"}</button> : null}{canManageWallet ? <><button className="button button-secondary button-small" type="button" onClick={() => onWalletEntry(client.id, "wallet-credit")}><Plus size={13} />Credit wallet</button><button className="button button-secondary button-small" type="button" onClick={() => onWalletEntry(client.id, "wallet-debit")}><ArrowUpRight size={13} />Debit wallet</button></> : null}{canEdit ? <><button className="button button-secondary button-small" type="button" onClick={() => onEditClient(client)}><Pencil size={13} />Edit client details</button><button className="button button-secondary button-small" type="button" onClick={() => onManageLogin(client)}><KeyRound size={13} />{client.authUid ? "Set / reset login ID & password" : "Create client login ID & password"}</button></> : null}</div> : null}
        {historyLoading ? <p className="client-history-status" role="status">Loading full order and payment history…</p> : null}
        {historyError ? <p className="client-history-error" role="alert">Full history could not be loaded. Showing the records already loaded: {historyError}</p> : null}
        <section className="client-detail-section"><h3>Products shipped ({products.length} product{products.length === 1 ? "" : "s"})</h3><div className="table-wrap client-history-table"><table className="data-table"><thead><tr><th>Product</th><th>Units</th><th>Product amount</th></tr></thead><tbody>{products.map((product) => <tr key={`${product.sku}:${product.productName}`}><td>{product.productName}</td><td>{product.quantity}</td><td>{formatMoney(product.amount)}</td></tr>)}{!products.length ? <tr><td colSpan={3}>No products shipped yet.</td></tr> : null}{products.length ? <tr><td><strong>Total</strong></td><td><strong>{totalUnits}</strong></td><td><strong>{formatMoney(totalProductAmount)}</strong></td></tr> : null}</tbody></table></div></section>
        <section className="client-detail-section account-statement-section">
          <div className="statement-heading"><div><h3>Debit / credit statement</h3><p>All available history · payments apply to the oldest unpaid product charges first; extra remains as advance.</p></div><button className="button button-secondary button-small" type="button" disabled={historyLoading || statementLoading} onClick={() => void handlePrintAccountStatement()}><Printer size={14} />{historyLoading ? "Loading history…" : statementLoading ? "Preparing PDF…" : "Print / Save PDF"}</button></div>
          {statementError ? <p className="client-history-error" role="alert">{statementError}</p> : null}
          <div className="client-statement-summary">
            <div><small>Total debits · product charges</small><strong>{preciseMoney(accountStatement.totalDebit)}</strong></div>
            <div><small>Total credits · payments / advances</small><strong>{preciseMoney(accountStatement.totalCredit)}</strong></div>
            <div><small>{accountStatement.closingBalance > 0 ? "Pending from client" : accountStatement.closingBalance < 0 ? "Client advance" : "Balance"}</small><strong className={accountStatement.closingBalance > 0 ? "money-negative" : accountStatement.closingBalance < 0 ? "money-positive" : ""}>{preciseMoney(Math.abs(accountStatement.closingBalance))}{accountStatement.closingBalance === 0 ? " · Settled" : ""}</strong></div>
          </div>
          <div className="table-wrap client-history-table"><table className="data-table"><thead><tr><th>Date / time</th><th>Product / payment details</th><th>Order / reference</th><th>Debit</th><th>Credit</th><th>Due / advance balance</th></tr></thead><tbody>
            {accountStatement.rows.map((row) => {
              const balanceText = row.balance > 0 ? `Due ${preciseMoney(row.balance)}` : row.balance < 0 ? `Advance ${preciseMoney(Math.abs(row.balance))}` : "Settled";
              const notes = [...row.allocations, row.advanceCreated > 0 ? `Advance created: ${preciseMoney(row.advanceCreated)}` : "", row.coveredByAdvance > 0 ? `Covered by previous advance: ${preciseMoney(row.coveredByAdvance)}` : ""].filter(Boolean);
              return <tr key={row.id}><td>{formatDateTime(row.createdAt)}</td><td><div className="table-primary">{row.description}</div>{notes.map((note, index) => <div className="table-secondary" key={`${row.id}-allocation-${index}`}>{note}</div>)}</td><td>{row.reference || "—"}</td><td className={row.debit > 0 ? "money-negative" : ""}>{row.debit > 0 ? preciseMoney(row.debit) : "—"}</td><td className={row.credit > 0 ? "money-positive" : ""}>{row.credit > 0 ? preciseMoney(row.credit) : "—"}</td><td className={row.balance > 0 ? "money-negative" : row.balance < 0 ? "money-positive" : ""}>{balanceText}</td></tr>;
            })}
            {!accountStatement.rows.length ? <tr><td colSpan={6}>No debit or credit activity is recorded.</td></tr> : null}
          </tbody><tfoot><tr><th colSpan={3}>Total</th><th>{preciseMoney(accountStatement.totalDebit)}</th><th>{preciseMoney(accountStatement.totalCredit)}</th><th>{accountStatement.closingBalance > 0 ? `Due ${preciseMoney(accountStatement.closingBalance)}` : accountStatement.closingBalance < 0 ? `Advance ${preciseMoney(Math.abs(accountStatement.closingBalance))}` : "Settled"}</th></tr></tfoot></table></div>
        </section>
        <section className="client-detail-section"><h3>All shipments ({allShipments.length})</h3><div className="table-wrap client-history-table"><table className="data-table"><thead><tr><th>Order / customer</th><th>Product</th><th>Tracking ID</th><th>Product amount</th><th>Status</th></tr></thead><tbody>{orderedShipments.map((shipment) => <tr key={shipment.id}><td><div className="table-primary">{shipment.orderNumber}</div><div className="table-secondary">{shipment.customerName || "Customer not captured"}</div></td><td>{shipment.items.map((item) => `${item.productName} × ${item.quantity}`).join(", ") || "—"}</td><td><span className="mono-chip">{shipment.awb}</span></td><td>{formatMoney(shipment.items.reduce((sum, item) => sum + item.unitCost * item.quantity, 0))}</td><td><StatusPill status={shipment.status} /></td></tr>)}{!orderedShipments.length ? <tr><td colSpan={5}>No shipments yet.</td></tr> : null}</tbody></table></div></section>
        <section className="client-detail-section"><h3>All payments and account changes ({allLedgerEntries.length})</h3><div className="table-wrap client-history-table"><table className="data-table"><thead><tr><th>Entry</th><th>Details</th><th>Account effect</th><th>Recorded</th></tr></thead><tbody>{orderedEntries.map((entry) => {
          const effects = [
            entry.cashDelta ? `Cash ${entry.cashDelta > 0 ? "+" : "−"}${formatMoney(Math.abs(entry.cashDelta))}` : "",
            entry.payableDelta ? `Due to client ${entry.payableDelta > 0 ? "+" : "−"}${formatMoney(Math.abs(entry.payableDelta))}` : "",
            entry.receivableDelta ? `Client due ${entry.receivableDelta > 0 ? "+" : "−"}${formatMoney(Math.abs(entry.receivableDelta))}` : "",
            entry.walletDelta ? `Wallet ${entry.walletDelta > 0 ? "+" : "−"}${formatMoney(Math.abs(entry.walletDelta))}` : "",
          ].filter(Boolean).join(" · ") || "No balance change";
          const effectClass = entry.cashDelta < 0 ? "money-negative" : entry.cashDelta > 0 || entry.receivableDelta > 0 ? "money-positive" : "";
          return <tr key={entry.id}><td>{ledgerLabel(entry)}</td><td>{entry.description}</td><td className={effectClass}>{effects}</td><td>{formatDateTime(entry.createdAt)}</td></tr>;
        })}{!orderedEntries.length ? <tr><td colSpan={4}>No payment entries yet.</td></tr> : null}</tbody></table></div></section>
      </div>
    </section>
  </div>;
}

async function printDailyClientBill(client: Client, selectedDate: string, shipments: Shipment[], entries: LedgerEntry[]) {
  const popup = window.open("", "_blank", "width=1000,height=800");
  if (!popup) return false;
  popup.document.write("<!doctype html><title>Preparing PDF</title><p>Preparing statement and label previews…</p>");
  const clientShipments = shipments.filter((shipment) => shipment.clientId === client.id && dayMatches(shipment.createdAt, selectedDate));
  const clientEntries = entries.filter((entry) => entry.clientId === client.id && dayMatches(entry.createdAt, selectedDate));
  const shipmentIds = new Set(clientShipments.map((shipment) => shipment.id));
  const otherEntries = clientEntries.filter((entry) => !(entry.type === "shipment_charge" && entry.shipmentId && shipmentIds.has(entry.shipmentId)));
  const labelLines = clientShipments.flatMap((shipment) => (shipment.items ?? []).map((item) => {
    const quantity = Math.max(0, Number(item.quantity) || 0);
    const unitCost = Math.max(0, Number(item.unitCost) || 0);
    return {
      quantity,
      unitCost,
      amount: quantity * unitCost,
    };
  }));
  const totalLabelCharges = labelLines.reduce((sum, line) => sum + line.amount, 0);
  const cashReceived = otherEntries.reduce((sum, entry) => sum + Math.max(0, Number(entry.cashDelta) || 0), 0);
  const cashPaid = otherEntries.reduce((sum, entry) => sum + Math.max(0, -(Number(entry.cashDelta) || 0)), 0);
  const previews = await loadLabelPreviews(clientShipments);
  const shipmentRows = shipmentRowsForPrint(clientShipments, previews, client);
  const entryRows = otherEntries.map((entry) => {
    const effects = [
      entry.cashDelta ? `Cash ${entry.cashDelta > 0 ? "+" : "−"}${preciseMoney(Math.abs(entry.cashDelta))}` : "",
      entry.payableDelta ? `Payable ${entry.payableDelta > 0 ? "+" : "−"}${preciseMoney(Math.abs(entry.payableDelta))}` : "",
      entry.receivableDelta ? `Client due ${entry.receivableDelta > 0 ? "+" : "−"}${preciseMoney(Math.abs(entry.receivableDelta))}` : "",
      entry.walletDelta ? `Wallet ${entry.walletDelta > 0 ? "+" : "−"}${preciseMoney(Math.abs(entry.walletDelta))}` : "",
    ].filter(Boolean);
    return `<tr><td>${escapeHtml(formatDateTime(entry.createdAt))}</td><td>${escapeHtml(ledgerLabel(entry))}<small>${escapeHtml(entry.description || "—")}</small></td><td>${escapeHtml(entry.reference || entry.orderNumber || "—")}</td><td>${escapeHtml(effects.join(" · ") || `Entry amount ${preciseMoney(entry.amount)}`)}</td></tr>`;
  }).join("");

  renderPrintDocument(popup, `<!doctype html><html><head><meta charset="utf-8"><title>Daily account statement - ${escapeHtml(clientDisplayName(client))} - ${escapeHtml(selectedDate)}</title><style>
    @page{size:A4 landscape;margin:12mm}body{font:12px Arial,sans-serif;color:#1c2633;margin:0}header{border-bottom:2px solid #253b52;padding-bottom:12px;margin-bottom:16px}h1{font-size:21px;margin:0 0 5px}h2{font-size:16px;margin:0;color:#526174}.meta{display:grid;grid-template-columns:1fr 1fr;gap:6px 24px;margin:14px 0}.summary{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:14px 0 20px}.summary div{border:1px solid #d5dce5;border-radius:6px;padding:10px}.summary small{display:block;color:#526174;margin-bottom:4px}.summary strong{font-size:15px}h3{font-size:14px;margin:20px 0 8px}table{width:100%;border-collapse:collapse;font-size:9px}th,td{border-bottom:1px solid #dfe4ea;padding:6px 4px;text-align:left;vertical-align:top}th{background:#f2f5f8}.amount{text-align:right;white-space:nowrap}td small{display:block;color:#526174;margin-top:3px}.label-preview-cell{width:100px}.label-preview{display:block;width:75px;max-height:110px;object-fit:contain;border:1px solid #d5dce5;background:#fff}.note{margin-top:16px;color:#526174;font-size:10px}.actions{margin:0 0 14px}.actions button{padding:9px 14px}.shipment-row{break-inside:avoid}@media print{.actions{display:none}}
    </style></head><body><div class="actions"><button onclick="window.print()">Print / Save as PDF</button></div><header><h1>Parcel Desk</h1><h2>Daily client account statement · ${escapeHtml(formatInputDate(selectedDate))}</h2></header><div class="meta"><div><strong>Client:</strong> ${escapeHtml(clientDisplayName(client))}</div><div><strong>Panel:</strong> ${escapeHtml(panelDisplayName(client))}</div><div><strong>Contact:</strong> ${escapeHtml(client.contactName?.trim() || client.name?.trim() || "Not set")}</div><div><strong>Email:</strong> ${escapeHtml(client.email?.trim() || "Not set")}</div><div><strong>Statement date:</strong> ${escapeHtml(formatInputDate(selectedDate))}</div><div><strong>Generated:</strong> ${escapeHtml(formatDateTime(new Date()))}</div></div><div class="summary"><div><small>Product charges from labels uploaded</small><strong>${escapeHtml(preciseMoney(totalLabelCharges))}</strong></div><div><small>Payments received that day</small><strong>${escapeHtml(preciseMoney(cashReceived))}</strong></div><div><small>Cash paid out that day</small><strong>${escapeHtml(preciseMoney(cashPaid))}</strong></div></div><h3>Labels / orders uploaded (${clientShipments.length})</h3><table><thead><tr><th>Date / time</th><th>Client</th><th>Product</th><th>Customer</th><th>Order / AWB</th><th>Label preview</th><th class="amount">Qty</th><th class="amount">Unit amount</th><th class="amount">Line total</th></tr></thead><tbody>${shipmentRows || `<tr><td colspan="9">No labels were uploaded for this client on this date.</td></tr>`}</tbody><tfoot><tr><th colspan="8">Total label product charges</th><th class="amount">${escapeHtml(preciseMoney(totalLabelCharges))}</th></tr></tfoot></table><h3>Money ledger entries (${otherEntries.length})</h3><table><thead><tr><th>Date / time</th><th>Entry / details</th><th>Reference</th><th>Account effect</th></tr></thead><tbody>${entryRows || `<tr><td colspan="4">No other money entries were recorded for this client on this date.</td></tr>`}</tbody></table><p class="note">This statement includes label uploads and money ledger entries recorded on the selected date. This is an operational account statement, not a GST tax invoice.</p></body></html>`);
  return true;
}

type LedgerDisplayRow =
  | { kind: "entry"; key: string; entry: LedgerEntry }
  | { kind: "bulk"; key: string; clientId: string; entries: LedgerEntry[] };

function groupLabelCharges(entries: LedgerEntry[], selectedDate: string): LedgerDisplayRow[] {
  const groupedCharges = new Map<string, LedgerEntry[]>();
  for (const entry of entries) {
    if (entry.type !== "shipment_charge") continue;
    const key = `${entry.clientId}:${selectedDate}`;
    const group = groupedCharges.get(key) ?? [];
    group.push(entry);
    groupedCharges.set(key, group);
  }

  const groupedEntryIds = new Set<string>();
  const rows: LedgerDisplayRow[] = [];
  for (const [key, group] of groupedCharges) {
    if (group.length < 2) continue;
    for (const entry of group) groupedEntryIds.add(entry.id);
    rows.push({ kind: "bulk", key: `bulk:${key}`, clientId: group[0].clientId, entries: group });
  }
  for (const entry of entries) {
    if (!groupedEntryIds.has(entry.id)) rows.push({ kind: "entry", key: entry.id, entry });
  }

  return rows.sort((left, right) => {
    const leftTime = left.kind === "entry"
      ? timestampDate(left.entry.createdAt)?.getTime() ?? 0
      : Math.max(...left.entries.map((entry) => timestampDate(entry.createdAt)?.getTime() ?? 0));
    const rightTime = right.kind === "entry"
      ? timestampDate(right.entry.createdAt)?.getTime() ?? 0
      : Math.max(...right.entries.map((entry) => timestampDate(entry.createdAt)?.getTime() ?? 0));
    return rightTime - leftTime;
  });
}

export function LedgerPage({ clients, balances, shipments, dailyShipments, entries, dailyEntries, dailyLoading = false, selectedDate, onDateChange, canAdd, onAdd, onDelete, profileRole = "admin" }: { clients: Client[]; balances: ClientBalance[]; shipments: Shipment[]; dailyShipments?: Shipment[]; entries: LedgerEntry[]; dailyEntries?: LedgerEntry[]; dailyLoading?: boolean; selectedDate: string; onDateChange: (value: string) => void; canAdd: boolean; onAdd: () => void; onDelete?: (entry: LedgerEntry) => void; profileRole?: string }) {
  const isClient = profileRole === "client";
  const [clientFilter, setClientFilter] = useState("all");
  const [entryView, setEntryView] = useState<"day" | "payments">("day");
  const [statementError, setStatementError] = useState("");
  const [dailyPrintLoading, setDailyPrintLoading] = useState(false);
  const [expandedBulkGroups, setExpandedBulkGroups] = useState<Set<string>>(new Set());
  const [expandedDailyClients, setExpandedDailyClients] = useState<Set<string>>(new Set());
  const dailyFiltered = (dailyEntries ?? entries.filter((entry) => dayMatches(entry.createdAt, selectedDate))).filter((entry) => clientFilter === "all" || entry.clientId === clientFilter);
  const paymentHistory = entries
    .filter((entry) => entry.type === "client_receipt" || entry.type === "wallet_credit")
    .filter((entry) => clientFilter === "all" || entry.clientId === clientFilter)
    .sort((left, right) => (timestampDate(right.createdAt)?.getTime() ?? 0) - (timestampDate(left.createdAt)?.getTime() ?? 0));
  const filtered = entryView === "payments" ? paymentHistory : dailyFiltered;
  const displayRows = entryView === "payments"
    ? paymentHistory.map((entry): LedgerDisplayRow => ({ kind: "entry", key: entry.id, entry }))
    : groupLabelCharges(filtered, selectedDate);
  const selectedStatementClientId = clientFilter === "all" && isClient && clients.length === 1 ? clients[0].id : clientFilter;
  const selectedStatementClient = clients.find((client) => client.id === selectedStatementClientId);
  const shipmentsForDate = dailyShipments ?? shipments.filter((shipment) => dayMatches(shipment.createdAt, selectedDate));
  const entriesForDate = dailyEntries ?? entries.filter((entry) => dayMatches(entry.createdAt, selectedDate));
  const shipmentsById = useMemo(() => new Map(shipments.map((shipment) => [shipment.id, shipment])), [shipments]);
  const dailyClientReports = useMemo(() => clients
    .filter((client) => clientFilter === "all" || client.id === clientFilter)
    .map((client) => {
      const clientShipments = shipmentsForDate.filter((shipment) => shipment.clientId === client.id);
      const clientEntries = entriesForDate.filter((entry) => entry.clientId === client.id);
      const products = new Map<string, { name: string; sku: string; quantity: number }>();
      let productAmount = 0;
      for (const shipment of clientShipments) {
        for (const item of shipment.items ?? []) {
          const name = item.productName || "Product name unavailable";
          const sku = item.sku || "";
          const key = `${name}:${sku}`;
          const product = products.get(key) ?? { name, sku, quantity: 0 };
          product.quantity += Number(item.quantity) || 0;
          products.set(key, product);
          productAmount += Math.max(0, Number(item.unitCost) || 0) * Math.max(0, Number(item.quantity) || 0);
        }
      }
      return {
        client,
        shipments: clientShipments,
        products: Array.from(products.values()),
        productAmount,
        cashReceived: clientEntries.reduce((sum, entry) => sum + Math.max(Number(entry.cashDelta) || 0, 0), 0),
        paidToClient: clientEntries.filter((entry) => entry.type === "client_payment").reduce((sum, entry) => sum + Math.max(-(Number(entry.cashDelta) || 0), 0), 0),
        currentPayable: balances.find((balance) => balance.clientId === client.id)?.payable ?? 0,
      };
    }), [clients, clientFilter, shipmentsForDate, entriesForDate, balances]);
  const cashIn = dailyFiltered.reduce((sum, entry) => sum + Math.max(entry.cashDelta, 0), 0);
  const cashOut = dailyFiltered.reduce((sum, entry) => sum + Math.max(-entry.cashDelta, 0), 0);
  const totalPayable = balances.filter((balance) => clientFilter === "all" || balance.clientId === clientFilter).reduce((sum, balance) => sum + balance.payable, 0);
  const totalReceivable = clients.filter((client) => clientFilter === "all" || client.id === clientFilter).reduce((sum, client) => sum + clientPendingAmount(client.id, shipments, balances), 0);
  const totalWallet = balances.filter((balance) => clientFilter === "all" || balance.clientId === clientFilter).reduce((sum, balance) => sum + (balance.walletBalance ?? 0), 0);

  async function handlePrintDailyBill(client = selectedStatementClient) {
    if (!client) return;
    setStatementError("");
    setDailyPrintLoading(true);
    try {
      if (!await printDailyClientBill(client, selectedDate, shipmentsForDate, entriesForDate)) {
        setStatementError("Allow pop-ups in your browser to print or save this daily statement as PDF.");
      }
    } catch (issue) {
      setStatementError(issue instanceof Error ? issue.message : "The daily statement could not be prepared.");
    } finally {
      setDailyPrintLoading(false);
    }
  }

  const renderEntryRow = (entry: LedgerEntry, nested = false) => {
    const client = clients.find((row) => row.id === entry.clientId);
    const shipment = entry.shipmentId ? shipmentsById.get(entry.shipmentId) : undefined;
    const productDetails = shipment?.items.map((item) => `${item.productName || "Product"} × ${item.quantity}`).join(" · ");
    return <tr key={entry.id} className={nested ? "ledger-bulk-detail-row" : ""}>
      <td><div className="table-primary">{client?.name ?? "Unknown client"}</div><div className="table-secondary">{client?.panelName ?? ""}</div></td>
      <td><div className="table-primary">{ledgerLabel(entry)}</div>{productDetails ? <div className="table-secondary">{productDetails}</div> : null}<div className="table-tertiary">{entry.description}</div>{shipment ? <div className="table-tertiary">{shipment.labelPath || shipment.labelUrl ? "Label file saved" : "Label file unavailable"}</div> : null}</td>
      <td>{entry.reference || entry.orderNumber || "—"}</td>
      <td className={entry.cashDelta >= 0 ? "money-positive" : "money-negative"}>{entry.cashDelta === 0 ? "—" : `${entry.cashDelta > 0 ? "+" : "−"}${formatMoney(Math.abs(entry.cashDelta))}`}</td>
      <td>{formatDelta(entry.payableDelta)}</td>
      <td>{formatDelta(entry.receivableDelta)}</td>
      <td className={(entry.walletDelta ?? 0) < 0 ? "money-negative" : (entry.walletDelta ?? 0) > 0 ? "money-positive" : ""}>{formatDelta(entry.walletDelta ?? 0)}</td>
      <td>{formatDateTime(entry.createdAt)}</td>
      {onDelete ? <td><button className="button button-secondary button-small danger-button" type="button" onClick={() => onDelete(entry)}>Reverse</button></td> : null}
    </tr>;
  };

  return <div className="page-stack">
    <div className="page-toolbar"><div className="toolbar-description"><span className="eyebrow">{isClient ? "MY WALLET" : "CLIENT MONEY LEDGER"}</span><strong>{isClient ? "Your payout and payment history." : "Track settlements, deductions and payouts."}</strong></div>{canAdd ? <button className="button button-primary" type="button" onClick={onAdd}><Plus size={17} />Add money entry</button> : null}</div>
    <div className="ledger-filters"><label className="filter-select"><span>Client</span><select className="input" value={clientFilter} onChange={(event) => { setClientFilter(event.target.value); setStatementError(""); }}><option value="all">All clients</option>{clients.map((client) => <option key={client.id} value={client.id}>{client.name}</option>)}</select></label><label className="filter-select"><span>Show entries</span><select className="input" value={entryView} onChange={(event) => setEntryView(event.target.value as "day" | "payments")}><option value="day">Selected date</option><option value="payments">All client payments</option></select></label><label className="date-field"><span>{entryView === "payments" ? "Summary date" : "Activity date"}{dailyLoading ? " · updating" : ""}</span><input className="input" type="date" value={selectedDate} onChange={(event) => { onDateChange(event.target.value); setStatementError(""); }} /></label><button className="button button-secondary daily-bill-button" type="button" disabled={!selectedStatementClient || dailyLoading || dailyPrintLoading} onClick={() => void handlePrintDailyBill()}><Download size={15} />{dailyPrintLoading ? "Preparing PDF…" : selectedStatementClient ? "Download daily bill / PDF" : "Select a client for daily bill"}</button></div>
    {statementError ? <p className="client-history-error" role="alert">{statementError}</p> : null}
    <div className="stat-grid stat-grid-five"><StatCard label="Received that day" value={formatMoney(cashIn)} detail={isClient ? "Payments recorded for your account" : "Cash received / settlements"} icon={<ArrowDownLeft size={19} />} tone="green" /><StatCard label="Paid that day" value={formatMoney(cashOut)} detail={isClient ? "Payouts recorded for your account" : "Cash paid out"} icon={<ArrowUpRight size={19} />} tone="rose" /><StatCard label={isClient ? "Available for payout" : "Current due to clients"} value={formatMoney(totalPayable)} detail="Current payable balance" icon={<WalletCards size={19} />} tone="blue" /><StatCard label={isClient ? "Due from you" : "Current due from clients"} value={formatMoney(totalReceivable)} detail="Current receivable balance" icon={<ClipboardList size={19} />} tone="amber" /><StatCard label={isClient ? "Prepaid wallet" : "Total client wallets"} value={formatMoney(totalWallet)} detail="Wallet balance after label charges" icon={<WalletCards size={19} />} tone="violet" /></div>
    <section className="panel-card table-panel"><div className="panel-heading"><div><h3>Daily client order report</h3><p>{formatInputDate(selectedDate)} · Product amount is unit cost × quantity; current payable is shown separately.{dailyLoading ? " Loading daily activity…" : ""}</p></div><span className="date-range-chip">{dailyClientReports.length} client{dailyClientReports.length === 1 ? "" : "s"}</span></div>
      <div className="table-wrap"><table className="data-table"><thead><tr><th>Client / panel</th><th>Orders</th><th>Products / quantities</th><th>Product amount</th><th>Paid to client today</th><th>Current due to client</th><th>Report</th></tr></thead><tbody>
        {dailyClientReports.map((report) => {
          const expanded = expandedDailyClients.has(report.client.id);
          return <Fragment key={report.client.id}>
            <tr>
              <td><div className="table-primary">{report.client.businessName || report.client.name}</div><div className="table-secondary">{report.client.panelName}</div></td>
              <td>{report.shipments.length}</td>
              <td>{report.products.length ? report.products.map((product) => `${product.name}${product.sku ? ` (${product.sku})` : ""} × ${product.quantity}`).join(" · ") : "No products"}</td>
              <td className="money-positive">{formatMoney(report.productAmount)}</td>
              <td>{formatMoney(report.paidToClient)}</td>
              <td>{formatMoney(report.currentPayable)}</td>
              <td><div className="table-actions-stack"><button className="button button-secondary button-small" type="button" onClick={() => setExpandedDailyClients((current) => { const next = new Set(current); if (expanded) next.delete(report.client.id); else next.add(report.client.id); return next; })}>{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}{expanded ? "Hide details" : "Order details"}</button><button className="button button-secondary button-small" type="button" disabled={dailyLoading || dailyPrintLoading} onClick={() => void handlePrintDailyBill(report.client)}><Printer size={13} />Print daily report</button></div></td>
            </tr>
            {expanded ? <tr className="ledger-bulk-detail-row"><td colSpan={7}>{report.shipments.length ? <div className="table-wrap"><table className="data-table daily-client-detail-table"><thead><tr><th>Order / AWB</th><th>Customer / time</th><th>Product / SKU</th><th>Qty</th><th>Unit amount</th><th>Line total</th></tr></thead><tbody>
              {report.shipments.flatMap((shipment) => (shipment.items ?? []).length ? shipment.items.map((item, index) => <tr key={`${shipment.id}:${index}`}><td><div>{shipment.orderNumber || "Order not recorded"}</div><div className="table-secondary">AWB {shipment.awb}</div></td><td><div>{shipment.customerName || "Customer not captured"}</div><div className="table-secondary">{formatDateTime(shipment.createdAt)}</div></td><td><div>{item.productName || "Product name unavailable"}</div><div className="table-secondary">{item.sku || "No SKU"}</div></td><td>{item.quantity}</td><td>{formatMoney(item.unitCost)}</td><td>{formatMoney(Math.max(0, Number(item.unitCost) || 0) * Math.max(0, Number(item.quantity) || 0))}</td></tr>) : [<tr key={shipment.id}><td><div>{shipment.orderNumber || "Order not recorded"}</div><div className="table-secondary">AWB {shipment.awb}</div></td><td>{shipment.customerName || "Customer not captured"}</td><td colSpan={4}>No product details saved.</td></tr>])}
            </tbody></table></div> : <p className="data-note">No orders were added for this client on {formatInputDate(selectedDate)}.</p>}</td></tr> : null}
          </Fragment>;
        })}
        {dailyClientReports.length === 0 ? <tr><td colSpan={7}><EmptyState title="No clients available" text="Daily client reports will appear here when a client is connected." /></td></tr> : null}
      </tbody></table></div>
    </section>
    <section className="panel-card table-panel"><div className="panel-heading"><div><h3>{entryView === "payments" ? "Client payment history" : "Money entries"}</h3><p>{entryView === "payments" ? `${filtered.length} client payment${filtered.length === 1 ? "" : "s"} · all available history` : `${filtered.length} recorded ${filtered.length === 1 ? "entry" : "entries"} grouped into ${displayRows.length} row${displayRows.length === 1 ? "" : "s"} on ${formatInputDate(selectedDate)}`}</p></div><span className="date-range-chip">{entryView === "payments" ? "Receipts and wallet credits · newest first" : "Bulk label charges are grouped by client; expand to review or reverse individual AWBs."}</span></div>
      <div className="table-wrap"><table className="data-table"><thead><tr><th>Client / panel</th><th>Entry</th><th>Reference</th><th>Cash flow</th><th>Payable change</th><th>Receivable change</th><th>Wallet change</th><th>Recorded</th>{onDelete ? <th>Action</th> : null}</tr></thead><tbody>{displayRows.map((row) => {
        if (row.kind === "entry") return renderEntryRow(row.entry);
        const expanded = expandedBulkGroups.has(row.key);
        const totalAmount = row.entries.reduce((sum, entry) => sum + (Number(entry.amount) || 0), 0);
        const cashDelta = row.entries.reduce((sum, entry) => sum + (Number(entry.cashDelta) || 0), 0);
        const payableDelta = row.entries.reduce((sum, entry) => sum + (Number(entry.payableDelta) || 0), 0);
        const receivableDelta = row.entries.reduce((sum, entry) => sum + (Number(entry.receivableDelta) || 0), 0);
        const walletDelta = row.entries.reduce((sum, entry) => sum + (Number(entry.walletDelta) || 0), 0);
        const latestRecorded = row.entries.reduce<LedgerEntry | null>((latest, entry) => !latest || (timestampDate(entry.createdAt)?.getTime() ?? 0) > (timestampDate(latest.createdAt)?.getTime() ?? 0) ? entry : latest, null);
        const client = clients.find((item) => item.id === row.clientId);
        const linkedShipments = row.entries.map((entry) => entry.shipmentId ? shipmentsById.get(entry.shipmentId) : undefined).filter((shipment): shipment is Shipment => Boolean(shipment));
        const productTotals = new Map<string, number>();
        for (const shipment of linkedShipments) {
          for (const item of shipment.items) productTotals.set(item.productName || "Product", (productTotals.get(item.productName || "Product") ?? 0) + (Number(item.quantity) || 0));
        }
        const productSummary = Array.from(productTotals, ([name, quantity]) => `${name} × ${quantity}`).join(" · ");
        const savedLabelCount = linkedShipments.filter((shipment) => Boolean(shipment.labelPath || shipment.labelUrl)).length;
        return <Fragment key={row.key}>
          <tr className="ledger-bulk-row">
            <td><div className="table-primary">{client?.name ?? "Unknown client"}</div><div className="table-secondary">{client?.panelName ?? ""}</div></td>
            <td><button className="ledger-bulk-toggle" type="button" aria-expanded={expanded} onClick={() => setExpandedBulkGroups((current) => { const next = new Set(current); if (next.has(row.key)) next.delete(row.key); else next.add(row.key); return next; })}>{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}Bulk label entry · {row.entries.length} labels</button>{productSummary ? <div className="table-secondary">{productSummary}</div> : null}<div className="table-tertiary">{savedLabelCount}/{row.entries.length} label files saved · Total {formatMoney(totalAmount)}</div></td>
            <td>{row.entries.length} AWBs</td>
            <td className={cashDelta >= 0 ? "money-positive" : "money-negative"}>{cashDelta === 0 ? "—" : `${cashDelta > 0 ? "+" : "−"}${formatMoney(Math.abs(cashDelta))}`}</td>
            <td>{formatDelta(payableDelta)}</td>
            <td>{formatDelta(receivableDelta)}</td>
            <td className={walletDelta < 0 ? "money-negative" : walletDelta > 0 ? "money-positive" : ""}>{formatDelta(walletDelta)}</td>
            <td>{formatDateTime(latestRecorded?.createdAt)}</td>
            {onDelete ? <td>—</td> : null}
          </tr>
          {expanded ? row.entries.map((entry) => renderEntryRow(entry, true)) : null}
        </Fragment>;
      })}{filtered.length === 0 ? <tr><td colSpan={onDelete ? 9 : 8}><EmptyState title={entryView === "payments" ? "No client payments found" : "No entries for this date"} text={entryView === "payments" ? "Client receipts and wallet credits will appear here." : "Record the Meesho settlement, client payout or deduction when it happens."} action={canAdd ? onAdd : undefined} /></td></tr> : null}</tbody></table></div>
    </section>
    <p className="data-note">{isClient ? "Your account history is read-only. Contact the operations team if a balance needs review." : "Corrections create a separate ledger entry so the original payment history remains available."}</p>
  </div>;
}

function StatCard({ label, value, detail, icon, tone }: { label: string; value: string; detail: string; icon: ReactNode; tone: string }) {
  return <article className="stat-card"><span className={`stat-icon tone-${tone}`}>{icon}</span><div className="stat-content"><span className="stat-label">{label}</span><strong>{value}</strong><small>{detail}</small></div></article>;
}

function StatusPill({ status }: { status: Shipment["status"] }) {
  return <span className={`status-pill status-${status}`}>{statusLabel(status)}</span>;
}

function EmptyState({ title, text, action }: { title: string; text: string; action?: () => void }) {
  return <div className="empty-state"><span className="empty-icon"><PackageOpen size={20} /></span><strong>{title}</strong><p>{text}</p>{action ? <button className="button button-secondary button-small" type="button" onClick={action}><Plus size={15} />Get started</button> : null}</div>;
}

const statusOptions: { value: Shipment["status"]; label: string }[] = [
  { value: "ready", label: "Ready to ship" }, { value: "dispatched", label: "Dispatched" }, { value: "delivered", label: "Delivered" },
  { value: "rto", label: "RTO" }, { value: "return_initiated", label: "Return initiated" }, { value: "returned", label: "Returned" }, { value: "reconciled", label: "Reconciled" },
];

function statusLabel(status: Shipment["status"]) { return statusOptions.find((option) => option.value === status)?.label ?? status; }
function conditionLabel(condition: ReturnRecord["condition"]) { return ({ sellable: "Sellable / restock", damaged: "Damaged", wrong_item: "Wrong item", missing_parts: "Missing parts", quarantine: "Needs inspection", disposed: "Disposed" })[condition]; }
function ledgerLabel(entry: LedgerEntry) { return ({ settlement: "Meesho settlement", product_cost: "Business expense", shipping: "Shipping cost", return_charge: "Return charge", claim_recovery: "Claim recovery", service_fee: "Service fee", client_payment: "Paid to client", client_receipt: "Client payment received", shipment_charge: "Product amount from label", wallet_credit: "Wallet credit", wallet_debit: "Wallet debit", adjustment: "Balance adjustment" })[entry.type]; }
function formatDelta(value: number) { return value === 0 ? "—" : `${value > 0 ? "+" : "−"}${formatMoney(Math.abs(value))}`; }
function formatDate(value: unknown) { const date = timestampDate(value); return date ? new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric" }).format(date) : "—"; }
function formatDateTime(value: unknown) { const date = timestampDate(value); return date ? new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(date) : "—"; }
function formatInputDate(value: string) { if (!value) return "selected date"; return new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric" }).format(new Date(`${value}T12:00:00`)); }
function initials(value: string) { return value.split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "").join("") || "CL"; }
