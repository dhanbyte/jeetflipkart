import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  startAfter,
  setDoc,
  updateDoc,
  where,
  Timestamp,
  type DocumentData,
  type QueryDocumentSnapshot,
  type QueryConstraint,
} from "firebase/firestore";
import { deleteObject, getBlob, ref } from "firebase/storage";
import { requireFirebase } from "./firebase";
import { supabase } from "./supabase";
import { createClientSupabase, createLedgerEntrySupabase, createReturnRecordSupabase, createShipmentSupabase, deleteClientSupabase, deleteLedgerEntrySupabase, deleteReturnRecordSupabase, deleteShipmentSupabase, downloadSupabaseFile, loadClientHistorySupabase, loadDailyActivitySupabase, loadStockInventorySupabase, loadWorkspaceSupabase, lookupShipmentByTrackingSupabase, receiveStockSupabase, removeSupabaseFile, saveProductPriceDefaultSupabase, updateClientDetailsSupabase, updateReturnRecordSupabase, updateShipmentDetailsSupabase, updateShipmentStatusSupabase, uploadSupabaseFile } from "./supabaseData";
import type { Client, ClientBalance, EvidenceFile, LedgerEntry, ProductPriceDefault, ReturnRecord, Shipment, ShipmentItem, StockReceipt, UserProfile, WorkspaceData } from "./types";

const PAGE_LIMIT = 500;
const PRODUCT_PRICE_CACHE_KEY = "parceldesk.product-price-defaults.v1";
function isPermissionDenied(error: unknown) {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
  const message = error instanceof Error ? error.message : String(error);
  return code === "permission-denied" || /missing or insufficient permissions/i.test(message);
}

function withFirestoreContext<T>(resource: string, request: Promise<T>): Promise<T> {
  return request.catch((error: unknown) => {
    if (isPermissionDenied(error)) {
      throw new Error(`Firestore Rules blocked access to ${resource}. Check that rules are published in project messhoflipkart-f62f6 and that users/{your UID} has active=true (boolean), the correct role, and the right client access.`);
    }
    throw error;
  });
}

function clientIdsFor(profile: UserProfile): string[] {
  if (profile.role === "client") return profile.clientId ? [profile.clientId] : [];
  return profile.clientIds ?? [];
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

function shipmentAmount(items: ShipmentItem[] = []) {
  return items.reduce((sum, item) => sum + Math.max(0, Number(item.unitCost) || 0) * Math.max(0, Number(item.quantity) || 0), 0);
}

export async function syncLegacyWorkspaceToSupabase(profile: UserProfile): Promise<{ clients: number; balances: number; shipments: number; returns: number; ledgerEntries: number }> {
  void profile;
  return { clients: 0, balances: 0, shipments: 0, returns: 0, ledgerEntries: 0 };
}

export function clientPendingAmount(clientId: string, shipments: Shipment[], balances: ClientBalance[]) {
  const balance = balances.find((entry) => entry.clientId === clientId);
  const postedReceivable = Number(balance?.receivable) || 0;
  const walletBalance = Number(balance?.walletBalance) || 0;
  const olderUnpostedShipments = shipments
    .filter((shipment) => shipment.clientId === clientId && !shipment.clientAmountPosted)
    .reduce((sum, shipment) => sum + shipmentAmount(shipment.items ?? []), 0);
  return postedReceivable + olderUnpostedShipments - walletBalance;
}

async function readCollection<T extends DocumentData>(name: string, profile: UserProfile): Promise<T[]> {
  const { db } = requireFirebase();
  const base = collection(db, name);
  const constraints: QueryConstraint[] = [orderBy("createdAt", "desc"), limit(PAGE_LIMIT)];

  if (profile.role === "admin") {
    const snapshot = await withFirestoreContext(name, getDocs(query(base, ...constraints)));
    return snapshot.docs.map((item) => ({ id: item.id, ...item.data() }) as unknown as T);
  }

  const ids = clientIdsFor(profile);
  if (ids.length === 0) return [];
  const clientShareConstraint: QueryConstraint[] = profile.role === "client" && name === "returns"
    ? [where("sharedWithClient", "==", true)]
    : [];
  const snapshots = await Promise.all(chunks(ids, 30).map((group) =>
    withFirestoreContext(name, getDocs(query(base, where("clientId", "in", group), ...clientShareConstraint, ...constraints))),
  ));
  return snapshots
    .flatMap((snapshot) => snapshot.docs.map((item) => ({ id: item.id, ...item.data() }) as unknown as T))
    .sort((left, right) => toMillis(right.createdAt) - toMillis(left.createdAt))
    .slice(0, PAGE_LIMIT);
}

function toMillis(value: unknown): number {
  if (value && typeof value === "object" && "toMillis" in value && typeof value.toMillis === "function") {
    return value.toMillis();
  }
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return Date.parse(value) || 0;
  return 0;
}

async function readClients(profile: UserProfile): Promise<Client[]> {
  const { db } = requireFirebase();
  if (profile.role === "admin") {
    const snapshot = await withFirestoreContext("clients", getDocs(query(collection(db, "clients"), orderBy("name"), limit(PAGE_LIMIT))));
    return snapshot.docs.map((item) => ({ id: item.id, ...item.data() }) as Client);
  }
  const ids = clientIdsFor(profile);
  const snapshots = await Promise.all(ids.map((id) => withFirestoreContext("clients", getDoc(doc(db, "clients", id)))));
  return snapshots.filter((item) => item.exists()).map((item) => ({ id: item.id, ...item.data() }) as Client);
}

function normalizeProductPart(value: string) {
  return value.toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function readLocalProductPriceDefaults(): ProductPriceDefault[] {
  if (typeof window === "undefined") return [];
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(PRODUCT_PRICE_CACHE_KEY) || "[]");
    if (!Array.isArray(stored)) return [];
    return stored.filter((entry): entry is ProductPriceDefault =>
      typeof entry?.id === "string" && typeof entry?.productName === "string" &&
      typeof entry?.unitCost === "number" && Number.isFinite(entry.unitCost) && entry.unitCost > 0,
    );
  } catch {
    return [];
  }
}

