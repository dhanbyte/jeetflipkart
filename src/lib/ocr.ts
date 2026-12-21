import { createWorker } from "tesseract.js";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { parseLabelText, parsePositionedLabel, type PositionedText } from "./labelParser";
import type { LabelDraft } from "./types";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const MAX_LABELS_PER_BATCH = 500;

interface LabelPage {
  draft: LabelDraft;
  file: File;
}

type PdfDocument = Awaited<ReturnType<typeof pdfjsLib.getDocument>["promise"]>;
type PdfPage = Awaited<ReturnType<PdfDocument["getPage"]>>;
type OcrWorker = Awaited<ReturnType<typeof createWorker>>;

const OCR_WORKER_POOL_SIZE = 3;

interface OcrWorkerSlot {
  worker: Promise<OcrWorker>;
  busy: boolean;
  onProgress?: (progress: number) => void;
  releaseTimer?: number;
}

const sharedOcrWorkers: OcrWorkerSlot[] = [];
const ocrWorkerWaiters: Array<() => void> = [];

function wakeNextOcrWorkerWaiter() {
  ocrWorkerWaiters.shift()?.();
}

function createOcrWorkerSlot(): OcrWorkerSlot {
  let slot: OcrWorkerSlot;
  const worker = createWorker("eng", 1, {
    logger: (message) => {
      if (message.status === "recognizing text") slot.onProgress?.(message.progress);
    },
  }).catch((issue: unknown) => {
    const index = sharedOcrWorkers.indexOf(slot);
    if (index >= 0) sharedOcrWorkers.splice(index, 1);
    wakeNextOcrWorkerWaiter();
    throw issue;
  });
  slot = { worker, busy: true };
  sharedOcrWorkers.push(slot);
  return slot;
}

async function acquireOcrWorker(onProgress: (progress: number) => void): Promise<OcrWorkerSlot> {
  const available = sharedOcrWorkers.find((slot) => !slot.busy);
  if (available) {
    available.busy = true;
    available.onProgress = onProgress;
    if (available.releaseTimer !== undefined) window.clearTimeout(available.releaseTimer);
    available.releaseTimer = undefined;
    try {
      await available.worker;
      return available;
    } catch (issue) {
      throw issue;
    }
  }

  if (sharedOcrWorkers.length < OCR_WORKER_POOL_SIZE) {
    const slot = createOcrWorkerSlot();
    slot.onProgress = onProgress;
    try {
      await slot.worker;
      return slot;
    } catch (issue) {
      throw issue;
    }
  }

  await new Promise<void>((resolve) => ocrWorkerWaiters.push(resolve));
  return acquireOcrWorker(onProgress);
}

function releaseOcrWorker(slot: OcrWorkerSlot) {
  slot.busy = false;
  slot.onProgress = undefined;
  const nextWaiter = ocrWorkerWaiters.shift();
  if (nextWaiter) {
    nextWaiter();
    return;
  }

  slot.releaseTimer = window.setTimeout(() => {
    if (slot.busy) return;
    const index = sharedOcrWorkers.indexOf(slot);
    if (index >= 0) sharedOcrWorkers.splice(index, 1);
    void slot.worker.then((worker) => worker.terminate());
  }, 60_000);
}

function textItemsFromPdf(items: unknown[]): PositionedText[] {
  return items.flatMap((value) => {
    if (!value || typeof value !== "object" || !("str" in value) || !("transform" in value)) return [];
    const item = value as { str: string; transform: number[] };
    return [{ text: item.str, x: item.transform[4] ?? 0, y: item.transform[5] ?? 0 }];
  });
}

function canvasForImage(file: File): Promise<HTMLCanvasElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const objectUrl = URL.createObjectURL(file);
    image.onload = () => {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) {
        URL.revokeObjectURL(objectUrl);
        reject(new Error("This browser could not prepare the label for reading."));
        return;
      }
      const scale = Math.min(1.25, 1500 / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.round(image.naturalWidth * scale);
      canvas.height = Math.round(image.naturalHeight * scale);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(objectUrl);
      resolve(canvas);
    };
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("This image could not be opened. Please try a JPG or PNG label."));
    };
    image.src = objectUrl;
  });
}

async function recognizeCanvas(canvas: HTMLCanvasElement, worker: Awaited<ReturnType<typeof createWorker>>) {
  const result = await worker.recognize(canvas);
  return result.data.text;
}

async function renderPdfPage(page: PdfPage, scale: number) {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("This browser could not prepare the PDF page for download.");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvas, canvasContext: context, viewport }).promise;
  return canvas;
}

async function pdfPageFile(canvas: HTMLCanvasElement, sourceFile: File, pageNumber: number) {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => result ? resolve(result) : reject(new Error("This browser could not export the PDF page.")), "image/png");
  });
  const baseName = sourceFile.name.replace(/\.pdf$/i, "").replace(/[^a-zA-Z0-9._-]/g, "_") || "label";
  return new File([blob], `${baseName}-page-${String(pageNumber).padStart(3, "0")}.png`, { type: "image/png" });
}

