import { useMemo, useState } from "react";
import { Check, LoaderCircle, ScanSearch, X } from "lucide-react";
import { getShipmentLabelUrl, updateShipmentDetails } from "../lib/data";
import { isDisplayableCustomerName, isDisplayableProductName } from "../lib/labelParser";
import type { Shipment } from "../lib/types";

interface RecoveryRow {
  shipment: Shipment;
  productName: string;
  customerName: string;
  rawText: string;
  applyProduct: boolean;
  applyCustomer: boolean;
  error?: string;
  saved?: boolean;
}

function normalizedAwb(value: string) {
  return value.replace(/[^a-z0-9]/gi, "").toUpperCase();
}

function labelFileName(shipment: Shipment) {
  const source = shipment.labelPath || shipment.labelUrl || "";
  const name = source.split(/[/?#]/).filter(Boolean).pop();
  return name || `${shipment.awb || shipment.id}.pdf`;
}

function labelMimeType(fileName: string) {
  const extension = fileName.split(".").pop()?.toLowerCase();
  return extension === "png" ? "image/png" : extension === "jpg" || extension === "jpeg" ? "image/jpeg" : "application/pdf";
}

export function ShipmentNameRecoveryModal({ shipments, onClose, onSaved }: {
  shipments: Shipment[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const candidates = useMemo(() => shipments.filter((shipment) =>
    Boolean(shipment.labelPath || shipment.labelUrl) &&
    (!isDisplayableProductName(shipment.items[0]?.productName ?? "") || !isDisplayableCustomerName(shipment.customerName ?? "")),
  ), [shipments]);
  const [rows, setRows] = useState<RecoveryRow[]>([]);
  const [scanning, setScanning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scanned, setScanned] = useState(false);
  const [completed, setCompleted] = useState(0);
  const [currentAwb, setCurrentAwb] = useState("");
  const [ocrProgress, setOcrProgress] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const selectedCount = rows.filter((row) => row.applyProduct || row.applyCustomer).length;

  function patchRow(shipmentId: string, patch: Partial<RecoveryRow>) {
    setRows((current) => current.map((row) => row.shipment.id === shipmentId ? { ...row, ...patch } : row));
  }

  async function scanLabels() {
    setScanning(true);
    setScanned(false);
    setCompleted(0);
    setRows([]);
    setError("");
    setNotice("");
    try {
      const { readLabel } = await import("../lib/ocr");
      const scanOne = async (shipment: Shipment) => {
        setCurrentAwb(shipment.awb);
        try {
          const url = await getShipmentLabelUrl(shipment);
          const response = await fetch(url);
          if (!response.ok) throw new Error(`Label download failed (${response.status}).`);
          const blob = await response.blob();
          const fileName = labelFileName(shipment);
          const file = new File([blob], fileName, { type: blob.type || labelMimeType(fileName) });
          let lastProgress = 0;
          const pages = await readLabel(file, (progress) => {
            if (progress === 100 || progress - lastProgress >= 20) {
              lastProgress = progress;
              setOcrProgress(progress);
            }
          });
          const page = pages.find((candidate) => normalizedAwb(candidate.draft.awb) === normalizedAwb(shipment.awb)) ?? pages[0];
          const productName = isDisplayableProductName(page?.draft.productName ?? "") ? page.draft.productName.trim() : "";
          const customerName = isDisplayableCustomerName(page?.draft.customerName ?? "") ? page.draft.customerName.trim() : "";
          setRows((current) => [...current, {
            shipment,
            productName,
            customerName,
            rawText: page?.draft.rawText ?? "",
            applyProduct: Boolean(productName && productName !== shipment.items[0]?.productName?.trim()),
            applyCustomer: Boolean(customerName && customerName !== shipment.customerName?.trim()),
          }]);
        } catch (issue) {
          setRows((current) => [...current, {
            shipment,
            productName: "",
            customerName: "",
            rawText: "",
            applyProduct: false,
            applyCustomer: false,
            error: issue instanceof Error ? issue.message : "The saved label could not be processed.",
          }]);
        } finally {
          setCompleted((current) => current + 1);
        }
      };

      const scanConcurrency = 3;
      for (let start = 0; start < candidates.length; start += scanConcurrency) {
        await Promise.all(candidates.slice(start, start + scanConcurrency).map(scanOne));
      }
      setScanned(true);
      setCurrentAwb("");
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Saved labels could not be scanned.");
    } finally {
      setScanning(false);
    }
  }

  function selectAllRecovered() {
    setRows((current) => current.map((row) => ({
      ...row,
      applyProduct: Boolean(row.productName && row.productName !== row.shipment.items[0]?.productName?.trim()),
      applyCustomer: Boolean(row.customerName && row.customerName !== row.shipment.customerName?.trim()),
    })));
  }

  async function saveReviewedNames() {
    const selected = rows.filter((row) => row.applyProduct || row.applyCustomer);
    if (!selected.length) return;
    for (const row of selected) {
      if (row.applyProduct && !isDisplayableProductName(row.productName)) {
        setError(`Enter a valid product name for AWB ${row.shipment.awb}.`);
        return;
      }
      if (row.applyCustomer && !isDisplayableCustomerName(row.customerName)) {
        setError(`Enter a valid customer name for AWB ${row.shipment.awb}.`);
        return;
      }
    }
    if (!window.confirm(`Save reviewed names for ${selected.length} order(s)? Product amounts and quantities will not change.`)) return;

    setSaving(true);
    setError("");
    setNotice("");
    let savedCount = 0;
    for (const row of selected) {
      const shipment = row.shipment;
      try {
        const items = shipment.items.map((item, index) => index === 0 && row.applyProduct
          ? { ...item, productName: row.productName.trim() }
          : item);
        await updateShipmentDetails(shipment.id, {
          orderNumber: shipment.orderNumber,
          subOrderNumber: shipment.subOrderNumber,
          courier: shipment.courier,
          customerName: row.applyCustomer ? row.customerName.trim() : shipment.customerName,
          customerAddress: shipment.customerAddress,
          customerPhone: shipment.customerPhone,
          items,
          invoiceTotal: shipment.invoiceTotal,
          status: shipment.status,
        });
        patchRow(shipment.id, { applyProduct: false, applyCustomer: false, saved: true });
        savedCount += 1;
      } catch (issue) {
        patchRow(shipment.id, { error: issue instanceof Error ? issue.message : "This order could not be updated." });
      }
    }

    if (savedCount) {
      try {
        await onSaved();
        setNotice(`${savedCount} order(s) updated. Any failed rows are listed below.`);
      } catch (issue) {
        setError(issue instanceof Error ? `Names were saved, but the order list could not be refreshed: ${issue.message}` : "Names were saved, but the order list could not be refreshed.");
      }
    }
    setSaving(false);
  }

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (!scanning && !saving && event.target === event.currentTarget) onClose(); }}>
    <section className="modal-card modal-wide name-recovery-modal" role="dialog" aria-modal="true" aria-labelledby="name-recovery-title">
      <header className="modal-header"><div><span className="modal-icon"><ScanSearch size={18} /></span><div><h2 id="name-recovery-title">Recover names from saved labels</h2><p>{candidates.length} old order(s) have an invalid name and a saved label. Nothing changes until you save the reviewed results.</p></div></div><button className="icon-button" type="button" onClick={onClose} disabled={scanning || saving} aria-label="Close name recovery"><X size={19} /></button></header>
      <div className="modal-body name-recovery-body">
        {!scanned ? <div className="name-recovery-intro"><p>Re-read each original label using the corrected parser. Review the suggested product and customer names before applying them.</p><button className="button button-primary" type="button" onClick={() => void scanLabels()} disabled={scanning || candidates.length === 0}>{scanning ? <><LoaderCircle className="spin" size={15} />Scanning {completed} / {candidates.length} · {ocrProgress}%</> : <><ScanSearch size={15} />Scan {candidates.length} saved labels</>}</button>{scanning && currentAwb ? <p className="name-recovery-progress">Currently scanning AWB {currentAwb}</p> : null}</div> : null}
        {error ? <p className="client-history-error" role="alert">{error}</p> : null}
        {notice ? <p className="client-history-status" role="status">{notice}</p> : null}
        {scanned ? <><div className="name-recovery-toolbar"><span>{rows.length} labels scanned · {rows.filter((row) => row.productName || row.customerName).length} with valid suggestion</span><button className="button button-secondary button-small" type="button" onClick={selectAllRecovered} disabled={saving}>Select all recovered names</button></div><div className="name-recovery-list">{rows.map((row) => {
          const currentProductName = row.shipment.items[0]?.productName?.trim() || "Unavailable";
          const currentCustomerName = row.shipment.customerName?.trim() || "Unavailable";
          return <article className="name-recovery-row" key={row.shipment.id}>
            <div className="name-recovery-order"><strong>{row.shipment.awb}</strong><span>Order {row.shipment.orderNumber || "—"}</span><small>{row.shipment.clientName || "Client name unavailable"}</small></div>
            <div className="name-recovery-field"><label htmlFor={`recovered-product-${row.shipment.id}`}>Product name</label><small>Current: {currentProductName}</small><input id={`recovered-product-${row.shipment.id}`} className="input" value={row.productName} onChange={(event) => patchRow(row.shipment.id, { productName: event.target.value, applyProduct: Boolean(event.target.value.trim()) })} placeholder="Not found — enter manually" disabled={saving || row.saved} /><label className="name-recovery-check"><input type="checkbox" checked={row.applyProduct} onChange={(event) => patchRow(row.shipment.id, { applyProduct: event.target.checked })} disabled={saving || row.saved || !row.productName.trim()} />Apply product name</label></div>
            <div className="name-recovery-field"><label htmlFor={`recovered-customer-${row.shipment.id}`}>Customer name</label><small>Current: {currentCustomerName}</small><input id={`recovered-customer-${row.shipment.id}`} className="input" value={row.customerName} onChange={(event) => patchRow(row.shipment.id, { customerName: event.target.value, applyCustomer: Boolean(event.target.value.trim()) })} placeholder="Not found — enter manually" disabled={saving || row.saved} /><label className="name-recovery-check"><input type="checkbox" checked={row.applyCustomer} onChange={(event) => patchRow(row.shipment.id, { applyCustomer: event.target.checked })} disabled={saving || row.saved || !row.customerName.trim()} />Apply customer name</label></div>
            <div className="name-recovery-status">{row.error ? <span className="client-history-error">{row.error}</span> : row.saved ? <span className="money-positive"><Check size={14} />Saved</span> : !row.productName && !row.customerName ? <span>No valid name detected</span> : null}{row.rawText ? <details><summary>View OCR text</summary><pre>{row.rawText.slice(0, 500)}</pre></details> : null}</div>
          </article>;
        })}</div></> : null}
      </div>
      {scanned ? <footer className="modal-footer"><button className="button button-secondary" type="button" onClick={onClose} disabled={saving}>Close</button><button className="button button-primary" type="button" onClick={() => void saveReviewedNames()} disabled={saving || selectedCount === 0}>{saving ? <><LoaderCircle className="spin" size={15} />Saving reviewed names…</> : <>Save {selectedCount} reviewed order(s)</>}</button></footer> : null}
    </section>
  </div>;
}
