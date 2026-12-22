import { Check, Copy, FileImage, FileVideo, KeyRound, LoaderCircle, Plus, Trash2, UploadCloud, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { ReactNode } from "react";
import { createClient, createLedgerEntry, createReturnRecord, deleteUploadedFile, getProtectedFileUrl, lookupShipmentByTrackingCode, PRIVATE_STORAGE_ENABLED, newReturnId, normalizeAwb, receiveStock, updateClientDetails, updateShipmentDetails, uploadReturnFile } from "../lib/data";
import { saveClientLogin } from "../lib/clientLogin";
import type { Client, EvidenceFile, LedgerEntry, LedgerType, ReturnCondition, ReturnRecord, Shipment, StockProduct, StockReceipt, UserProfile } from "../lib/types";

type BulkDeletePreview = {
  awb: string;
  shipment?: Shipment;
  status: "ready" | "missing" | "ambiguous" | "blocked";
  reason?: string;
  walletAdjustment: number;
};

export function BulkDeleteShipmentsModal({ shipments, clients, returns, ledgerEntries, onClose, onDeleteShipment, onComplete }: {
  shipments: Shipment[];
  clients: Client[];
  returns: ReturnRecord[];
  ledgerEntries: LedgerEntry[];
  onClose: () => void;
  onDeleteShipment: (shipment: Shipment) => Promise<void>;
  onComplete: () => Promise<void>;
}) {
  const [trackingIds, setTrackingIds] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const clientNames = useMemo(() => new Map(clients.map((client) => [client.id, client.businessName || client.name])), [clients]);
  const parsedIds = useMemo(() => {
    const seen = new Set<string>();
    const ids: string[] = [];
    let duplicates = 0;
    for (const value of trackingIds.split(/[\n,;]+/).map((part) => part.trim()).filter(Boolean)) {
      const normalized = normalizeAwb(value);
      if (!normalized || seen.has(normalized)) {
        duplicates += 1;
        continue;
      }
      seen.add(normalized);
      ids.push(value);
    }
    return { ids, duplicates };
  }, [trackingIds]);
  const preview = useMemo<BulkDeletePreview[]>(() => parsedIds.ids.map((awb) => {
    const normalized = normalizeAwb(awb);
    const matches = shipments.filter((shipment) => normalizeAwb(shipment.awb) === normalized);
    if (matches.length === 0) return { awb, status: "missing", reason: "No matching order found in the loaded records.", walletAdjustment: 0 };
    if (matches.length > 1) return { awb, status: "ambiguous", reason: "More than one order has this tracking ID.", walletAdjustment: 0 };
    const shipment = matches[0];
    const hasReturn = returns.some((record) => record.shipmentId === shipment.id);
    const hasOtherLedgerEntry = ledgerEntries.some((entry) => entry.shipmentId === shipment.id && entry.type !== "shipment_charge");
    const walletAdjustment = -ledgerEntries
      .filter((entry) => entry.shipmentId === shipment.id && entry.type === "shipment_charge")
      .reduce((sum, entry) => sum + (Number(entry.walletDelta) || 0), 0);
    const reason = hasReturn ? "Has a linked return record; keep it for the audit trail." : hasOtherLedgerEntry ? "Has linked payment history; keep it for the audit trail." : undefined;
    return { awb, shipment, status: reason ? "blocked" : "ready", reason, walletAdjustment };
  }), [parsedIds.ids, shipments, returns, ledgerEntries]);
  const eligibleItems = preview.filter((item) => item.status === "ready" && item.shipment);
  const readyItems = eligibleItems.filter((item) => !results[item.awb]?.startsWith("Deleted;"));
  const totalWalletAdjustment = eligibleItems.reduce((sum, item) => sum + item.walletAdjustment, 0);
  const close = () => {
    if (!busy) onClose();
  };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (!confirmed) {
      setError("Confirm that you want to permanently delete these orders and adjust their linked wallet charges.");
      return;
    }
    if (parsedIds.ids.length > 100) {
      setError("Process up to 100 tracking IDs at a time.");
      return;
    }
    if (readyItems.length === 0) {
      setError("There are no eligible orders to delete.");
      return;
    }
    setBusy(true);
    try {
      for (const item of readyItems) {
        try {
          await onDeleteShipment(item.shipment!);
          setResults((current) => ({ ...current, [item.awb]: "Deleted; linked wallet balance updated." }));
        } catch (issue) {
          setResults((current) => ({ ...current, [item.awb]: issue instanceof Error ? issue.message : "Delete failed." }));
        }
      }
      await onComplete();
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Workspace records could not be refreshed.");
    } finally {
      setBusy(false);
    }
  }

  const statusText: Record<BulkDeletePreview["status"], string> = {
    ready: "Ready",
    missing: "Not found",
    ambiguous: "Ambiguous",
    blocked: "Keep for audit",
  };

  return <Modal title="Bulk delete orders by tracking ID" description="Paste AWB/tracking IDs, one per line. Only exact matches can be selected." onClose={close} wide>
    <form className="modal-form" onSubmit={submit}>
      <label className="form-field"><span className="field-label">Tracking IDs · up to 100</span><textarea className="input textarea" value={trackingIds} onChange={(event) => { setTrackingIds(event.target.value); setConfirmed(false); setResults({}); setError(""); }} placeholder={"Paste one AWB per line\nExample: 123456789012"} rows={5} disabled={busy} /></label>
      {parsedIds.duplicates > 0 ? <p className="data-note">{parsedIds.duplicates} duplicate tracking ID{parsedIds.duplicates === 1 ? "" : "s"} ignored.</p> : null}
      {parsedIds.ids.length > 100 ? <div className="form-error" role="alert">Process up to 100 tracking IDs at a time.</div> : null}
      {preview.length > 0 ? <div className="bulk-delete-preview"><div className="bulk-delete-summary"><strong>{eligibleItems.length} eligible</strong><span>Estimated wallet balance adjustment: {formatRupees(totalWalletAdjustment)}</span></div><div className="table-wrap"><table className="data-table"><thead><tr><th>Tracking ID</th><th>Order / client</th><th>Wallet adjustment</th><th>Result</th></tr></thead><tbody>
        {preview.map((item) => <tr key={normalizeAwb(item.awb)}><td>{item.awb}</td><td>{item.shipment ? <>{item.shipment.orderNumber} · {clientNames.get(item.shipment.clientId) || item.shipment.clientName || "Client"}</> : item.reason}</td><td>{formatRupees(item.walletAdjustment)}</td><td><span className={`bulk-delete-status bulk-delete-${item.status}`}>{results[item.awb] || item.reason || statusText[item.status]}</span></td></tr>)}
      </tbody></table></div></div> : null}
      <label className="bulk-delete-confirm"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} disabled={busy || readyItems.length === 0} /><span>I checked the tracking IDs. Permanently delete eligible orders and reverse their linked shipment charges.</span></label>
      {error ? <div className="form-error" role="alert">{error}</div> : null}
      <footer className="modal-footer"><button className="button button-secondary" type="button" onClick={close} disabled={busy}>Close</button><button className="button button-secondary danger-button" type="submit" disabled={busy || !confirmed || readyItems.length === 0 || parsedIds.ids.length > 100}>{busy ? <><LoaderCircle className="spin" size={16} /> Processing…</> : <><Trash2 size={15} /> Delete {readyItems.length} orders</>}</button></footer>
    </form>
  </Modal>;
}

