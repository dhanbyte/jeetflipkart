import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const PREVIEW_EDGE = 220;

function canvasToDataUrl(canvas: HTMLCanvasElement) {
  return canvas.toDataURL("image/jpeg", 0.72);
}

function createCanvas(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser could not prepare the label preview.");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, height);
  return { canvas, context };
}

async function imagePreview(blob: Blob) {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("The saved label image could not be opened."));
      image.src = objectUrl;
    });
    const scale = Math.min(1, PREVIEW_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const { canvas, context } = createCanvas(width, height);
    context.drawImage(image, 0, 0, width, height);
    return canvasToDataUrl(canvas);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function pdfPreview(blob: Blob) {
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) });
  const document = await loadingTask.promise;
  try {
    const page = await document.getPage(1);
    const initialViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(1, PREVIEW_EDGE / Math.max(initialViewport.width, initialViewport.height));
    const viewport = page.getViewport({ scale });
    const { canvas, context } = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvas, canvasContext: context, viewport }).promise;
    return canvasToDataUrl(canvas);
  } finally {
    await loadingTask.destroy();
  }
}

export async function makeLabelPreview(blob: Blob, source: string) {
  const isPdf = blob.type === "application/pdf" || /\.pdf(?:$|[?#])/i.test(source);
  const isImage = blob.type.startsWith("image/") || /\.(?:jpe?g|png)(?:$|[?#])/i.test(source);
  if (isPdf) return pdfPreview(blob);
  if (isImage) return imagePreview(blob);
  throw new Error("The saved label is not a supported PDF, JPG or PNG file.");
}