function needsOcrFallback(draft: LabelDraft) {
  return !draft.orderNumber || !draft.awb || !draft.customerName || !draft.customerAddress || !draft.productName;
}

function fillMissingFields(primary: LabelDraft, fallback: LabelDraft): LabelDraft {
  return {
    ...primary,
    orderNumber: primary.orderNumber || fallback.orderNumber,
    subOrderNumber: primary.subOrderNumber || fallback.subOrderNumber,
    awb: primary.awb || fallback.awb,
    courier: primary.courier || fallback.courier,
    customerName: primary.customerName || fallback.customerName,
    customerAddress: primary.customerAddress || fallback.customerAddress,
    customerPhone: primary.customerPhone || fallback.customerPhone,
    productName: primary.productName || fallback.productName,
    sku: primary.sku || fallback.sku,
    quantity: primary.quantity || fallback.quantity,
    invoiceTotal: primary.invoiceTotal || fallback.invoiceTotal,
    rawText: `${primary.rawText}\n\n[OCR fallback]\n${fallback.rawText}`,
  };
}

export { parseLabelText };

export async function readLabel(file: File, onProgress?: (progress: number) => void, maxLabels = MAX_LABELS_PER_BATCH): Promise<LabelPage[]> {
  if (file.size > 25 * 1024 * 1024) throw new Error("Label file is too large. Please use a file smaller than 25 MB.");
  if (!(file.type === "image/jpeg" || file.type === "image/png" || file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf"))) {
    throw new Error("Upload a PDF, JPG or PNG label.");
  }

  let activeOcrPage = 1;
  let pageCount = 1;
  let workerSlot: OcrWorkerSlot | undefined;
  const getWorker = async () => {
    if (!workerSlot) {
      workerSlot = await acquireOcrWorker((value) => onProgress?.(Math.round(((activeOcrPage - 1 + value) / pageCount) * 100)));
    }
    return workerSlot.worker;
  };
  const releaseWorker = () => {
    if (workerSlot) releaseOcrWorker(workerSlot);
    workerSlot = undefined;
  };

  if (file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf")) {
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
    try {
      const pdf = await loadingTask.promise;
      if (pdf.numPages > maxLabels) throw new Error(`This PDF has ${pdf.numPages} pages, but only ${maxLabels} label slots remain in this batch (maximum ${MAX_LABELS_PER_BATCH}).`);
      pageCount = pdf.numPages;
      const drafts: LabelPage[] = [];
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        activeOcrPage = pageNumber;
        const page = await pdf.getPage(pageNumber);
        let canvas: HTMLCanvasElement | undefined;
        const pageFile = pdf.numPages === 1
          ? file
          : await (async () => {
            canvas = await renderPdfPage(page, 2);
            return pdfPageFile(canvas, file, pageNumber);
          })();
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        const items = textItemsFromPdf(content.items);
        const extractedText = items.map((item) => item.text).join(" ").trim();
        if (extractedText.length >= 120) {
          const directDraft = parsePositionedLabel(items, viewport.width, viewport.height);
          if (!needsOcrFallback(directDraft)) {
            drafts.push({ draft: directDraft, file: pageFile });
            if (canvas) canvas.width = 0;
            onProgress?.(Math.round((pageNumber / pdf.numPages) * 100));
            continue;
          }

          const ocrWorker = await getWorker();
          const ocrCanvas = canvas ?? await renderPdfPage(page, 1.2);
          const fallbackDraft = parseLabelText(await recognizeCanvas(ocrCanvas, ocrWorker));
          drafts.push({ draft: fillMissingFields(directDraft, fallbackDraft), file: pageFile });
          ocrCanvas.width = 0;
          ocrCanvas.height = 0;
          onProgress?.(Math.round((pageNumber / pdf.numPages) * 100));
          continue;
        }

        const ocrWorker = await getWorker();
        const ocrCanvas = canvas ?? await renderPdfPage(page, 1.2);
        drafts.push({ draft: parseLabelText(await recognizeCanvas(ocrCanvas, ocrWorker)), file: pageFile });
        ocrCanvas.width = 0;
        ocrCanvas.height = 0;
        onProgress?.(Math.round((pageNumber / pdf.numPages) * 100));
      }
      return drafts;
    } finally {
      releaseWorker();
      await loadingTask.destroy();
    }
  }

  try {
    const ocrWorker = await getWorker();
    const canvas = await canvasForImage(file);
    try {
      const rawText = await recognizeCanvas(canvas, ocrWorker);
      onProgress?.(100);
      return [{ draft: parseLabelText(rawText), file }];
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    releaseWorker();
  }
}