export function AddClientModal({ profile, onClose, onSaved }: { profile: UserProfile; onClose: () => void; onSaved: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [businessName, setBusinessName] = useState("");
  const [panelName, setPanelName] = useState("");
  const [contactName, setContactName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [serviceFeePercent, setServiceFeePercent] = useState("0");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      await createClient({ name: name.trim(), businessName: businessName.trim(), panelName: panelName.trim(), contactName: contactName.trim(), phone: phone.trim(), email: email.trim(), serviceFeePercent: Number(serviceFeePercent) || 0, openingBalance: 0, active: true }, profile.uid);
      await onSaved();
      onClose();
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Could not add client.");
    } finally {
      setBusy(false);
    }
  }

  return <Modal title="Add a client" description="Keep each Meesho panel and its money ledger separate." onClose={onClose}>
    <form className="modal-form" onSubmit={submit}>
      <div className="form-grid">
        <Field label="Client name" value={name} onChange={setName} required />
        <Field label="Business / shop name" value={businessName} onChange={setBusinessName} />
        <Field label="Meesho panel name / ID" value={panelName} onChange={setPanelName} required />
        <Field label="Contact person" value={contactName} onChange={setContactName} />
        <Field label="Phone" value={phone} onChange={setPhone} />
        <Field label="Email" value={email} onChange={setEmail} type="email" />
        <Field label="Service fee (%)" value={serviceFeePercent} onChange={setServiceFeePercent} type="number" min="0" max="100" step="0.01" />
      </div>
      {error ? <FormError>{error}</FormError> : null}
      <ModalFooter onClose={onClose} busy={busy} action="Save client" />
    </form>
  </Modal>;
}

export function EditClientModal({ client, onClose, onSaved }: { client: Client; onClose: () => void; onSaved: () => Promise<void> }) {
  const [name, setName] = useState(client.name);
  const [businessName, setBusinessName] = useState(client.businessName ?? "");
  const [panelName, setPanelName] = useState(client.panelName);
  const [contactName, setContactName] = useState(client.contactName ?? "");
  const [phone, setPhone] = useState(client.phone ?? "");
  const [email, setEmail] = useState(client.email ?? "");
  const [serviceFeePercent, setServiceFeePercent] = useState(String(client.serviceFeePercent));
  const [active, setActive] = useState(client.active);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const fee = Number(serviceFeePercent);
    if (!name.trim() || !panelName.trim()) return setError("Client name and Meesho panel are required.");
    if (!Number.isFinite(fee) || fee < 0 || fee > 100) return setError("Service fee must be between 0 and 100%.");
    setBusy(true);
    try {
      await updateClientDetails(client.id, { name: name.trim(), businessName: businessName.trim(), panelName: panelName.trim(), contactName: contactName.trim(), phone: phone.trim(), email: email.trim(), serviceFeePercent: fee, active });
      await onSaved();
      onClose();
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Client details could not be updated.");
    } finally {
      setBusy(false);
    }
  }

  return <Modal title="Edit client details" description="Update the business and contact information. Client record ID stays fixed." onClose={onClose}>
    <form className="modal-form" onSubmit={submit}>
      <div className="hint-box"><strong>Client record ID</strong><span>{client.id}</span></div>
      <div className="form-grid">
        <Field label="Client / account name" value={name} onChange={setName} required />
        <Field label="Business / shop name" value={businessName} onChange={setBusinessName} />
        <Field label="Meesho panel" value={panelName} onChange={setPanelName} required />
        <Field label="Contact name" value={contactName} onChange={setContactName} />
        <Field label="Phone" value={phone} onChange={setPhone} />
        <Field label="Contact email" value={email} onChange={setEmail} type="email" />
        <Field label="Service fee (%)" value={serviceFeePercent} onChange={setServiceFeePercent} type="number" min="0" max="100" step="0.01" />
        <label className="form-field"><span className="field-label">Client account</span><select className="input" value={active ? "active" : "inactive"} onChange={(event) => setActive(event.target.value === "active")}><option value="active">Active</option><option value="inactive">Inactive</option></select></label>
      </div>
      {error ? <FormError>{error}</FormError> : null}
      <ModalFooter onClose={onClose} busy={busy} action="Save client" />
    </form>
  </Modal>;
}

