import { Download, FileText, LoaderCircle, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { getShipmentLabelUrl, normalizeAwb } from "../lib/data";
import type { Shipment } from "../lib/types";

const MAX_TRACKING_IDS = 200;

function parseTrackingIds(value: string) {
  return Array.from(new Set(value
    .split(/[\s,;]+/)
    .map((entry) => entry.replace(/^(?:AWB|TRACKING(?:ID|NUMBER)?)[:=]?/i, "").trim())
    .filter(Boolean)
    .map(normalizeAwb)
    .filter(Boolean)));
}

function labelExtension(shipment: Shipment) {
  return (shipment.labelPath || shipment.labelUrl || "").match(/\.([a-z0-9]{2,5})(?:$|[?#])/i)?.[1]?.toLowerCase() ?? "";
}

export function BulkLabelPdfModal({ shipments, onClose }: { shipments: Shipment[]; onClose: () => void }) {
  const [trackingText, setTrackingText] = useState("");
  const [processing, setProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [downloadUrl, setDownloadUrl] = useState("");
  const [downloadName, setDownloadName] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [issues, setIssues] = useState<string[]>([]);

  const trackingIds = useMemo(() => parseTrackingIds(trackingText), [trackingText]);
  const shipmentsByAwb = useMemo(() => {
    const result = new Map<string, Shipment[]>();
    for (const shipment of shipments) {
      const key = normalizeAwb(shipment.awb);
      if (!key) continue;
      result.set(key, [...(result.get(key) ?? []), shipment]);
    }
    return result;
  }, [shipments]);
  const matches = trackingIds.map((awb) => ({ awb, shipments: shipmentsByAwb.get(awb) ?? [] }));
  const usableMatches = matches.filter(({ shipments: rows }) => rows.length === 1 && Boolean(rows[0].labelPath || rows[0].labelUrl));
  const unresolved = matches.filter(({ shipments: rows }) => rows.length !== 1 || !rows[0]?.labelPath && !rows[0]?.labelUrl);

  useEffect(() => () => {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  }, [downloadUrl]);

  async function createPdf() {
    if (!usableMatches.length || trackingIds.length > MAX_TRACKING_IDS) return;
    setProcessing(true);
    setProgress(0);
    setError("");
    setNotice("");
    setDownloadUrl("");
    setDownloadName("");
    setIssues(unresolved.map(({ awb, shipments: rows }) => `${awb}: ${rows.length > 1 ? "multiple orders match" : rows.length === 1 ? "no saved label" : "not found"}`));
    let labelUrl = "";
    try {
      const { PDFDocument } = await import("pdf-lib");
      const combined = await PDFDocument.create();
      let addedPages = 0;
      const failed: string[] = [];

      for (let index = 0; index < usableMatches.length; index += 1) {
        const { awb, shipments: [shipment] } = usableMatches[index];
        try {
          labelUrl = await getShipmentLabelUrl(shipment);
          const response = await fetch(labelUrl);
          if (!response.ok) throw new Error(`Download failed (${response.status}).`);
          const blob = await response.blob();
          const extension = labelExtension(shipment);
          if (blob.type === "application/pdf" || extension === "pdf") {
            const source = await PDFDocument.load(await blob.arrayBuffer());
            const pages = await combined.copyPages(source, source.getPageIndices());
            pages.forEach((page) => combined.addPage(page));
            addedPages += pages.length;
          } else if (blob.type === "image/png" || extension === "png") {
            const image = await combined.embedPng(await blob.arrayBuffer());
            const page = combined.addPage([image.width, image.height]);
            page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
            addedPages += 1;
          } else if (blob.type === "image/jpeg" || extension === "jpg" || extension === "jpeg") {
            const image = await combined.embedJpg(await blob.arrayBuffer());
            const page = combined.addPage([image.width, image.height]);
            page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
            addedPages += 1;
          } else {
            throw new Error("Unsupported saved label format.");
          }
        } catch (issue) {
          failed.push(`${awb}: ${issue instanceof Error ? issue.message : "Could not add this label."}`);
        } finally {
          if (labelUrl.startsWith("blob:")) URL.revokeObjectURL(labelUrl);
          labelUrl = "";
          setProgress(index + 1);
        }
      }

      if (!addedPages) {
        setIssues((current) => [...current, ...failed]);
        setError("No saved labels could be added to a PDF.");
        return;
      }

      const pdfBytes = await combined.save();
      const pdfBlob = new Blob([Uint8Array.from(pdfBytes).buffer], { type: "application/pdf" });
      const url = URL.createObjectURL(pdfBlob);
      setDownloadUrl(url);
      setDownloadName(`meesho-labels-${new Date().toISOString().slice(0, 10)}.pdf`);
      setIssues((current) => [...current, ...failed]);
      setNotice(`${addedPages} label page(s) are ready${failed.length ? `; ${failed.length} label(s) failed` : ""}.`);
    } catch (issue) {
      if (labelUrl.startsWith("blob:")) URL.revokeObjectURL(labelUrl);
      setError(issue instanceof Error ? issue.message : "The combined label PDF could not be created.");
    } finally {
      setProcessing(false);
    }
  }

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (!processing && event.target === event.currentTarget) onClose(); }}>
    <section className="modal-card modal-wide bulk-label-pdf-modal" role="dialog" aria-modal="true" aria-labelledby="bulk-label-pdf-title">
      <header className="modal-header"><div><span className="modal-icon"><FileText size={18} /></span><div><h2 id="bulk-label-pdf-title">Download labels by tracking ID</h2><p>Find saved ParcelDesk labels and combine them into one PDF.</p></div></div><button className="icon-button" type="button" onClick={onClose} disabled={processing} aria-label="Close bulk label PDF"><X size={19} /></button></header>
      <div className="modal-body bulk-label-pdf-body">
        <label className="field-label" htmlFor="bulk-label-tracking-ids">Tracking IDs</label>
        <textarea id="bulk-label-tracking-ids" className="input bulk-label-tracking-input" value={trackingText} onChange={(event) => { setTrackingText(event.target.value); setError(""); setNotice(""); setIssues([]); setDownloadUrl(""); setDownloadName(""); }} placeholder={"Paste up to 200 AWBs, one per line or separated by commas"} disabled={processing} />
        <p className="bulk-label-count">{trackingIds.length} unique ID(s) · {usableMatches.length} saved label(s) ready · {unresolved.length} unmatched or unavailable · limit {MAX_TRACKING_IDS}</p>
        {error ? <p className="client-history-error" role="alert">{error}</p> : null}
        {notice ? <p className="client-history-status" role="status">{notice}</p> : null}
        {processing ? <p className="bulk-label-count"><LoaderCircle className="spin" size={14} /> Preparing {progress} / {usableMatches.length}</p> : null}
        {issues.length ? <details className="bulk-label-issues"><summary>Show {issues.length} skipped or failed ID(s)</summary><ul>{issues.slice(0, 50).map((issue) => <li key={issue}>{issue}</li>)}</ul>{issues.length > 50 ? <small>Only the first 50 are shown.</small> : null}</details> : null}
      </div>
      <footer className="modal-footer">
        <button className="button button-secondary" type="button" onClick={onClose} disabled={processing}>Close</button>
        {downloadUrl ? <a className="button button-secondary" href={downloadUrl} download={downloadName}><Download size={15} />Download PDF</a> : null}
        <button className="button button-primary" type="button" onClick={() => void createPdf()} disabled={processing || !usableMatches.length || trackingIds.length > MAX_TRACKING_IDS}>{processing ? <><LoaderCircle className="spin" size={15} />Preparing PDF…</> : "Create combined PDF"}</button>
      </footer>
    </section>
  </div>;
}
