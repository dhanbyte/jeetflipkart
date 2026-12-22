import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Bell, ChevronDown, CircleUserRound, LayoutDashboard, LogOut, Menu, PackageCheck, PackageOpen, RefreshCw, RotateCcw, Search, ShieldCheck, UploadCloud, UsersRound, WalletCards, X } from "lucide-react";
import { clientPendingAmount, deleteClient, deleteLedgerEntry, deleteReturnRecord, deleteShipment, deleteUploadedFile, getShipmentLabelUrl, loadDailyActivity, loadStockInventory, loadWorkspace, normalizeAwb, updateReturnRecord } from "../lib/data";
import { demoWorkspaceData } from "../lib/demoData";
import type { Client, LedgerEntry, ProductPriceDefault, ReturnRecord, Shipment, StockMovement, StockProduct, UserProfile, WorkspaceData, EvidenceFile } from "../lib/types";
import { AddClientModal, BulkDeleteShipmentsModal, ClientLoginModal, EditClientModal, EditShipmentModal, LedgerModal, MediaViewer, ReturnModal, StockEntryModal } from "./OperationModals";
import { UploadLabelsPage } from "./UploadLabelsPage";
import { BulkLabelPdfModal } from "./BulkLabelPdfModal";
import { ClientsPage, DashboardPage, LedgerPage, OrdersPage, ReturnsPage, StockPage, todayInputValue } from "./Pages";
import { ShipmentNameRecoveryModal } from "./ShipmentNameRecoveryModal";

type PageId = "dashboard" | "orders" | "upload" | "returns" | "clients" | "ledger" | "stock";
const navItems: { id: PageId; label: string; icon: typeof LayoutDashboard }[] = [
  { id: "dashboard", label: "Overview", icon: LayoutDashboard },
  { id: "orders", label: "Orders & labels", icon: PackageOpen },
  { id: "upload", label: "Upload labels", icon: UploadCloud },
  { id: "returns", label: "Returns & RTO", icon: RotateCcw },
  { id: "clients", label: "Clients", icon: UsersRound },
  { id: "ledger", label: "Money ledger", icon: WalletCards },
  { id: "stock", label: "Stock", icon: PackageCheck },
];

const titles: Record<PageId, { title: string; subtitle: string }> = {
  dashboard: { title: "Overview", subtitle: "A clear view of orders, returns and balances." },
  orders: { title: "Orders & labels", subtitle: "Upload labels, review extracted details and track AWBs." },
  upload: { title: "Upload labels", subtitle: "Upload and review shipment labels; your batch stays saved while you move around the workspace." },
  returns: { title: "Returns & RTO", subtitle: "Inspect returned products and keep evidence with each order." },
  clients: { title: "Clients", subtitle: "Keep panel details and balances organized by client." },
  ledger: { title: "Money ledger", subtitle: "Reconcile settlements, client payouts and amounts due." },
  stock: { title: "Stock", subtitle: "Track stock receipts, dispatched units and internal product margin." },
};

