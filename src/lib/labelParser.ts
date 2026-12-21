import type { LabelDraft } from "./types";

export interface PositionedText {
  text: string;
  x: number;
  y: number;
}

interface TextLine {
  text: string;
  x: number;
  y: number;
  parts: PositionedText[];
}

const emptyDraft: LabelDraft = {
  orderNumber: "", subOrderNumber: "", awb: "", courier: "", customerName: "", customerAddress: "", customerPhone: "",
  productName: "", sku: "", quantity: "1", invoiceTotal: "", rawText: "",
};

function normalizeLine(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function groupPositionedText(items: PositionedText[], include: (item: PositionedText) => boolean = () => true): TextLine[] {
  const groups: { y: number; parts: PositionedText[] }[] = [];
  for (const item of items) {
    if (!item.text.trim() || !include(item)) continue;
    let group = groups.find((candidate) => Math.abs(candidate.y - item.y) <= 2.5);
    if (!group) {
      group = { y: item.y, parts: [] };
      groups.push(group);
    }
    group.parts.push(item);
  }
  return groups
    .map((group) => {
      const parts = group.parts.sort((left, right) => left.x - right.x);
      return {
        text: normalizeLine(parts.map((part) => part.text).join(" ")),
        x: parts[0]?.x ?? 0,
        y: group.y,
        parts,
      };
    })
    .filter((line) => line.text)
    .sort((left, right) => right.y - left.y);
}

function valueMatches(text: string, expression: RegExp) {
  return text.match(expression)?.[1]?.trim() ?? "";
}

function removePrintedQuantity(productName: string, quantity: string) {
  if (!quantity) return productName;
  const suffix = new RegExp(`\\s+${quantity.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  return productName.replace(suffix, "").trim();
}

function firstMatch(text: string, patterns: RegExp[]) {
  for (const pattern of patterns) {
    const value = text.match(pattern)?.[1]?.trim();
    if (value) return value;
  }
  return "";
}

function normalizeTextForParsing(rawText: string) {
  return rawText
    .replace(/\u00A0/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/(\d)(?:\s*[-/\\]\s*)(?=\d)/g, "$1 ")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function isMetadataLine(line: string) {
  return /(?:awb|tracking|waybill|order|invoice|qty|quantity|pieces|total|amount|price|cost|charges|description|courier|logistics|phone|mobile|address|pincode|city|state|ship\s*to|customer|consignee|seller|supplier|vendor|merchant|not for resale|name not detected|not detected)/i.test(line);
}

function cleanNameField(value: string) {
  return value
    .replace(/^name\s*[:\-]?\s*/i, "")
    .replace(/^customer\s*[:\-]?\s*/i, "")
    .replace(/[,;]+\s*$/, "")
    .trim();
}

function isLikelyCustomerName(value: string) {
  const name = cleanNameField(value);
  const letterCount = (name.match(/\p{L}/gu) ?? []).length;
  const digitCount = (name.match(/\d/g) ?? []).length;
  return name.length >= 3 &&
    name.length <= 60 &&
    name.split(/\s+/).length <= 6 &&
    letterCount >= 3 &&
    digitCount < letterCount &&
    !/[^\p{L}\d\s.'&’-]/u.test(name) &&
    !/^[A-Z]{1,3}$/.test(name);
}

function isLikelyProductName(value: string) {
  const name = normalizeLine(value);
  const letterCount = (name.match(/\p{L}/gu) ?? []).length;
  const digitCount = (name.match(/\d/g) ?? []).length;
  return letterCount >= 3 && letterCount > digitCount;
}

export function isDisplayableCustomerName(value: string) {
  const name = cleanNameField(value);
  return isLikelyCustomerName(name) && !isMetadataLine(name);
}

export function isDisplayableProductName(value: string) {
  const name = normalizeLine(value);
  return isLikelyProductName(name) &&
    !isMetadataLine(name) &&
    !(/^[A-Z0-9_-]+$/.test(name) && /\d/.test(name)) &&
    !/\b(?:meesho|valmo|shadowfax|delhivery|xpressbees|bluedart|ekart|shipping label|tax invoice|pickup|delivery|barcode|gstin|hsn|sku)\b/i.test(name);
}

function extractCustomerCandidate(lines: string[]) {
  const hasRecipientMarker = lines.some((line) => /\b(?:customer|consignee|ship\s*to|delivery\s*to|recipient|buyer)\b/i.test(line));
  const candidates = lines
    .map((line) => normalizeLine(line))
    .map((line) => cleanNameField(line))
    .filter((line) => line && isDisplayableCustomerName(line) && !/^[₹$€£]/.test(line) && (hasRecipientMarker || !/\d/.test(line)));

  const directName = candidates.find((line) => /^(?:mr|mrs|ms|miss|dr)\b/i.test(line) || /^[\p{Lu}][\p{L}\d.'&’-]*(?:\s+[\p{Lu}][\p{L}\d.'&’-]*){0,5}$/u.test(line));
  if (directName) return directName;

  const prose = candidates.find((line) => line.split(/\s+/).length >= 2 && line.split(/\s+/).length <= 6);
  return prose ?? candidates[0] ?? "";
}

function extractProductCandidate(lines: string[], excludedValues: string[] = []) {
  const excluded = new Set(excludedValues.map((value) => normalizeLine(value).toLocaleLowerCase()).filter(Boolean));
  const candidates = lines
    .map((line) => normalizeLine(line))
    .map((line) => line.replace(/^(?:product|item|description)\s*(?:name|description)?\s*[:#-]\s*/i, "").trim())
    .filter((line) => line && !excluded.has(line.toLocaleLowerCase()) && line.length > 3 && !/^[₹$€£]/.test(line) && isDisplayableProductName(line));

  const skuLine = candidates.find((line) => /[|_]/.test(line) && /[A-Za-z]/.test(line));
  if (skuLine) {
    const split = skuLine.split("|");
    const value = split.length > 1 ? split[split.length - 1] : skuLine.replace(/^[A-Z0-9_-]+\s*[-:|]\s*/i, "");
    return value.trim();
  }

  const goodName = candidates.find((line) => /^[A-Z0-9][A-Za-z0-9 /&()-.]{2,80}$/.test(line) && !/^(?:delivery|pickup|label|shipment)$/i.test(line));
  if (goodName) return goodName;

  const fallback = candidates.find((line) => line.split(/\s+/).length >= 2 && !/^(?:name|address|phone|mobile)$/i.test(line));
  return fallback ?? "";
}

function extractExplicitProduct(lines: string[]) {
  for (let index = 0; index < lines.length; index += 1) {
    const line = normalizeLine(lines[index]);
    const inline = line.match(/^(?:product|item)\s*(?:name|description)?\s*[:#-]\s*(.+)$/i)?.[1]
      ?? line.match(/^(?:product|item)\s+description\s*[:#-]\s*(.+)$/i)?.[1];
    if (inline) {
      const value = extractProductCandidate([inline]);
      if (value) return value;
    }

    if (/^(?:product|item)\s*(?:name|description)?\s*[:#-]?\s*$/i.test(line)) {
      const value = extractProductCandidate(lines.slice(index + 1, index + 3));
      if (value) return value;
    }
  }
  return "";
}

function parseCustomerLines(lines: string[]) {
  const lineText = lines.join("\n");
  const markers = [
    /\b(?:customer|consignee|ship\s*to|delivery\s*to|recipient|buyer)\s*(?:name|details)?\b/i,
    /\bcustomer\s+address\b/i,
  ];
  const markerIndex = lines.findIndex((line) => markers.some((pattern) => pattern.test(line)));
  if (markerIndex < 0) {
    const fallbackName = extractCustomerCandidate(lines);
    return { customerName: fallbackName ?? "", customerAddress: lines.slice(0, 3).join(", ") };
  }

  const block = lines.slice(markerIndex + 1, markerIndex + 8)
    .map((line) => normalizeLine(line))
    .filter((line) => line && !/^(check the payable amount|prepaid:|cod:|contact no|phone|mobile|pincode|shipping label)$/i.test(line));

  const customerName = block.find((line) => isDisplayableCustomerName(line) && !/\b(?:address|city|state|pincode|phone|mobile|pin|phone no)\b/i.test(line)) ?? "";
  const customerAddress = block
    .filter((line) => line !== customerName && !isLikelyCustomerName(line) && !/^[A-Z]{1,3}$/.test(line))
    .filter((line) => !/^(?:mr|ms|mrs|name|customer)$/i.test(line))
    .join(", ");
  if (customerName || customerAddress) {
    const inlineName = lineText.match(/(?:customer|consignee|ship\s*to|delivery\s*to)\s*[:\-]?\s*([A-Z][A-Za-z0-9.\s'-]{2,60})/i)?.[1]?.trim() ?? "";
    const resolvedName = cleanNameField(customerName || (isDisplayableCustomerName(inlineName) ? inlineName : ""));
    return {
      customerName: resolvedName,
      customerAddress: customerAddress || "",
    };
  }

  return { customerName: "", customerAddress: "" };
}

function trackingNumber(text: string) {
  const normalized = normalizeTextForParsing(text);
  const explicitPatterns = [
    /\b(?:AWB|air\s*way\s*bill|waybill|tracking(?:\s+(?:ID|number|no\.?))?|consignment(?:\s+(?:ID|number|no\.?))?|shipment(?:\s+(?:ID|number|no\.?))?)\s*(?:(?:number|no\.?|ID)\s*)?[:#-]?\s*([A-Z0-9][A-Z0-9-]{7,23})\b/i,
    /\b(?:waybill|tracking|awb|consignment|shipment)\s*[:#-]?\s*([A-Z0-9][A-Z0-9-]{7,23})\b/i,
    /\b(?:[A-Z]{2,5}\d{8,18}[A-Z0-9]{0,6}|\d{12,18}|VL\d{8,18}|SF[A-Z0-9]{8,18})\b/g,
  ];

  const explicit = firstMatch(normalized, explicitPatterns);
  if (explicit) return explicit.toUpperCase();

  const generic = normalized.match(/\b(?:[A-Z]{2,5}\d{8,18}[A-Z0-9]{0,6}|\d{12,18})\b/g)?.find((candidate) => {
    const line = normalized.slice(Math.max(0, normalized.indexOf(candidate) - 50), normalized.indexOf(candidate) + 50);
    return !/\b(?:order|po|purchase|invoice|qty|total)\b/i.test(line);
  });

  return (generic ?? "").toUpperCase();
}

export function parseLabelText(text: string): LabelDraft {
  const rawText = normalizeTextForParsing(text);
  const lines = rawText.split(/\r?\n/).map(normalizeLine).filter(Boolean);
  const subOrderNumber = rawText.match(/\b(\d{12,24}_\d{1,6})\b/i)?.[1] ?? rawText.match(/\b(\d{12,24}[A-Z0-9_-]{0,10})\b/)?.[1] ?? "";
  const orderNumber = firstMatch(rawText, [
    /\b(?:purchase\s+order(?:\s+(?:no|number|id))?|order(?:\s+(?:no|number|id))?|po(?:\s+(?:no|number|id))?|merchant\s+order(?:\s+(?:no|number|id))?)\s*[:#-]?\s*([A-Z0-9-]{6,24})\b/i,
    /\b[Oo]rder\s*[:#-]?\s*([A-Z0-9-]{6,24})\b/i,
  ]) || (subOrderNumber ? subOrderNumber.replace(/_\d+$/, "") : "");

  const customer = parseCustomerLines(lines);
  const courier = rawText.match(/\b(Valmo|Shadowfax|Delhivery|Ecom\s*Express|XpressBees|Blue\s*Dart|Ekart|BlueDart|Dtdc|DTDC|Amazon|Meesho)\b/i)?.[1]
    ?? rawText.match(/\b(?:express|courier|pickup)\s*(?:service|partner)?\s*[:#-]?\s*([A-Za-z0-9 .-]{3,30})/i)?.[1] ?? "";

  const skuRow = lines.find((line) => line.includes(subOrderNumber) || /(?:SKU|Item\s*Code|Product\s*Code)/i.test(line)) ?? "";
  const sku = skuRow.match(/\b(?:SKU|Item\s*Code|Product\s*Code|Product\s*ID|SKU\s*No)\s*[:#-]?\s*([A-Z0-9-]{3,30})\b/i)?.[1]
    || skuRow.split(/\s+/).find((token) => /^[A-Z0-9-]{3,20}$/.test(token))
    || "";
  const explicitQuantity = valueMatches(rawText, /(?:Qty|Quantity|Pieces|Units)\s*[:#-]?\s*(\d{1,4})/i)
    || valueMatches(skuRow, /(?:Free\s+Size|Size|Qty)\s+(\d{1,4})/i);
  const quantity = explicitQuantity
    || "1";

  const invoiceTotalLine = [...lines].reverse().find((line) => /(?:total|amount|payable|invoice|grand total)/i.test(line) && /[\d,]+(?:\.\d{1,2})?/.test(line)) ?? "";
  const amounts = invoiceTotalLine.match(/[\d,]+(?:\.\d{1,2})?/g) ?? [];
  const phone = rawText.match(/(?:\+?91[\s-]?)?[6-9]\d{9}\b/)?.[0] ?? "";

  const descriptionIndex = lines.findIndex((line) => /^(?:Description|Product)\b/i.test(line));
  const chargesIndex = lines.findIndex((line, index) => index > (descriptionIndex >= 0 ? descriptionIndex : 0) && /(?:Other\s+Charges|Charges|Amount)/i.test(line));
  const explicitProduct = extractExplicitProduct(lines);
  const excludedProductValues = [customer.customerName, ...customer.customerAddress.split(",")];
  const descriptionProduct = descriptionIndex >= 0
    ? lines.slice(descriptionIndex + 1, chargesIndex > descriptionIndex ? chargesIndex : descriptionIndex + 8)
      .filter((line) => line && !/\b(?:HSN|IGST|GST|SKU|Rs\.?\s*\d|Total|Amount|Qty|Quantity|Price)\b/i.test(line) && isDisplayableProductName(line))
      .join(" ")
    : "";
  const productName = explicitProduct || descriptionProduct || extractProductCandidate(lines, excludedProductValues)
    || "Product not detected";

  return {
    ...emptyDraft,
    orderNumber,
    subOrderNumber,
    awb: trackingNumber(rawText),
    courier,
    customerName: customer.customerName,
    customerAddress: customer.customerAddress,
    customerPhone: phone,
    productName: removePrintedQuantity(productName, explicitQuantity),
    sku,
    quantity,
    invoiceTotal: amounts.at(-1)?.replace(/,/g, "") ?? "",
    rawText: text,
  };
}

export function parsePositionedLabel(items: PositionedText[], pageWidth: number, pageHeight: number): LabelDraft {
  const allLines = groupPositionedText(items);
  const leftLines = groupPositionedText(items, (item) => item.x < pageWidth * 0.43 && item.y > pageHeight * 0.55);
  const rightLines = groupPositionedText(items, (item) => item.x > pageWidth * 0.42 && item.y > pageHeight * 0.55);
  const fullText = allLines.map((line) => line.text).join("\n");
  const textForParsing = normalizeTextForParsing(fullText);
  const customer = parseCustomerLines(leftLines.map((line) => line.text));

  const subOrderNumber = textForParsing.match(/\b(\d{12,24}_\d{1,6})\b/i)?.[1] ?? "";
  const orderNumber = firstMatch(textForParsing, [
    /\b(?:purchase\s+order(?:\s+(?:no|number|id))?|order(?:\s+(?:no|number|id))?|po(?:\s+(?:no|number|id))?|merchant\s+order(?:\s+(?:no|number|id))?)\s*[:#-]?\s*([A-Z0-9-]{6,24})\b/i,
    /\b[Oo]rder\s*[:#-]?\s*([A-Z0-9-]{6,24})\b/i,
  ]) || (subOrderNumber ? subOrderNumber.replace(/_\d+$/, "") : "");

  const productRow = allLines.find((line) => subOrderNumber && line.text.includes(subOrderNumber))?.text ?? "";
  const sku = productRow.split(/\s+/).find((token) => /^[A-Z0-9-]{3,20}$/.test(token)) ?? "";
  const explicitQuantity = valueMatches(productRow, /(?:Free\s+Size|Size|Qty|Quantity)\s+(\d{1,4})/i);
  const quantity = explicitQuantity || "1";
  const descriptionIndex = allLines.findIndex((line) => line.parts.some((part) => /^Description$/i.test(part.text.trim())));
  const descriptionLine = allLines[descriptionIndex];
  const chargesHeader = descriptionLine?.parts.find((part) => /^(?:Other\s+Charges|Charges)$/i.test(part.text.trim()));
  const nextChargesIndex = allLines.findIndex((line, index) => index > descriptionIndex && line.parts.some((part) => /^(?:Other\s+Charges|Charges)$/i.test(part.text.trim())));
  const totalIndex = allLines.findIndex((line, index) => index > descriptionIndex && /\b(?:grand\s+total|total\s+amount|invoice\s+total)\b/i.test(line.text));
  const sectionEndIndex = nextChargesIndex > descriptionIndex ? nextChargesIndex : totalIndex > descriptionIndex ? totalIndex : descriptionIndex + 8;
  const descriptionX = descriptionLine?.parts.find((part) => /^Description$/i.test(part.text.trim()))?.x ?? 0;
  const chargesX = chargesHeader?.x ?? pageWidth * 0.7;
  let productName = "";
  if (descriptionLine) {
    productName = allLines
      .slice(descriptionIndex + 1, sectionEndIndex)
      .map((line) => line.parts.filter((part) => part.x >= descriptionX - 2 && part.x < chargesX).sort((left, right) => left.x - right.x).map((part) => part.text).join(" "))
      .map(normalizeLine)
      .filter((line) => line && isDisplayableProductName(line))
      .join(" ");
  }

  const totalLine = [...allLines].reverse().find((line) => /(?:total|amount|payable|invoice|grand total)/i.test(line.text) && /[\d,]+(?:\.\d{1,2})?/.test(line.text))?.text ?? "";
  const amounts = totalLine.match(/[\d,]+(?:\.\d{1,2})?/g) ?? [];
  const phone = textForParsing.match(/(?:\+?91[\s-]?)?[6-9]\d{9}\b/)?.[0] ?? "";
  const courier = rightLines.map((line) => line.text).join(" ").match(/\b(Valmo|Shadowfax|Delhivery|Ecom\s*Express|XpressBees|Blue\s*Dart|Ekart|BlueDart|DTDC|Dtdc|Amazon|Meesho)\b/i)?.[1] ?? "";
  const positionedLines = allLines.map((line) => line.text);
  const finalCustomerName = customer.customerName || extractCustomerCandidate(allLines.map((line) => line.text)) || "Name not detected";
  const finalProductName = removePrintedQuantity(
    extractExplicitProduct(positionedLines) || productName || extractProductCandidate(positionedLines, [finalCustomerName, ...customer.customerAddress.split(",")]) || "Product not detected",
    explicitQuantity,
  );

  return {
    ...emptyDraft,
    orderNumber,
    subOrderNumber,
    awb: trackingNumber(textForParsing),
    courier,
    customerName: finalCustomerName,
    customerAddress: customer.customerAddress,
    customerPhone: phone,
    productName: finalProductName,
    sku,
    quantity,
    invoiceTotal: amounts.at(-1)?.replace(/,/g, "") ?? "",
    rawText: fullText,
  };
}