function writeLocalProductPriceDefault(value: ProductPriceDefault) {
  if (typeof window === "undefined") return false;
  try {
    const next = [value, ...readLocalProductPriceDefaults().filter((entry) => entry.id !== value.id)];
    window.localStorage.setItem(PRODUCT_PRICE_CACHE_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

export function productPriceDefaultKey(sku: string, productName: string) {
  const identity = sku.trim() ? `sku:${normalizeProductPart(sku)}` : `name:${normalizeProductPart(productName)}`;
  let hash = 2166136261;
  for (let index = 0; index < identity.length; index += 1) {
    hash ^= identity.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const slug = identity.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 36) || "product";
  return `${(hash >>> 0).toString(16)}-${slug}`;
}

export function findProductPriceDefault(defaults: ProductPriceDefault[], sku: string, productName: string) {
  const skuKey = sku.trim() ? productPriceDefaultKey(sku, productName) : "";
  const exactSku = skuKey ? defaults.find((entry) => entry.id === skuKey) : undefined;
  if (exactSku) return exactSku;

  const normalizedName = normalizeProductPart(productName);
  if (!normalizedName) return undefined;
  return defaults
    .filter((entry) => normalizeProductPart(entry.productName) === normalizedName)
    .sort((left, right) => toMillis(right.updatedAt) - toMillis(left.updatedAt))[0];
}

export function isSamePricedProduct(left: { sku: string; productName: string }, right: { sku: string; productName: string }) {
  const leftSku = normalizeProductPart(left.sku);
  const rightSku = normalizeProductPart(right.sku);
  if (leftSku && rightSku && leftSku === rightSku) return true;
  const leftName = normalizeProductPart(left.productName);
  return Boolean(leftName && leftName === normalizeProductPart(right.productName));
}

async function readProductPriceDefaults(profile: UserProfile): Promise<ProductPriceDefault[]> {
  if (profile.role === "client") return [];
  const { db } = requireFirebase();
  const local = readLocalProductPriceDefaults();
  try {
    const snapshot = await getDocs(query(collection(db, "productPriceDefaults"), orderBy("productName"), limit(1000)));
    const merged = new Map(local.map((entry) => [entry.id, entry]));
    snapshot.docs.forEach((item) => {
      const remote = { id: item.id, ...item.data() } as ProductPriceDefault;
      const localValue = merged.get(item.id);
      if (!localValue || toMillis(remote.updatedAt) >= toMillis(localValue.updatedAt)) merged.set(item.id, remote);
    });
    return [...merged.values()];
  } catch (error) {
    if (isPermissionDenied(error)) return local;
    throw error;
  }
}

export async function loadWorkspace(profile: UserProfile): Promise<WorkspaceData> {
  if (supabase) {
    return loadWorkspaceSupabase(profile);
  }

  const [clients, balances, shipments, returns, ledgerEntries, productPriceDefaults] = await Promise.all([
    withFirestoreContext("clients", readClients(profile)),
    withFirestoreContext("clientBalances", readCollection<ClientBalance>("clientBalances", profile)),
    withFirestoreContext("shipments", readCollection<Shipment>("shipments", profile)),
    withFirestoreContext("returns", readCollection<ReturnRecord>("returns", profile)),
    withFirestoreContext("ledgerEntries", readCollection<LedgerEntry>("ledgerEntries", profile)),
    withFirestoreContext("productPriceDefaults", readProductPriceDefaults(profile)),
  ]);
  return { clients, balances, shipments, returns, ledgerEntries, productPriceDefaults };
}

export async function loadStockInventory(profile: UserProfile, dateValue: string) {
  if (profile.role !== "admin") throw new Error("Only an administrator can view stock inventory.");
  if (!supabase) throw new Error("Stock inventory requires the Supabase workspace.");
  return loadStockInventorySupabase(dateValue);
}

export async function receiveStock(profile: UserProfile, input: StockReceipt, idempotencyKey = crypto.randomUUID()) {
  if (profile.role !== "admin") throw new Error("Only an administrator can add stock.");
  if (!supabase) throw new Error("Stock inventory requires the Supabase workspace.");
  return receiveStockSupabase(input, idempotencyKey);
}

export async function loadClientHistory(clientId: string): Promise<{ shipments: Shipment[]; ledgerEntries: LedgerEntry[] }> {
  if (supabase) {
    return loadClientHistorySupabase(clientId);
  }
  if (!clientId) throw new Error("Choose a client to load its history.");
  const { db } = requireFirebase();

  async function readAll<T extends DocumentData>(name: "shipments" | "ledgerEntries"): Promise<T[]> {
    const base = collection(db, name);
    const records: T[] = [];
    let cursor: QueryDocumentSnapshot<DocumentData> | undefined;

    while (true) {
      const constraints: QueryConstraint[] = [where("clientId", "==", clientId)];
      if (cursor) constraints.push(startAfter(cursor));
      constraints.push(limit(PAGE_LIMIT));
      const snapshot = await withFirestoreContext(name, getDocs(query(base, ...constraints)));
      records.push(...snapshot.docs.map((item) => ({ id: item.id, ...item.data() }) as unknown as T));
      if (snapshot.size < PAGE_LIMIT) break;
      cursor = snapshot.docs[snapshot.docs.length - 1];
    }

    return records;
  }

  const [shipments, ledgerEntries] = await Promise.all([
    readAll<Shipment>("shipments"),
    readAll<LedgerEntry>("ledgerEntries"),
  ]);
  return { shipments, ledgerEntries };
}

export async function saveProductPriceDefault(profile: UserProfile, input: { sku: string; productName: string; unitCost: number }): Promise<"synced" | "local" | "memory"> {
  if (profile.role !== "admin" && profile.role !== "staff") throw new Error("Only workspace staff can save product cost defaults.");
  if (!Number.isFinite(input.unitCost) || input.unitCost <= 0) throw new Error("Enter a product cost greater than zero to save it as a default.");

  if (supabase) {
    return saveProductPriceDefaultSupabase(profile, input);
  }

  const { db } = requireFirebase();
  const id = productPriceDefaultKey(input.sku, input.productName);
  const value: ProductPriceDefault = { id, ...input, updatedAt: new Date() };
  const savedLocally = writeLocalProductPriceDefault(value);
  try {
    await setDoc(doc(db, "productPriceDefaults", id), {
    sku: input.sku.trim(),
    productName: input.productName.trim(),
    unitCost: input.unitCost,
    updatedBy: profile.uid,
    updatedAt: serverTimestamp(),
    }, { merge: true });
    return "synced";
  } catch {
    return savedLocally ? "local" : "memory";
  }
}

export async function loadDailyActivity(profile: UserProfile, dateValue: string): Promise<Pick<WorkspaceData, "shipments" | "returns" | "ledgerEntries">> {
  if (supabase) {
    return loadDailyActivitySupabase(profile, dateValue);
  }

  const { db } = requireFirebase();
  const [year, month, day] = dateValue.split("-").map(Number);
  if (!year || !month || !day) return { shipments: [], returns: [], ledgerEntries: [] };
  const start = Timestamp.fromDate(new Date(year, month - 1, day));
  const end = Timestamp.fromDate(new Date(year, month - 1, day + 1));
  const ids = profile.role === "admin" ? [] : clientIdsFor(profile);
  if (profile.role !== "admin" && ids.length === 0) return { shipments: [], returns: [], ledgerEntries: [] };

  async function readDay<T extends DocumentData>(name: "shipments" | "returns" | "ledgerEntries") {
    const base = collection(db, name);
    const accessGroups = profile.role === "admin" ? [null] : chunks(ids, 30);
    const snapshots = await Promise.all(accessGroups.map((group) => {
      const constraints: QueryConstraint[] = [];
      if (group) constraints.push(where("clientId", "in", group));
      if (profile.role === "client" && name === "returns") constraints.push(where("sharedWithClient", "==", true));
      constraints.push(where("createdAt", ">=", start), where("createdAt", "<", end), orderBy("createdAt", "desc"), limit(PAGE_LIMIT));
      return withFirestoreContext(name, getDocs(query(base, ...constraints)));
    }));
    return snapshots.flatMap((snapshot) => snapshot.docs.map((item) => ({ id: item.id, ...item.data() }) as unknown as T))
      .sort((left, right) => toMillis(right.createdAt) - toMillis(left.createdAt));
  }

  const [shipments, returns, ledgerEntries] = await Promise.all([
    readDay<Shipment>("shipments"),
    readDay<ReturnRecord>("returns"),
    readDay<LedgerEntry>("ledgerEntries"),
  ]);
  return { shipments, returns, ledgerEntries };
}

export async function createClient(input: Omit<Client, "id" | "createdAt">, createdBy: string) {
  if (supabase) {
    return createClientSupabase(input, createdBy);
  }

  const { db } = requireFirebase();
  const clientRef = doc(collection(db, "clients"));
  const balanceRef = doc(db, "clientBalances", clientRef.id);
  await runTransaction(db, async (transaction) => {
    transaction.set(clientRef, { ...input, createdBy, createdAt: serverTimestamp() });
    transaction.set(balanceRef, { clientId: clientRef.id, payable: 0, receivable: 0, cash: 0, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  });
  return clientRef;
}

export async function updateClientDetails(
  id: string,
  patch: Pick<Client, "name" | "businessName" | "panelName" | "contactName" | "phone" | "email" | "serviceFeePercent" | "active">,
) {
  if (supabase) {
    return updateClientDetailsSupabase(id, patch);
  }

  const { db } = requireFirebase();
  const clientRef = doc(db, "clients", id);
  await runTransaction(db, async (transaction) => {
    const clientSnapshot = await transaction.get(clientRef);
    if (!clientSnapshot.exists()) throw new Error("This client record no longer exists.");
    const authUid = clientSnapshot.data().authUid;
    const profileRef = typeof authUid === "string" ? doc(db, "users", authUid) : null;
    const profileSnapshot = profileRef ? await transaction.get(profileRef) : null;
    transaction.update(clientRef, patch);
    if (profileRef && profileSnapshot?.exists()) {
      transaction.update(profileRef, { name: patch.contactName || patch.businessName || patch.name, active: patch.active });
    }
  });
}

export function normalizeAwb(value: string) {
  return (value ?? "").toUpperCase().replace(/[\s-]/g, "").trim();
}

export async function lookupShipmentByTrackingCode(value: string): Promise<Shipment | null> {
  const candidates = Array.from(new Set([
    value.toUpperCase().replace(/[^A-Z0-9]/g, ""),
    ...value.toUpperCase().split(/[^A-Z0-9]+/).map((part) => part.trim()),
  ])).filter((candidate) => candidate.length >= 4);
  if (!candidates.length) return null;
  if (supabase) return lookupShipmentByTrackingSupabase(candidates);

  const { db } = requireFirebase();
  for (const candidate of candidates) {
    for (const field of ["awb", "orderNumber", "subOrderNumber"] as const) {
      const snapshot = await withFirestoreContext("shipments", getDocs(query(collection(db, "shipments"), where(field, "==", candidate), limit(2))));
      if (snapshot.size > 1) throw new Error("This tracking code matches multiple shipments. Select the correct order manually.");
      const matched = snapshot.docs[0];
      if (matched) return { id: matched.id, ...matched.data() } as Shipment;
    }
  }
  return null;
}

async function awbDocumentId(awb: string) {
  const bytes = new TextEncoder().encode(normalizeAwb(awb));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function uploadLabel(clientId: string, shipmentId: string, file: File): Promise<EvidenceFile> {
  return uploadSupabaseFile("labels", clientId, shipmentId, file);
}

export const PRIVATE_STORAGE_ENABLED = Boolean(supabase);

export function newShipmentId() {
  if (supabase) return crypto.randomUUID();
  const { db } = requireFirebase();
  return doc(collection(db, "shipments")).id;
}

export async function createShipment(
  profile: UserProfile,
  shipment: Omit<Shipment, "id" | "createdAt" | "updatedAt" | "createdBy" | "labelUrl" | "labelPath">,
  labelFile: File,
  shipmentId?: string,
) {
  if (supabase) {
    return createShipmentSupabase(profile, shipment, labelFile, shipmentId);
  }

  const { db } = requireFirebase();
  const key = await awbDocumentId(shipment.awb);
  const indexRef = doc(db, "awbIndex", key);
  const shipmentRef = shipmentId ? doc(db, "shipments", shipmentId) : doc(collection(db, "shipments"));
  const balanceRef = doc(db, "clientBalances", shipment.clientId);
  const ledgerRef = doc(collection(db, "ledgerEntries"));
  const amountDue = shipmentAmount(shipment.items);
  const existing = await getDoc(indexRef);
  if (existing.exists()) {
    const details = existing.data();
    throw new Error(`This AWB already exists under ${details.clientName ?? "another order"} (${details.orderNumber ?? "order details unavailable"}).`);
  }

  const uploadedLabel = PRIVATE_STORAGE_ENABLED
    ? await uploadLabel(shipment.clientId, shipmentRef.id, labelFile)
    : undefined;
  try {
    await runTransaction(db, async (transaction) => {
      const currentIndex = await transaction.get(indexRef);
      const balanceSnapshot = await transaction.get(balanceRef);
      if (currentIndex.exists()) {
        const details = currentIndex.data();
        throw new Error(`This AWB already exists under ${details.clientName ?? "another order"} (${details.orderNumber ?? "order details unavailable"}).`);
      }
      transaction.set(indexRef, {
        awb: shipment.awb,
        normalizedAwb: normalizeAwb(shipment.awb),
        clientId: shipment.clientId,
        clientName: shipment.clientName,
        shipmentId: shipmentRef.id,
        orderNumber: shipment.orderNumber,
        createdAt: serverTimestamp(),
      });
      transaction.set(shipmentRef, {
        ...shipment,
        awbKey: key,
        clientAmountPosted: true,
        ...(uploadedLabel ? {
          labelPath: uploadedLabel.path,
          labelUrl: uploadedLabel.url,
          labelFileId: uploadedLabel.fileId,
          labelProvider: uploadedLabel.provider,
        } : {}),
        createdBy: profile.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      const currentBalance = balanceSnapshot.exists() ? balanceSnapshot.data() : { payable: 0, receivable: 0, cash: 0, walletBalance: 0 };
      if (amountDue > 0) {
        transaction.set(ledgerRef, {
          clientId: shipment.clientId,
          shipmentId: shipmentRef.id,
          orderNumber: shipment.orderNumber,
          type: "shipment_charge",
          amount: amountDue,
          direction: "out",
          payableDelta: 0,
          receivableDelta: 0,
          cashDelta: 0,
          walletDelta: -amountDue,
          description: "Product amount deducted from wallet for label",
          reference: shipment.awb,
          createdBy: profile.uid,
          createdAt: serverTimestamp(),
        });
        transaction.set(balanceRef, {
          clientId: shipment.clientId,
          payable: Number(currentBalance.payable ?? 0),
          receivable: Number(currentBalance.receivable ?? 0),
          cash: Number(currentBalance.cash ?? 0),
          walletBalance: Number(currentBalance.walletBalance ?? 0) - amountDue,
          createdAt: currentBalance.createdAt ?? serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (error) {
    if (uploadedLabel) await deleteUploadedFile(uploadedLabel, shipment.clientId).catch(() => undefined);
    throw error;
  }
  return shipmentRef.id;
}

export async function uploadReturnFile(clientId: string, returnId: string, file: File): Promise<EvidenceFile> {
  return uploadSupabaseFile("return-evidence", clientId, returnId, file);
}

export async function createReturnRecord(
  profile: UserProfile,
  record: Omit<ReturnRecord, "id" | "createdAt" | "createdBy">,
  id: string,
) {
  if (supabase) {
    await createReturnRecordSupabase(profile, record, id);
    return id;
  }

  const { db } = requireFirebase();
  if (!record.shipmentId) throw new Error("Choose the original shipment before saving a return.");
  const returnRef = doc(db, "returns", id);
  const shipmentRef = doc(db, "shipments", record.shipmentId);
  await runTransaction(db, async (transaction) => {
    const shipmentSnapshot = await transaction.get(shipmentRef);
    if (!shipmentSnapshot.exists()) throw new Error("The original shipment no longer exists.");
    if (shipmentSnapshot.data().clientId !== record.clientId) throw new Error("This return must use a shipment from the selected client.");
    transaction.set(returnRef, { ...record, createdBy: profile.uid, createdAt: serverTimestamp() });
    transaction.update(shipmentRef, { status: "returned", updatedAt: serverTimestamp() });
  });
  return id;
}

export async function deleteUploadedFile(file: EvidenceFile, clientId: string) {
  void clientId;
  if (file.provider === "supabase") {
    if (!file.bucket) throw new Error("This file does not have a Supabase bucket. Re-upload it before removing it.");
    await removeSupabaseFile(file.bucket, file.path);
    return;
  }
  if (file.provider === "imagekit" && file.fileId) {
    throw new Error("ImageKit evidence cannot be managed from the Supabase workspace.");
  }
  const { storage } = requireFirebase();
  await deleteObject(ref(storage, file.path));
}

export function newReturnId() {
  if (supabase) return crypto.randomUUID();
  const { db } = requireFirebase();
  return doc(collection(db, "returns")).id;
}

export async function updateReturnRecord(id: string, patch: Partial<ReturnRecord>) {
  if (supabase) {
    return updateReturnRecordSupabase(id, patch);
  }

  const { db } = requireFirebase();
  await updateDoc(doc(db, "returns", id), { ...patch, updatedAt: serverTimestamp() });
}

export async function deleteReturnRecord(id: string) {
  if (supabase) {
    return deleteReturnRecordSupabase(id);
  }

  const { db } = requireFirebase();
  await deleteDoc(doc(db, "returns", id));
}

export async function createLedgerEntry(
  profile: UserProfile,
  input: Omit<LedgerEntry, "id" | "createdAt" | "createdBy">,
  idempotencyKey = crypto.randomUUID(),
) {
  if (supabase) {
    return createLedgerEntrySupabase(profile, input, idempotencyKey);
  }

  const { db } = requireFirebase();
  const entryRef = doc(collection(db, "ledgerEntries"));
  const balanceRef = doc(db, "clientBalances", input.clientId);
  await runTransaction(db, async (transaction) => {
    const balanceSnapshot = await transaction.get(balanceRef);
    const balance = balanceSnapshot.exists() ? balanceSnapshot.data() : { payable: 0, receivable: 0, cash: 0, walletBalance: 0 };
    transaction.set(entryRef, { ...input, createdBy: profile.uid, createdAt: serverTimestamp() });
    transaction.set(balanceRef, {
      clientId: input.clientId,
      payable: Number(balance.payable ?? 0) + input.payableDelta,
      receivable: Number(balance.receivable ?? 0) + input.receivableDelta,
      cash: Number(balance.cash ?? 0) + input.cashDelta,
      walletBalance: Number(balance.walletBalance ?? 0) + (input.walletDelta ?? 0),
      createdAt: balance.createdAt ?? serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
  return entryRef;
}

export async function deleteLedgerEntry(id: string) {
  if (supabase) {
    await deleteLedgerEntrySupabase(id);
    return;
  }

  const { db } = requireFirebase();
  const entryRef = doc(db, "ledgerEntries", id);
  const snapshot = await getDoc(entryRef);
  if (!snapshot.exists()) return;

  const entry = { id, ...snapshot.data() } as LedgerEntry;
  const balanceRef = doc(db, "clientBalances", entry.clientId);
  await runTransaction(db, async (transaction) => {
    const balanceSnapshot = await transaction.get(balanceRef);
    const balance = balanceSnapshot.exists() ? balanceSnapshot.data() : { payable: 0, receivable: 0, cash: 0, walletBalance: 0 };
    transaction.set(balanceRef, {
      clientId: entry.clientId,
      payable: Number(balance.payable ?? 0) - Number(entry.payableDelta ?? 0),
      receivable: Number(balance.receivable ?? 0) - Number(entry.receivableDelta ?? 0),
      cash: Number(balance.cash ?? 0) - Number(entry.cashDelta ?? 0),
      walletBalance: Number(balance.walletBalance ?? 0) - Number(entry.walletDelta ?? 0),
      createdAt: balance.createdAt ?? serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    transaction.delete(entryRef);
  });
}

export async function deleteClient(id: string) {
  if (supabase) {
    return deleteClientSupabase(id);
  }

  const { db } = requireFirebase();
  const clientRef = doc(db, "clients", id);
  const clientSnapshot = await getDoc(clientRef);
  if (!clientSnapshot.exists()) return;

  const shipmentSnapshot = await getDocs(query(collection(db, "shipments"), where("clientId", "==", id)));
  const returnSnapshot = await getDocs(query(collection(db, "returns"), where("clientId", "==", id)));
  const ledgerSnapshot = await getDocs(query(collection(db, "ledgerEntries"), where("clientId", "==", id)));
  const balanceRef = doc(db, "clientBalances", id);

  await runTransaction(db, async (transaction) => {
    transaction.delete(clientRef);
    transaction.delete(balanceRef);
    shipmentSnapshot.docs.forEach((docRef) => transaction.delete(docRef.ref));
    returnSnapshot.docs.forEach((docRef) => transaction.delete(docRef.ref));
    ledgerSnapshot.docs.forEach((docRef) => transaction.delete(docRef.ref));
  });
}

export async function deleteShipment(id: string) {
  if (supabase) {
    return deleteShipmentSupabase(id);
  }

  const { db } = requireFirebase();
  const shipmentRef = doc(db, "shipments", id);
  const shipmentSnapshot = await getDoc(shipmentRef);
  if (!shipmentSnapshot.exists()) return;

  const shipment = { id, ...shipmentSnapshot.data() } as Shipment;
  const balanceRef = doc(db, "clientBalances", shipment.clientId);
  const relatedEntries = await getDocs(query(collection(db, "ledgerEntries"), where("shipmentId", "==", id)));
  const relatedReturns = await getDocs(query(collection(db, "returns"), where("shipmentId", "==", id)));
  const receivableReduction = relatedEntries.docs.reduce((sum, item) => sum + Number(item.data().receivableDelta ?? 0), 0);
  const payableReduction = relatedEntries.docs.reduce((sum, item) => sum + Number(item.data().payableDelta ?? 0), 0);
  const cashReduction = relatedEntries.docs.reduce((sum, item) => sum + Number(item.data().cashDelta ?? 0), 0);
  const walletReduction = relatedEntries.docs.reduce((sum, item) => sum + Number(item.data().walletDelta ?? 0), 0);

  await runTransaction(db, async (transaction) => {
    const balanceSnapshot = await transaction.get(balanceRef);
    const balance = balanceSnapshot.exists() ? balanceSnapshot.data() : { payable: 0, receivable: 0, cash: 0, walletBalance: 0 };
    transaction.set(balanceRef, {
      clientId: shipment.clientId,
      payable: Number(balance.payable ?? 0) - payableReduction,
      receivable: Number(balance.receivable ?? 0) - receivableReduction,
      cash: Number(balance.cash ?? 0) - cashReduction,
      walletBalance: Number(balance.walletBalance ?? 0) - walletReduction,
      createdAt: balance.createdAt ?? serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    for (const entryDoc of relatedEntries.docs) transaction.delete(entryDoc.ref);
    for (const returnDoc of relatedReturns.docs) transaction.delete(returnDoc.ref);
    transaction.delete(shipmentRef);
  });
}

export async function getProtectedFileUrl(returnId: string, file: EvidenceFile) {
  void returnId;
  if (file.provider === "supabase") {
    if (!file.bucket) throw new Error("This evidence file is missing its storage bucket information.");
    return downloadSupabaseFile(file.bucket, file.path);
  }
  if (file.provider === "imagekit" && file.fileId) {
    throw new Error("ImageKit evidence cannot be viewed from the Supabase workspace.");
  }
  const { storage } = requireFirebase();
  const blob = await getBlob(ref(storage, file.path));
  return URL.createObjectURL(blob);
}

export async function getShipmentLabelUrl(shipment: Pick<Shipment, "labelPath" | "labelProvider" | "labelUrl">) {
  if (shipment.labelProvider === "supabase" || (supabase && shipment.labelPath)) {
    if (!shipment.labelPath) throw new Error("This shipment is missing its stored label path.");
    return downloadSupabaseFile("labels", shipment.labelPath);
  }
  if (shipment.labelUrl) return shipment.labelUrl;
  if (!shipment.labelPath) throw new Error("No saved label file is available for this shipment.");
  const { storage } = requireFirebase();
  const blob = await getBlob(ref(storage, shipment.labelPath));
  return URL.createObjectURL(blob);
}

export async function updateShipmentStatus(id: string, status: Shipment["status"]) {
  if (supabase) {
    return updateShipmentStatusSupabase(id, status);
  }

  const { db } = requireFirebase();
  await updateDoc(doc(db, "shipments", id), { status, updatedAt: serverTimestamp() });
}

export async function updateShipmentDetails(
  id: string,
  patch: Pick<Shipment, "orderNumber" | "subOrderNumber" | "courier" | "customerName" | "customerAddress" | "customerPhone" | "items" | "invoiceTotal" | "status">,
) {
  if (supabase) {
    return updateShipmentDetailsSupabase(id, patch);
  }

  const { db } = requireFirebase();
  const shipmentRef = doc(db, "shipments", id);
  const ledgerRef = doc(collection(db, "ledgerEntries"));
  const existingEntries = await getDocs(query(collection(db, "ledgerEntries"), where("shipmentId", "==", id)));
  const legacyReceivableMode = existingEntries.docs.some((entry) => entry.data().type === "shipment_charge" && Number(entry.data().receivableDelta ?? 0) !== 0 && Number(entry.data().walletDelta ?? 0) === 0);
  await runTransaction(db, async (transaction) => {
    const shipmentSnapshot = await transaction.get(shipmentRef);
    if (!shipmentSnapshot.exists()) throw new Error("This shipment no longer exists.");
    const current = { id, ...shipmentSnapshot.data() } as Shipment;
    const amountDelta = shipmentAmount(patch.items) - shipmentAmount(current.items ?? []);
    const receivableDelta = legacyReceivableMode ? amountDelta : 0;
    const walletDelta = legacyReceivableMode ? 0 : -amountDelta;
    const balanceRef = doc(db, "clientBalances", current.clientId);
    const balanceSnapshot = current.clientAmountPosted && amountDelta !== 0 ? await transaction.get(balanceRef) : null;
    transaction.update(shipmentRef, { ...patch, updatedAt: serverTimestamp() });
    if (current.clientAmountPosted && amountDelta !== 0 && balanceSnapshot) {
      const currentBalance = balanceSnapshot.exists() ? balanceSnapshot.data() : { payable: 0, receivable: 0, cash: 0, walletBalance: 0 };
      transaction.set(ledgerRef, {
        clientId: current.clientId,
        shipmentId: id,
        orderNumber: patch.orderNumber,
        type: "shipment_charge",
        amount: Math.abs(amountDelta),
        direction: legacyReceivableMode ? amountDelta > 0 ? "in" : "out" : walletDelta < 0 ? "out" : "in",
        payableDelta: 0,
        receivableDelta,
        cashDelta: 0,
        walletDelta,
        description: "Shipment amount corrected",
        reference: current.awb,
        createdBy: current.createdBy,
        createdAt: serverTimestamp(),
      });
      transaction.set(balanceRef, {
        clientId: current.clientId,
        payable: Number(currentBalance.payable ?? 0),
        receivable: Number(currentBalance.receivable ?? 0) + receivableDelta,
        cash: Number(currentBalance.cash ?? 0),
        walletBalance: Number(currentBalance.walletBalance ?? 0) + walletDelta,
        createdAt: currentBalance.createdAt ?? serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  });
}