export function Workspace({ user, profile, onLogout, demoMode = false }: { user: { email?: string | null }; profile: UserProfile; onLogout: () => Promise<void>; demoMode?: boolean }) {
  const [data, setData] = useState<WorkspaceData>(demoMode ? demoWorkspaceData : { clients: [], balances: [], shipments: [], returns: [], ledgerEntries: [], productPriceDefaults: [] });
  const [stockProducts, setStockProducts] = useState<StockProduct[]>([]);
  const [stockMovements, setStockMovements] = useState<StockMovement[]>([]);
  const [stockLoading, setStockLoading] = useState(false);
  const [dailyActivity, setDailyActivity] = useState<Pick<WorkspaceData, "shipments" | "returns" | "ledgerEntries">>({ shipments: [], returns: [], ledgerEntries: [] });
  const [dailyLoading, setDailyLoading] = useState(!demoMode);
  const [page, setPage] = useState<PageId>("dashboard");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [uploadPageReady, setUploadPageReady] = useState(false);
  const [bulkLabelPdfOpen, setBulkLabelPdfOpen] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [nameRecoveryOpen, setNameRecoveryOpen] = useState(false);
  const [stockOpen, setStockOpen] = useState(false);
  const [stockProduct, setStockProduct] = useState<StockProduct | undefined>();
  const [returnOpen, setReturnOpen] = useState(false);
  const [clientOpen, setClientOpen] = useState(false);
  const [editingClient, setEditingClient] = useState<Client | null>(null);
  const [loginClient, setLoginClient] = useState<Client | null>(null);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [ledgerClientId, setLedgerClientId] = useState("");
  const [ledgerPresetAction, setLedgerPresetAction] = useState<"client-receipt" | "receivable" | "wallet-credit" | "wallet-debit" | undefined>();
  const [ledgerReceiptDue, setLedgerReceiptDue] = useState(0);
  const [editingShipment, setEditingShipment] = useState<Shipment | null>(null);
  const [selectedEvidence, setSelectedEvidence] = useState<{ returnId: string; file: EvidenceFile } | null>(null);
  const [search, setSearch] = useState("");
  const [selectedDate, setSelectedDate] = useState(todayInputValue());
  const dailyRequestId = useRef(0);
  const stockRequestId = useRef(0);
  const canManage = !demoMode && (profile.role === "admin" || profile.role === "staff");
  const canDeleteOwnOrders = !demoMode && profile.role === "client";
  const canUpload = canManage || demoMode;
  const canAdmin = !demoMode && profile.role === "admin";
  const nav = navItems
    .filter((item) => (profile.role !== "client" || (item.id !== "clients" && item.id !== "stock")) && (canAdmin || item.id !== "stock") && (canUpload || item.id !== "upload"))
    .map((item) => profile.role === "client" && item.id === "ledger" ? { ...item, label: "My wallet" } : item);
  const pageInfo = profile.role === "client" && page === "ledger"
    ? { title: "My wallet", subtitle: "See your current balance and account history." }
    : titles[page];

  const refresh = useCallback(async (quiet = false) => {
    if (demoMode) {
      setError("");
      setLoading(false);
      setRefreshing(false);
      return;
    }
    if (quiet) setRefreshing(true);
    else setLoading(true);
    setError("");
    try {
      setData(await loadWorkspace(profile));
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Could not load the workspace.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [profile, demoMode]);

  const refreshDaily = useCallback(async (dateValue: string) => {
    const requestId = ++dailyRequestId.current;
    if (demoMode) {
      setDailyLoading(false);
      return;
    }
    setDailyLoading(true);
    try {
      const result = await loadDailyActivity(profile, dateValue);
      if (requestId === dailyRequestId.current) setDailyActivity(result);
    } catch (issue) {
      if (requestId === dailyRequestId.current) setError(issue instanceof Error ? issue.message : "Could not load activity for this date.");
    } finally {
      if (requestId === dailyRequestId.current) setDailyLoading(false);
    }
  }, [profile, demoMode]);

  const refreshStock = useCallback(async (dateValue = selectedDate) => {
    if (!canAdmin) return false;
    const requestId = ++stockRequestId.current;
    setStockLoading(true);
    setError("");
    try {
      const inventory = await loadStockInventory(profile, dateValue);
      if (requestId === stockRequestId.current) {
        setStockProducts(inventory.products);
        setStockMovements(inventory.movements);
      }
      return requestId === stockRequestId.current;
    } catch (issue) {
      if (requestId === stockRequestId.current) {
        setError(issue instanceof Error ? issue.message : "Stock inventory could not be loaded.");
      }
      return false;
    } finally {
      if (requestId === stockRequestId.current) setStockLoading(false);
    }
  }, [profile, canAdmin, selectedDate]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { void refreshDaily(selectedDate); }, [refreshDaily, selectedDate]);
  useEffect(() => {
    if (canAdmin && page === "stock") void refreshStock();
  }, [canAdmin, page, refreshStock]);

  const countOpenReturns = useMemo(() => data.returns.filter((record) => record.condition === "quarantine").length, [data.returns]);
  const showNotice = (message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(""), 3500);
  };

  async function handleShare(record: ReturnRecord) {
    try {
      await updateReturnRecord(record.id, { sharedWithClient: !record.sharedWithClient });
      await refresh(true);
      showNotice(record.sharedWithClient ? "Return evidence hidden from the client." : "Return evidence is now visible to the client.");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Sharing setting could not be updated.");
    }
  }

  async function handleClaimUpdate(id: string, claimStatus: ReturnRecord["claimStatus"]) {
    try {
      await updateReturnRecord(id, { claimStatus });
      await refresh(true);
      showNotice("Claim status updated.");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Claim status could not be updated.");
    }
  }

  async function handleDeleteReturn(record: ReturnRecord) {
    const confirmed = window.confirm(`Permanently delete the return inspection for AWB ${record.awb}? The original shipment will remain marked returned.`);
    if (!confirmed) return;
    try {
      await deleteReturnRecord(record.id);
      const cleanupErrors: string[] = [];
      for (const file of record.evidence) {
        try {
          await deleteUploadedFile(file, record.clientId);
        } catch (issue) {
          cleanupErrors.push(issue instanceof Error ? issue.message : file.name);
        }
      }
      await refresh(true);
      if (cleanupErrors.length) {
        setError(`Return record deleted, but ${cleanupErrors.length} evidence file(s) could not be removed: ${cleanupErrors.join("; ")}`);
        return;
      }
      showNotice("Return inspection deleted. The shipment remains in the order history.");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Return record could not be deleted.");
    }
  }

  async function handleDeleteLedgerEntry(entry: LedgerEntry) {
    try {
      const clientName = data.clients.find((client) => client.id === entry.clientId)?.name ?? "this client";
      const confirmed = window.confirm(`Add a correcting entry to reverse this payment for ${clientName}? The original entry will stay in the history.`);
      if (!confirmed) return;
      await deleteLedgerEntry(entry.id);
      await refresh(true);
      await refreshDaily(selectedDate);
      showNotice("Correction added. The original ledger entry stays in the history.");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Ledger entry could not be removed.");
    }
  }

  async function handleDeleteClient(client: Client) {
    const confirmed = window.confirm(`Archive ${client.businessName || client.name}? Sign-in will be disabled while all orders, returns, balances and payment history stay saved.`);
    if (!confirmed) return;
    try {
      await deleteClient(client.id);
      await refresh(true);
      await refreshDaily(selectedDate);
      showNotice("Client archived. All records and wallet history were kept.");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Client could not be removed.");
    }
  }

  async function handleDeleteShipment(shipment: Shipment) {
    if (profile.role === "client" && shipment.clientId !== profile.clientId) {
      setError("You can only delete your own orders.");
      return;
    }
    try {
      const clientName = data.clients.find((client) => client.id === shipment.clientId)?.name ?? "this client";
      const confirmed = window.confirm(`Delete this order for ${clientName} and remove its linked ledger/return records?`);
      if (!confirmed) return;
      await deleteShipment(shipment.id);
      await refresh(true);
      await refreshDaily(selectedDate);
      showNotice("Order removed.");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Order could not be removed.");
    }
  }

  async function handleDownloadLabel(shipment: Shipment) {
    try {
      const url = await getShipmentLabelUrl(shipment);
      const link = document.createElement("a");
      const extension = shipment.labelPath?.match(/\.([a-z0-9]{2,5})$/i)?.[1] ?? "pdf";
      link.href = url;
      link.download = `${shipment.awb || shipment.orderNumber || "shipment-label"}.${extension}`;
      document.body.append(link);
      link.click();
      link.remove();
      if (url.startsWith("blob:")) window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "The shipment label could not be downloaded.");
    }
  }

  async function handleShipmentSaved(shipment?: Shipment) {
    if (demoMode && shipment) {
      const key = normalizeAwb(shipment.awb);
      if (data.shipments.some((existing) => normalizeAwb(existing.awb) === key)) {
        throw new Error("This AWB already exists in the demo workspace.");
      }
      const now = new Date();
      const amount = shipment.items.reduce((sum, item) => sum + Math.max(0, item.unitCost) * Math.max(0, item.quantity), 0);
      const charge: LedgerEntry | null = amount > 0 ? { id: `DEMO-${crypto.randomUUID()}`, clientId: shipment.clientId, shipmentId: shipment.id, orderNumber: shipment.orderNumber, type: "shipment_charge", amount, direction: "out", payableDelta: 0, receivableDelta: 0, cashDelta: 0, walletDelta: -amount, description: "Product amount deducted from wallet for label", reference: shipment.awb, createdBy: profile.uid, createdAt: now } : null;
      setData((current) => {
        const balance = current.balances.find((row) => row.clientId === shipment.clientId);
        const nextBalance = { id: shipment.clientId, clientId: shipment.clientId, payable: balance?.payable ?? 0, receivable: balance?.receivable ?? 0, cash: balance?.cash ?? 0, walletBalance: (balance?.walletBalance ?? 0) - amount, updatedAt: now };
        return { ...current, shipments: [{ ...shipment, clientAmountPosted: true }, ...current.shipments], balances: [nextBalance, ...current.balances.filter((row) => row.clientId !== shipment.clientId)], ledgerEntries: charge ? [charge, ...current.ledgerEntries] : current.ledgerEntries };
      });
      return;
    }
  }

  async function handleOperationsSaved() {
    await refresh(true);
    await refreshDaily(selectedDate);
    if (canAdmin && page === "stock") await refreshStock();
  }

  async function handleStockSaved() {
    if (await refreshStock()) showNotice("Stock receipt saved. The stock ledger has been updated.");
  }

  function handleProductPriceDefaultSaved(productDefault: ProductPriceDefault) {
    setData((current) => ({
      ...current,
      productPriceDefaults: [productDefault, ...current.productPriceDefaults.filter((entry) => entry.id !== productDefault.id)],
    }));
  }

  function openLedgerEntry() {
    setLedgerClientId("");
    setLedgerPresetAction(undefined);
    setLedgerReceiptDue(0);
    setLedgerOpen(true);
  }

  function openClientPayment(clientId: string, dueOverride?: number) {
    const due = Number.isFinite(dueOverride) ? Number(dueOverride) : clientPendingAmount(clientId, data.shipments, data.balances);
    setLedgerClientId(clientId);
    setLedgerPresetAction("client-receipt");
    setLedgerReceiptDue(due);
    setLedgerOpen(true);
  }

  function openWalletEntry(clientId: string, action: "wallet-credit" | "wallet-debit") {
    setLedgerClientId(clientId);
    setLedgerPresetAction(action);
    setLedgerReceiptDue(0);
    setLedgerOpen(true);
  }

  function navigate(nextPage: PageId) {
    if (nextPage === "upload") setUploadPageReady(true);
    setPage(nextPage);
    setMobileNavOpen(false);
  }

  function pageContent() {
    if (loading) return <div className="loading-panel"><span className="loader-mark" /><span>Loading your latest records…</span></div>;
    if (page === "upload") return null;
    if (page === "dashboard") return <DashboardPage clients={data.clients} balances={data.balances} shipments={data.shipments} returns={data.returns} ledgerEntries={data.ledgerEntries} dailyActivity={demoMode ? undefined : dailyActivity} dailyLoading={dailyLoading} selectedDate={selectedDate} onDateChange={setSelectedDate} onGoOrders={() => navigate("orders")} profileRole={profile.role} />;
    if (page === "orders") return <OrdersPage shipments={data.shipments} clients={data.clients} canManage={canManage} canUpload={canUpload} search={search} onSearch={setSearch} onUpload={() => navigate("upload")} onBulkLabelPdf={() => setBulkLabelPdfOpen(true)} onBulkDelete={canAdmin ? () => setBulkDeleteOpen(true) : undefined} onRecoverNames={canAdmin ? () => setNameRecoveryOpen(true) : undefined} onEdit={setEditingShipment} onDelete={canManage || canDeleteOwnOrders ? handleDeleteShipment : undefined} onDownloadLabel={(shipment) => void handleDownloadLabel(shipment)} />;
    if (page === "stock" && canAdmin) return <StockPage products={stockProducts} movements={stockMovements} loading={stockLoading} selectedDate={selectedDate} onDateChange={setSelectedDate} onAddStock={(product) => { setStockProduct(product); setStockOpen(true); }} onRestock={(product) => { setStockProduct(product); setStockOpen(true); }} />;
    if (page === "returns") return <ReturnsPage returns={data.returns} clients={data.clients} canManage={canManage} profileRole={profile.role} onAdd={() => setReturnOpen(true)} onView={(record, fileIndex) => setSelectedEvidence({ returnId: record.id, file: record.evidence[fileIndex] })} onShare={(record) => void handleShare(record)} onClaimUpdate={(id, status) => void handleClaimUpdate(id, status)} onDelete={(record) => void handleDeleteReturn(record)} />;
    if (page === "clients") return <ClientsPage clients={data.clients} balances={data.balances} shipments={data.shipments} ledgerEntries={data.ledgerEntries} canAdd={canAdmin} canRecordPayment={canAdmin} canManageWallet={canAdmin} onAdd={() => setClientOpen(true)} onRecordPayment={openClientPayment} onWalletEntry={openWalletEntry} onEditClient={setEditingClient} onManageLogin={setLoginClient} onDeleteClient={canAdmin ? handleDeleteClient : undefined} />;
    return <LedgerPage clients={data.clients} balances={data.balances} shipments={data.shipments} dailyShipments={demoMode ? undefined : dailyActivity.shipments} entries={data.ledgerEntries} dailyEntries={demoMode ? undefined : dailyActivity.ledgerEntries} dailyLoading={dailyLoading} selectedDate={selectedDate} onDateChange={setSelectedDate} canAdd={canManage} onAdd={openLedgerEntry} onDelete={canAdmin ? handleDeleteLedgerEntry : undefined} profileRole={profile.role} />;
  }

  return <div className="app-shell">
    {mobileNavOpen ? <button className="mobile-scrim" type="button" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)} /> : null}
    <aside className={`sidebar ${mobileNavOpen ? "sidebar-open" : ""}`}>
      <div className="brand-lockup"><span className="brand-mark"><PackageCheck size={20} /></span><span><strong>Parcel Desk</strong><small>Meesho operations</small></span><button className="mobile-close icon-button" type="button" onClick={() => setMobileNavOpen(false)} aria-label="Close menu"><X size={18} /></button></div>
      <div className="workspace-switch"><span className="workspace-avatar">PD</span><div><strong>{demoMode ? "Demo workspace" : "Operations workspace"}</strong><small>{data.clients.length} client{data.clients.length === 1 ? "" : "s"} connected</small></div><ChevronDown size={15} /></div>
      <div className="sidebar-label">WORKSPACE</div>
      <nav className="main-nav" aria-label="Main navigation">{nav.map((item) => {
        const Icon = item.icon;
        return <button type="button" key={item.id} className={`nav-item ${page === item.id ? "nav-active" : ""}`} onClick={() => navigate(item.id)}><Icon size={18} /><span>{item.label}</span>{item.id === "returns" && countOpenReturns > 0 ? <em>{countOpenReturns}</em> : null}</button>;
      })}</nav>
      <div className="sidebar-spacer" />
      <div className="sidebar-help"><div className="help-icon"><Activity size={17} /></div><div><strong>Keep records current</strong><small>Refresh after updating a panel.</small></div><button className="icon-button" type="button" onClick={() => { void refresh(true); if (canAdmin && page === "stock") void refreshStock(); }} aria-label="Refresh records"><RefreshCw size={15} /></button></div>
      <div className="sidebar-profile"><span className="profile-avatar"><CircleUserRound size={18} /></span><div><strong>{profile.name || user.email || "Workspace user"}</strong><small>{demoMode ? "Read-only demo" : profile.role === "admin" ? "Administrator" : profile.role === "staff" ? "Operations staff" : "Client access"}</small></div><button className="icon-button" type="button" onClick={() => void onLogout()} aria-label={demoMode ? "Exit demo" : "Sign out"}><LogOut size={16} /></button></div>
    </aside>
    <main className="main-area">
      <header className="topbar"><div className="topbar-leading"><button className="mobile-menu icon-button" type="button" onClick={() => setMobileNavOpen(true)} aria-label="Open navigation"><Menu size={20} /></button><div className="breadcrumb"><span>Workspace</span><b>/</b><strong>{pageInfo.title}</strong></div></div><div className="topbar-actions"><label className="global-search"><Search size={16} /><input aria-label="Search all orders" value={search} onChange={(event) => { setSearch(event.target.value); if (event.target.value) setPage("orders"); }} placeholder="Search order, AWB, SKU…" /><kbd>⌘ K</kbd></label><button className={`icon-button notification-button ${countOpenReturns ? "has-dot" : ""}`} type="button" onClick={() => navigate("returns")} aria-label={`${countOpenReturns} returns need inspection`}><Bell size={18} /></button><span className="topbar-divider" /><span className="topbar-date">{new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric" }).format(new Date())}</span></div></header>
      {demoMode ? <div className="demo-banner" role="status"><strong>Demo preview</strong><span>Label OCR runs in this browser; saved demo rows are temporary and never reach Supabase.</span><button type="button" onClick={() => void onLogout()}>Exit demo</button></div> : null}
      <section className="page-heading"><div><span className="eyebrow">PARCEL DESK / {demoMode ? "DEMO PREVIEW" : "OPERATIONS"}</span><h1>{pageInfo.title}</h1><p>{pageInfo.subtitle}</p></div></section>
      {!demoMode && profile.role === "client" ? <div className="client-readonly-banner" role="status">View-only client access · contact your administrator to correct order or payment details.</div> : null}
      {error ? <div className="global-error" role="alert"><span>{error}</span><button type="button" onClick={() => setError("")} aria-label="Dismiss error"><X size={15} /></button></div> : null}
      {notice ? <div className="toast-note" role="status">{notice}</div> : null}
      <section className="content-area">{page === "upload" && loading ? <div className="loading-panel"><span className="loader-mark" /><span>Loading your latest records…</span></div> : pageContent()}{uploadPageReady ? <div className="upload-page-host" hidden={page !== "upload" || loading}><UploadLabelsPage clients={data.clients} profile={profile} demoMode={demoMode} existingAwbs={data.shipments.map((shipment) => shipment.awb)} productPriceDefaults={data.productPriceDefaults} onProductPriceDefaultSaved={handleProductPriceDefaultSaved} onClose={() => navigate("orders")} onSaved={handleShipmentSaved} /></div> : null}</section>
      <footer className="app-footer"><span><ShieldCheck size={14} /> {demoMode ? "Fictional sample data" : "Private client workspace"}</span><button type="button" onClick={() => { void refresh(true); if (canAdmin && page === "stock") void refreshStock(); }} disabled={refreshing}>{refreshing ? <><RefreshCw className="spin" size={14} /> Updating</> : <><RefreshCw size={14} /> Refresh records</>}</button></footer>
    </main>
    {bulkLabelPdfOpen ? <BulkLabelPdfModal shipments={data.shipments} onClose={() => setBulkLabelPdfOpen(false)} /> : null}
    {bulkDeleteOpen && canAdmin ? <BulkDeleteShipmentsModal shipments={data.shipments} clients={data.clients} returns={data.returns} ledgerEntries={data.ledgerEntries} onClose={() => setBulkDeleteOpen(false)} onDeleteShipment={(shipment) => deleteShipment(shipment.id)} onComplete={handleOperationsSaved} /> : null}
    {nameRecoveryOpen && canAdmin ? <ShipmentNameRecoveryModal shipments={data.shipments} onClose={() => setNameRecoveryOpen(false)} onSaved={handleOperationsSaved} /> : null}
    {returnOpen ? <ReturnModal clients={data.clients} shipments={data.shipments} returns={data.returns} profile={profile} onClose={() => setReturnOpen(false)} onSaved={handleOperationsSaved} /> : null}
    {clientOpen ? <AddClientModal profile={profile} onClose={() => setClientOpen(false)} onSaved={() => refresh(true)} /> : null}
    {editingClient ? <EditClientModal client={editingClient} onClose={() => setEditingClient(null)} onSaved={async () => { await refresh(true); showNotice("Client details updated."); }} /> : null}
    {loginClient ? <ClientLoginModal client={loginClient} onClose={() => setLoginClient(null)} onSaved={async () => { await refresh(true); showNotice("Client login saved."); }} /> : null}
    {editingShipment ? <EditShipmentModal shipment={editingShipment} onClose={() => setEditingShipment(null)} onSaved={handleOperationsSaved} /> : null}
    {ledgerOpen ? <LedgerModal clients={data.clients} profile={profile} initialClientId={ledgerClientId} presetAction={ledgerPresetAction} dueFromClient={ledgerReceiptDue} onClose={() => setLedgerOpen(false)} onSaved={handleOperationsSaved} /> : null}
    {stockOpen && canAdmin ? <StockEntryModal profile={profile} product={stockProduct} onClose={() => setStockOpen(false)} onSaved={handleStockSaved} /> : null}
    {selectedEvidence ? <MediaViewer returnId={selectedEvidence.returnId} file={selectedEvidence.file} onClose={() => setSelectedEvidence(null)} /> : null}
  </div>;
}