export function ClientLoginModal({ client, onClose, onSaved }: { client: Client; onClose: () => void; onSaved: () => Promise<void> }) {
  const [email, setEmail] = useState(client.loginEmail || client.email || "");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savedCredentials, setSavedCredentials] = useState<{ email: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const hasLogin = Boolean(client.authUid);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (password && password !== confirmPassword) return setError("Passwords do not match.");
    if (!hasLogin && password.length < 6) return setError("New client password must contain at least 6 characters.");
    setBusy(true);
    try {
      await saveClientLogin(client.id, email, password);
      if (password) {
        setSavedCredentials({ email: email.trim(), password });
        setPassword("");
        setConfirmPassword("");
        void onSaved().catch(() => setError("Login saved, but the client list could not refresh. Use Refresh records."));
      } else {
        await onSaved();
        onClose();
      }
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Client login could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  async function copyCredentials() {
    if (!savedCredentials) return;
    try {
      await navigator.clipboard.writeText(`Login ID: ${savedCredentials.email}\nPassword: ${savedCredentials.password}`);
      setCopied(true);
      setError("");
    } catch {
      setError("Copy was blocked by the browser. You can select and copy the login details above.");
    }
  }

  return <Modal title={savedCredentials ? "Client login is ready" : hasLogin ? "Edit client login" : "Set client login"} description={savedCredentials ? "Copy these details to share with the client. The password is shown only once." : "Create or update the client’s Parcel Desk sign-in."} onClose={onClose}>
    {savedCredentials ? <div className="client-login-success">
      <div className="client-login-credentials"><div><small>Login ID</small><strong>{savedCredentials.email}</strong></div><div><small>New password · one-time view</small><strong className="one-time-password">{savedCredentials.password}</strong></div></div>
      <div className="hint-box"><KeyRound size={16} /><span>This password is not stored in Parcel Desk. Copy it now; if it is lost, set a new password from this client profile.</span></div>
      {error ? <FormError>{error}</FormError> : null}
      <div className="modal-footer"><button className="button button-secondary" type="button" onClick={onClose}>Done</button><button className="button button-primary" type="button" onClick={() => void copyCredentials()}><Copy size={16} />{copied ? "Copied" : "Copy login details"}</button></div>
    </div> : <form className="modal-form" onSubmit={submit}>
      <Field label="Login ID (email)" value={email} onChange={setEmail} type="email" required />
      <label className="form-field"><span className="field-label">{hasLogin ? "New password (optional)" : "Password"}</span><input className="input" type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" minLength={6} required={!hasLogin} placeholder={hasLogin ? "Leave blank to keep current password" : "At least 6 characters"} /></label>
      {password ? <label className="form-field"><span className="field-label">Confirm password</span><input className="input" type="password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} autoComplete="new-password" required /></label> : null}
      <div className="hint-box"><Check size={16} /><span>Existing passwords cannot be viewed. Supabase Authentication manages passwords; they are never stored in the client record.</span></div>
      {error ? <FormError>{error}</FormError> : null}
      <ModalFooter onClose={onClose} busy={busy} action={hasLogin ? "Save login" : "Create client login"} />
    </form>}
  </Modal>;
}

function findShipmentByTrackingCode(value: string, shipments: Shipment[]) {
  const normalize = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const codes = Array.from(new Set([
    normalize(value),
    ...value.toUpperCase().split(/[^A-Z0-9]+/).map(normalize),
  ])).filter(Boolean);
  const shipmentCodes = (shipment: Shipment) => [shipment.awb, shipment.orderNumber, shipment.subOrderNumber ?? ""].map(normalize).filter(Boolean);
  const exactMatches = shipments.filter((shipment) => shipmentCodes(shipment).some((code) => codes.includes(code)));
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) return undefined;

  const longCodes = codes.filter((code) => code.length >= 8);
  const partialMatches = shipments.filter((shipment) => shipmentCodes(shipment).some((savedCode) =>
    savedCode.length >= 8 && longCodes.some((code) => savedCode.includes(code) || code.includes(savedCode)),
  ));
  return partialMatches.length === 1 ? partialMatches[0] : undefined;
}

export function ReturnModal({ clients, shipments, returns, profile, onClose, onSaved }: { clients: Client[]; shipments: Shipment[]; returns: ReturnRecord[]; profile: UserProfile; onClose: () => void; onSaved: () => Promise<void> }) {
  const initialClientId = profile.role === "client" ? profile.clientId ?? "" : "";
  const [clientId, setClientId] = useState(initialClientId);
  const [shipmentId, setShipmentId] = useState("");
  const [trackingIdInput, setTrackingIdInput] = useState("");
  const [foundShipment, setFoundShipment] = useState<Shipment | null>(null);
  const [returnAwb, setReturnAwb] = useState("");
  const [reason, setReason] = useState("");
  const [condition, setCondition] = useState<ReturnCondition>("quarantine");
  const [notes, setNotes] = useState("");
  const [photos, setPhotos] = useState<File[]>([]);
  const [video, setVideo] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [lookupLoading, setLookupLoading] = useState(false);
  const [scanStatus, setScanStatus] = useState<"idle" | "found" | "not-found" | "error">("idle");
  const scanTimer = useRef<number | null>(null);
  const scanRequest = useRef(0);

  const selectedShipment = shipments.find((shipment) => shipment.id === shipmentId)
    ?? (foundShipment?.id === shipmentId ? foundShipment : undefined);
  const duplicateReturn = returns.find((record) => {
    if (!selectedShipment) return false;
    const sameShipment = record.shipmentId === selectedShipment.id || normalizeAwb(record.awb) === normalizeAwb(selectedShipment.awb);
    return sameShipment && normalizeAwb(record.returnAwb ?? "") === normalizeAwb(returnAwb);
  });
  const clientShipments = useMemo(() => {
    const matches = clientId ? shipments.filter((shipment) => shipment.clientId === clientId) : shipments;
    if (foundShipment && foundShipment.clientId === clientId && !matches.some((shipment) => shipment.id === foundShipment.id)) {
      return [foundShipment, ...matches];
    }
    return matches;
  }, [shipments, clientId, foundShipment]);

  function cancelScanTimer() {
    if (scanTimer.current !== null) window.clearTimeout(scanTimer.current);
    scanTimer.current = null;
  }

  function selectShipment(shipment: Shipment) {
    setFoundShipment(shipment);
    setClientId(shipment.clientId);
    setShipmentId(shipment.id);
    setTrackingIdInput(shipment.awb || shipment.orderNumber);
    setScanStatus("found");
    setLookupLoading(false);
    setError("");
  }

  async function resolveTrackingCode(value: string, request = ++scanRequest.current) {
    if (request !== scanRequest.current) return;
    const localMatch = findShipmentByTrackingCode(value, shipments);
    if (localMatch) {
      selectShipment(localMatch);
      return;
    }

    setLookupLoading(true);
    setScanStatus("idle");
    try {
      const match = await lookupShipmentByTrackingCode(value);
      if (request !== scanRequest.current) return;
      if (!match) {
        setShipmentId("");
        setFoundShipment(null);
        setScanStatus("not-found");
        return;
      }
      selectShipment(match);
    } catch (issue) {
      if (request !== scanRequest.current) return;
      setError(issue instanceof Error ? issue.message : "The shipment could not be looked up.");
      setScanStatus("error");
    } finally {
      if (request === scanRequest.current) setLookupLoading(false);
    }
  }

  function handleTrackingInput(value: string) {
    cancelScanTimer();
    const request = ++scanRequest.current;
    setTrackingIdInput(value);
    setShipmentId("");
    setFoundShipment(null);
    setScanStatus("idle");
    setLookupLoading(false);
    setError("");

    const localMatch = findShipmentByTrackingCode(value, shipments);
    if (localMatch) {
      selectShipment(localMatch);
      return;
    }
    if (value.replace(/[^A-Z0-9]/gi, "").length < 8) return;
    scanTimer.current = window.setTimeout(() => {
      scanTimer.current = null;
      void resolveTrackingCode(value, request);
    }, 350);
  }

  useEffect(() => () => {
    cancelScanTimer();
    scanRequest.current += 1;
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (!clientId) return setError("Choose a client.");
    if (!selectedShipment) return setError("Choose the original shipment.");
    if (duplicateReturn) return setError("A return with this shipment and return tracking ID is already recorded.");
    setBusy(true);
    const evidence: EvidenceFile[] = [];
    let recordSaved = false;
    try {
      const id = newReturnId();
      const allFiles = PRIVATE_STORAGE_ENABLED ? [...photos, ...(video ? [video] : [])] : [];
      for (const file of allFiles) {
        evidence.push(await uploadReturnFile(clientId, id, file));
      }
      await createReturnRecord(profile, {
        clientId,
        shipmentId: selectedShipment.id,
        orderNumber: selectedShipment.orderNumber,
        awb: selectedShipment.awb,
        returnAwb: returnAwb.trim(),
        productName: selectedShipment.items.map((item) => item.productName).join(", "),
        quantity: selectedShipment.items.reduce((total, item) => total + item.quantity, 0),
        reason: reason.trim(),
        condition,
        notes: notes.trim(),
        evidence,
        sharedWithClient: false,
        claimStatus: "not_raised",
        claimAmount: 0,
      }, id);
      recordSaved = true;
      await onSaved();
      onClose();
    } catch (issue) {
      if (!recordSaved) await Promise.all(evidence.map((file) => deleteUploadedFile(file, clientId).catch(() => undefined)));
      setError(issue instanceof Error ? issue.message : "Return record could not be saved. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return <Modal title="Record a return" description={PRIVATE_STORAGE_ENABLED ? "Attach optional return parcel photos and an unboxing video." : "Supabase private storage is not configured; return evidence cannot be uploaded."} onClose={onClose} wide>
    <form className="modal-form" onSubmit={submit}>
      <div className="form-grid">
        <label className="form-field"><span className="field-label">Scan tracking ID / AWB</span><input className="input" autoFocus value={trackingIdInput} onChange={(event) => handleTrackingInput(event.target.value)} onKeyDown={(event) => { if (event.key !== "Enter") return; event.preventDefault(); cancelScanTimer(); void resolveTrackingCode(event.currentTarget.value); }} placeholder="Scan barcode or type the exact AWB" /><small className="field-help">{lookupLoading ? "Searching all saved shipments…" : scanStatus === "not-found" ? "No saved shipment matches this tracking ID. Check the barcode and scan again." : "A barcode scanner can type the AWB here; client and order details fill automatically."}</small></label>
        <label className="form-field"><span className="field-label">Client / panel</span><select className="input" value={clientId} onChange={(event) => { cancelScanTimer(); scanRequest.current += 1; setClientId(event.target.value); setShipmentId(""); setFoundShipment(null); setTrackingIdInput(""); setScanStatus("idle"); }} required><option value="">Choose client</option>{clients.map((client) => <option key={client.id} value={client.id}>{client.name} · {client.panelName}</option>)}</select></label>
        <label className="form-field"><span className="field-label">Original shipment</span><select className="input" value={shipmentId} onChange={(event) => { const next = shipments.find((shipment) => shipment.id === event.target.value); if (next) selectShipment(next); else { setShipmentId(""); setFoundShipment(null); } }} required><option value="">Choose order / AWB</option>{clientShipments.map((shipment) => <option key={shipment.id} value={shipment.id}>{shipment.orderNumber} · {shipment.awb} · {shipment.items[0]?.productName ?? "Product"} · {clients.find((client) => client.id === shipment.clientId)?.name ?? shipment.clientId}</option>)}</select></label>
        <Field label="Return AWB (if shown)" value={returnAwb} onChange={setReturnAwb} />
        <Field label="Return reason" value={reason} onChange={setReason} placeholder="Wrong item, damaged, customer return…" />
      </div>
      {selectedShipment ? <div className="linked-order"><strong>{selectedShipment.customerName}</strong><span>{selectedShipment.items.map((item) => `${item.productName} × ${item.quantity}`).join(" · ")}</span><span>{clients.find((client) => client.id === selectedShipment.clientId)?.name ?? "Client"} · Order {selectedShipment.orderNumber} · AWB {selectedShipment.awb}</span></div> : null}
      {duplicateReturn ? <div className="form-error" role="alert">This return tracking ID is already saved for the selected order. Delete the duplicate record first if it was added by mistake.</div> : null}
      <label className="form-field"><span className="field-label">Inspection result</span><select className="input" value={condition} onChange={(event) => setCondition(event.target.value as ReturnCondition)}><option value="quarantine">Needs inspection / quarantine</option><option value="sellable">Sellable / restock</option><option value="damaged">Damaged</option><option value="wrong_item">Wrong item received</option><option value="missing_parts">Missing parts</option><option value="disposed">Disposed</option></select></label>
      <label className="form-field"><span className="field-label">Notes</span><textarea className="input textarea" rows={2} value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Describe the parcel and product condition." /></label>
      {PRIVATE_STORAGE_ENABLED ? <>
        <div className="evidence-inputs">
          <label className="evidence-drop"><FileImage size={19} /><strong>Return photos</strong><span>{photos.length ? `${photos.length} photo(s) selected` : "Choose one or more images"}</span><input type="file" accept="image/*" multiple onChange={(event) => setPhotos(Array.from(event.target.files ?? []))} /></label>
          <label className="evidence-drop"><FileVideo size={19} /><strong>Unboxing video</strong><span>{video ? video.name : "Choose one continuous video"}</span><input type="file" accept="video/*" onChange={(event) => setVideo(event.target.files?.[0] ?? null)} /></label>
        </div>
        <div className="hint-box"><UploadCloud size={16} /><span>Evidence is stored in the client’s private folder. The client can view it after the record is saved.</span></div>
      </> : <div className="hint-box"><UploadCloud size={16} /><span>Supabase private storage is not configured. Return details can still be saved without media; no files will be uploaded.</span></div>}
      {error ? <FormError>{error}</FormError> : null}
      <ModalFooter onClose={onClose} busy={busy} action={busy ? "Uploading evidence…" : "Save return"} />
    </form>
  </Modal>;
}

export function EditShipmentModal({ shipment, onClose, onSaved }: { shipment: Shipment; onClose: () => void; onSaved: () => Promise<void> }) {
  const firstItem = shipment.items[0] ?? { productName: "", sku: "", quantity: 1, unitCost: 0 };
  const [orderNumber, setOrderNumber] = useState(shipment.orderNumber);
  const [subOrderNumber, setSubOrderNumber] = useState(shipment.subOrderNumber ?? "");
  const [courier, setCourier] = useState(shipment.courier ?? "");
  const [customerName, setCustomerName] = useState(shipment.customerName);
  const [customerPhone, setCustomerPhone] = useState(shipment.customerPhone ?? "");
  const [customerAddress, setCustomerAddress] = useState(shipment.customerAddress);
  const [productName, setProductName] = useState(firstItem.productName);
  const [sku, setSku] = useState(firstItem.sku);
  const [quantity, setQuantity] = useState(String(firstItem.quantity));
  const [unitCost, setUnitCost] = useState(String(firstItem.unitCost));
  const [invoiceTotal, setInvoiceTotal] = useState(String(shipment.invoiceTotal));
  const [status, setStatus] = useState<Shipment["status"]>(shipment.status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const parsedQuantity = Number(quantity);
    const parsedUnitCost = Number(unitCost);
    const parsedInvoiceTotal = Number(invoiceTotal);
    if (!orderNumber.trim()) return setError("Enter the order number.");
    if (!customerName.trim()) return setError("Enter the customer name.");
    if (!productName.trim()) return setError("Enter the product name.");
    if (!Number.isInteger(parsedQuantity) || parsedQuantity < 1) return setError("Quantity must be a whole number greater than zero.");
    if (!Number.isFinite(parsedUnitCost) || parsedUnitCost < 0) return setError("Enter a valid product cost.");
    if (!Number.isFinite(parsedInvoiceTotal) || parsedInvoiceTotal < 0) return setError("Enter a valid invoice total.");
    setBusy(true);
    try {
      const items = [{ ...firstItem, productName: productName.trim(), sku: sku.trim(), quantity: parsedQuantity, unitCost: parsedUnitCost }, ...shipment.items.slice(1)];
      await updateShipmentDetails(shipment.id, {
        orderNumber: orderNumber.trim(),
        subOrderNumber: subOrderNumber.trim(),
        courier: courier.trim(),
        customerName: customerName.trim(),
        customerPhone: customerPhone.trim(),
        customerAddress: customerAddress.trim(),
        items,
        invoiceTotal: parsedInvoiceTotal,
        status,
      });
      await onSaved();
      onClose();
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Shipment details could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  return <Modal title="Edit shipment" description="Update the customer, product, amount and delivery status." onClose={onClose} wide>
    <form className="modal-form" onSubmit={submit}>
      <div className="hint-box"><strong>Tracking ID</strong><span>{shipment.awb} · kept fixed to protect duplicate tracking checks.</span></div>
      <div className="form-grid">
        <Field label="Order number" value={orderNumber} onChange={setOrderNumber} required />
        <Field label="Sub-order number" value={subOrderNumber} onChange={setSubOrderNumber} />
        <Field label="Courier" value={courier} onChange={setCourier} />
        <Field label="Customer name" value={customerName} onChange={setCustomerName} required />
        <Field label="Customer phone" value={customerPhone} onChange={setCustomerPhone} />
        <Field label="Product name" value={productName} onChange={setProductName} required />
        <Field label="Quantity" value={quantity} onChange={setQuantity} type="number" min="1" step="1" required />
        <Field label="Product cost ₹" value={unitCost} onChange={setUnitCost} type="number" min="0" step="0.01" required />
        <Field label="Invoice total ₹ (reference)" value={invoiceTotal} onChange={setInvoiceTotal} type="number" min="0" step="0.01" required />
        <Field label="SKU (optional)" value={sku} onChange={setSku} />
        <label className="form-field"><span className="field-label">Shipment status</span><select className="input" value={status} onChange={(event) => setStatus(event.target.value as Shipment["status"])}><option value="ready">Ready to ship</option><option value="dispatched">Dispatched</option><option value="delivered">Delivered</option><option value="rto">RTO</option><option value="return_initiated">Return initiated</option><option value="returned">Returned</option><option value="reconciled">Reconciled</option></select></label>
      </div>
      <label className="form-field"><span className="field-label">Customer address</span><textarea className="input textarea" rows={3} value={customerAddress} onChange={(event) => setCustomerAddress(event.target.value)} /></label>
      {error ? <FormError>{error}</FormError> : null}
      <ModalFooter onClose={onClose} busy={busy} action="Save shipment" />
    </form>
  </Modal>;
}

export function StockEntryModal({ profile, product, onClose, onSaved }: { profile: UserProfile; product?: StockProduct; onClose: () => void; onSaved: () => Promise<void> }) {
  const [productName, setProductName] = useState(product?.productName ?? "");
  const [sku, setSku] = useState(product?.sku ?? "");
  const [quantity, setQuantity] = useState("1");
  const [unitPurchaseCost, setUnitPurchaseCost] = useState(String(product?.unitPurchaseCost ?? 0));
  const [marginPerUnit, setMarginPerUnit] = useState(String(product?.marginPerUnit ?? 0));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestKey = useRef({ fingerprint: "", id: crypto.randomUUID() });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const parsedQuantity = Number(quantity);
    const parsedCost = Number(unitPurchaseCost);
    const parsedMargin = Number(marginPerUnit);
    if (!productName.trim()) return setError("Enter the product name.");
    if (!Number.isFinite(parsedQuantity) || parsedQuantity <= 0) return setError("Enter a quantity greater than zero.");
    if (!Number.isFinite(parsedCost) || parsedCost < 0) return setError("Enter a valid purchase cost.");
    if (!Number.isFinite(parsedMargin) || parsedMargin < 0) return setError("Enter a valid margin.");
    const receipt: StockReceipt = {
      stockProductId: product?.id,
      productName: productName.trim(),
      sku: sku.trim(),
      quantity: parsedQuantity,
      unitPurchaseCost: parsedCost,
      marginPerUnit: parsedMargin,
      note: note.trim(),
    };
    const fingerprint = JSON.stringify(receipt);
    if (requestKey.current.fingerprint !== fingerprint) requestKey.current = { fingerprint, id: crypto.randomUUID() };
    setBusy(true);
    try {
      await receiveStock(profile, receipt, requestKey.current.id);
      await onSaved();
      onClose();
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Stock could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  return <Modal title={product ? "Receive more stock" : "Add product stock"} description="Purchase cost and fixed margin are private to administrators. Stock increases when this receipt is saved." onClose={onClose}>
    <form className="modal-form" onSubmit={submit}>
      <Field label="Product name" value={productName} onChange={setProductName} required />
      <Field label="SKU (optional)" value={sku} onChange={setSku} />
      <Field label="Quantity received" value={quantity} onChange={setQuantity} type="number" min="0.001" step="0.001" required />
      <Field label="Purchase cost per unit ₹" value={unitPurchaseCost} onChange={setUnitPurchaseCost} type="number" min="0" step="0.01" required />
      <Field label="Internal margin per unit ₹" value={marginPerUnit} onChange={setMarginPerUnit} type="number" min="0" step="0.01" required />
      <Field label="Receipt note (optional)" value={note} onChange={setNote} placeholder="Supplier, invoice, or stock note" />
      <div className="hint-box"><Check size={16} /><span>Margin is recorded internally only. It is not added to the customer’s product charge.</span></div>
      {error ? <FormError>{error}</FormError> : null}
      <ModalFooter onClose={onClose} busy={busy} action="Save stock receipt" />
    </form>
  </Modal>;
}

type LedgerAction = "settlement" | "claim" | "payout" | "deduction" | "receivable" | "client-receipt" | "expense" | "adjustment-up" | "adjustment-down" | "wallet-credit" | "wallet-debit";

const actionLabels: Record<LedgerAction, string> = {
  settlement: "Add money · Meesho settlement received",
  claim: "Claim recovery received",
  payout: "Paid to client",
  deduction: "Cut money · Deduct from client payable",
  receivable: "Client owes this amount",
  "client-receipt": "Payment received from client",
  expense: "Business expense (not charged to client)",
  "adjustment-up": "Add money · Increase client payable",
  "adjustment-down": "Cut money · Decrease client payable",
  "wallet-credit": "Credit client prepaid wallet",
  "wallet-debit": "Debit client prepaid wallet",
};

export function LedgerModal({ clients, profile, onClose, onSaved, initialClientId = "", presetAction, dueFromClient = 0 }: { clients: Client[]; profile: UserProfile; onClose: () => void; onSaved: () => Promise<void>; initialClientId?: string; presetAction?: "client-receipt" | "receivable" | "wallet-credit" | "wallet-debit"; dueFromClient?: number }) {
  const [clientId, setClientId] = useState(initialClientId || (profile.role === "client" ? profile.clientId ?? "" : ""));
  const [action, setAction] = useState<LedgerAction>(presetAction ?? "settlement");
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState(presetAction === "client-receipt" ? "Payment received from client" : presetAction === "receivable" ? "Amount due from client" : presetAction === "wallet-credit" ? "Client wallet credit" : presetAction === "wallet-debit" ? "Client wallet debit correction" : "");
  const [walletCashReceived, setWalletCashReceived] = useState(true);
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestKey = useRef({ fingerprint: "", id: crypto.randomUUID() });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const value = Number(amount);
    if (!clientId) return setError("Choose a client.");
    if (!Number.isFinite(value) || value <= 0) return setError("Enter an amount greater than zero.");
    if (!description.trim()) return setError("Add a short description for the ledger.");
    if ((action === "wallet-credit" || action === "wallet-debit") && profile.role !== "admin") return setError("Only an administrator can change a client wallet.");
    const actionData: Record<LedgerAction, { type: LedgerType; direction: "in" | "out"; payableDelta: number; receivableDelta: number; cashDelta: number; walletDelta: number }> = {
      settlement: { type: "settlement", direction: "in", payableDelta: value, receivableDelta: 0, cashDelta: value, walletDelta: 0 },
      claim: { type: "claim_recovery", direction: "in", payableDelta: value, receivableDelta: 0, cashDelta: value, walletDelta: 0 },
      payout: { type: "client_payment", direction: "out", payableDelta: -value, receivableDelta: 0, cashDelta: -value, walletDelta: 0 },
      deduction: { type: "adjustment", direction: "out", payableDelta: -value, receivableDelta: 0, cashDelta: 0, walletDelta: 0 },
      receivable: { type: "adjustment", direction: "out", payableDelta: 0, receivableDelta: value, cashDelta: 0, walletDelta: 0 },
      "client-receipt": { type: "client_receipt", direction: "in", payableDelta: 0, receivableDelta: 0, cashDelta: value, walletDelta: value },
      expense: { type: "product_cost", direction: "out", payableDelta: 0, receivableDelta: 0, cashDelta: -value, walletDelta: 0 },
      "adjustment-up": { type: "adjustment", direction: "in", payableDelta: value, receivableDelta: 0, cashDelta: 0, walletDelta: 0 },
      "adjustment-down": { type: "adjustment", direction: "out", payableDelta: -value, receivableDelta: 0, cashDelta: 0, walletDelta: 0 },
      "wallet-credit": { type: "wallet_credit", direction: "in", payableDelta: 0, receivableDelta: 0, cashDelta: walletCashReceived ? value : 0, walletDelta: value },
      "wallet-debit": { type: "wallet_debit", direction: "out", payableDelta: 0, receivableDelta: 0, cashDelta: 0, walletDelta: -value },
    };
    const fingerprint = JSON.stringify([clientId, action, value, description.trim(), reference.trim(), walletCashReceived]);
    if (requestKey.current.fingerprint !== fingerprint) requestKey.current = { fingerprint, id: crypto.randomUUID() };
    setBusy(true);
    try {
      await createLedgerEntry(profile, { clientId, ...actionData[action], amount: value, description: description.trim(), reference: reference.trim() }, requestKey.current.id);
      await onSaved();
      onClose();
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Could not save this ledger entry.");
    } finally {
      setBusy(false);
    }
  }

  const title = presetAction === "client-receipt" ? "Record client payment" : presetAction === "receivable" ? "Add amount due" : presetAction === "wallet-credit" ? "Credit client wallet" : presetAction === "wallet-debit" ? "Debit client wallet" : "Add a money entry";
  const descriptionText = presetAction === "wallet-credit" || presetAction === "wallet-debit" ? "Wallet changes are recorded separately from client dues and can go below zero." : "This entry updates the client balance and keeps an audit record.";
  return <Modal title={title} description={descriptionText} onClose={onClose}>
    <form className="modal-form" onSubmit={submit}>
      <label className="form-field"><span className="field-label">Client / panel</span><select className="input" value={clientId} onChange={(event) => setClientId(event.target.value)} required disabled={Boolean(presetAction)}><option value="">Choose client</option>{clients.map((client) => <option key={client.id} value={client.id}>{client.name} · {client.panelName}</option>)}</select></label>
      {presetAction ? <div className="hint-box"><Check size={16} /><span>{presetAction === "client-receipt" ? `Current ${dueFromClient > 0 ? "amount due" : dueFromClient < 0 ? "advance credit" : "balance"} ${formatRupees(Math.abs(dueFromClient))}. This payment applies to the oldest unpaid product charges first; any extra becomes client advance.` : presetAction === "receivable" ? "Adding this amount increases the total pending from this client." : presetAction === "wallet-credit" ? "Credit increases the prepaid wallet. Turn off cash received if this is only correcting a previous wallet entry." : "Debit reduces the prepaid wallet without changing cash or the client's pending balance."}</span></div> : <label className="form-field"><span className="field-label">Entry type</span><select className="input" value={action} onChange={(event) => { const next = event.target.value as LedgerAction; setAction(next); if (next === "wallet-credit") setWalletCashReceived(true); }}><option value="settlement">{actionLabels.settlement}</option><option value="claim">{actionLabels.claim}</option><option value="payout">{actionLabels.payout}</option><option value="deduction">{actionLabels.deduction}</option><option value="receivable">{actionLabels.receivable}</option><option value="client-receipt">{actionLabels["client-receipt"]}</option><option value="expense">{actionLabels.expense}</option><option value="adjustment-up">{actionLabels["adjustment-up"]}</option><option value="adjustment-down">{actionLabels["adjustment-down"]}</option>{profile.role === "admin" ? <><option value="wallet-credit">{actionLabels["wallet-credit"]}</option><option value="wallet-debit">{actionLabels["wallet-debit"]}</option></> : null}</select></label>}
      <Field label="Amount ₹" value={amount} onChange={setAmount} type="number" min="0.01" step="0.01" required />
      {action === "wallet-credit" ? <label className="wallet-cash-toggle"><input type="checkbox" checked={walletCashReceived} onChange={(event) => setWalletCashReceived(event.target.checked)} /><span>Cash received now · include in cash totals</span></label> : null}
      <Field label="Description" value={description} onChange={setDescription} required placeholder="e.g. Settlement for orders delivered today" />
      <Field label="Order / payment reference" value={reference} onChange={setReference} />
      <div className="hint-box"><Check size={16} /><span>Ledger entries are append-only. Correct a mistake with an adjustment entry so the history stays clear.</span></div>
      {error ? <FormError>{error}</FormError> : null}
      <ModalFooter onClose={onClose} busy={busy} action="Save entry" />
    </form>
  </Modal>;
}

export function MediaViewer({ returnId, file, onClose }: { returnId: string; file: EvidenceFile; onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    let generatedUrl = "";
    getProtectedFileUrl(returnId, file).then((nextUrl) => {
      generatedUrl = nextUrl;
      if (active) setUrl(nextUrl);
      else if (nextUrl.startsWith("blob:")) URL.revokeObjectURL(nextUrl);
    }).catch((issue: unknown) => {
      if (active) setError(issue instanceof Error ? issue.message : "Could not load this file.");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
      if (generatedUrl.startsWith("blob:")) URL.revokeObjectURL(generatedUrl);
    };
  }, [returnId, file]);

  return <div className="modal-backdrop media-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="media-viewer" role="dialog" aria-modal="true" aria-label={file.name}>
      <header><div><strong>{file.name}</strong><span>Private evidence preview</span></div><button className="icon-button" type="button" onClick={() => { if (url.startsWith("blob:")) URL.revokeObjectURL(url); onClose(); }} aria-label="Close"><X size={19} /></button></header>
      <div className="media-stage">{loading ? <LoaderCircle className="spin" size={28} /> : error ? <p className="form-error">{error}</p> : file.contentType.startsWith("image/") ? <img src={url} alt={file.name} /> : file.contentType.startsWith("video/") ? <video src={url} controls playsInline /> : <iframe title={file.name} src={url} />}</div>
    </section>
  </div>;
}

function Modal({ title, description, onClose, children, wide = false }: { title: string; description: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className={`modal-card ${wide ? "modal-wide" : ""}`} role="dialog" aria-modal="true" aria-labelledby="modal-title"><header className="modal-header"><div><span className="modal-icon"><Plus size={19} /></span><div><h2 id="modal-title">{title}</h2><p>{description}</p></div></div><button className="icon-button" type="button" onClick={onClose} aria-label="Close"><X size={19} /></button></header><div className="modal-body"><div>{children}</div></div></section></div>;
}

function ModalFooter({ onClose, busy, action }: { onClose: () => void; busy: boolean; action: string }) {
  return <footer className="modal-footer"><button className="button button-secondary" type="button" onClick={onClose} disabled={busy}>Cancel</button><button className="button button-primary" type="submit" disabled={busy}>{busy ? <><LoaderCircle className="spin" size={16} /> Saving…</> : <><Check size={16} /> {action}</>}</button></footer>;
}

function Field({ label, value, onChange, required, type = "text", min, max, step, placeholder }: { label: string; value: string; onChange: (value: string) => void; required?: boolean; type?: string; min?: string; max?: string; step?: string; placeholder?: string }) {
  return <label className="form-field"><span className="field-label">{label}</span><input className="input" type={type} value={value} onChange={(event) => onChange(event.target.value)} required={required} min={min} max={max} step={step} placeholder={placeholder} /></label>;
}

function FormError({ children }: { children: ReactNode }) {
  return <div className="form-error" role="alert">{children}</div>;
}

function formatRupees(amount: number) {
  return `₹${amount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
