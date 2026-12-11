import { accessToken, fromRow, supabase, toRow, vapidPublicKey } from "../supabase";
import type {
  AppNotification,
  Bill,
  BillDetails,
  DocKind,
  PurchaseOrder,
  Recipe,
  StockIssue,
  StockReturn,
  StockItem,
  StockMove,
  TransferOut,
  UserProfile,
} from "../types";
import { isPushOff, setPushOff } from "./push-off";
import type { AuthSnapshot, Backend, PushState, Unsub } from "./types";

const TABLE: Record<DocKind, string> = { supply: "supply_lists", transfer: "transfer_outs" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Row = Record<string, unknown>;

function profileFromRow(row: Row): UserProfile {
  const p = fromRow<UserProfile & { id: string }>(row);
  return { uid: p.id, name: p.name, username: p.username, usernameSi: p.usernameSi ?? null, email: p.email, role: p.role, active: p.active, createdAt: p.createdAt };
}

/** PostgREST may return numeric columns as strings. */
const returnFromRow = (r: Row): StockReturn => {
  const x = fromRow<StockReturn>(r);
  return { ...x, lines: (x.lines ?? []).map((l) => ({ ...l, qty: num(l.qty) })), createdAt: num(x.createdAt), updatedAt: num(x.updatedAt) };
};

const num = (v: unknown) => Number(v ?? 0);
const stockFromRow = (r: Row): StockItem => {
  const s = fromRow<StockItem>(r);
  return { ...s, qty: num(s.qty), minQty: num(s.minQty) };
};

function fail(error: { message: string; code?: string } | null) {
  if (error) throw Object.assign(new Error(error.message), { code: error.code });
}

/**
 * Run `fetcher` now and again whenever `table` changes (Supabase Realtime).
 * Several quick changes are merged into one refresh.
 */
function live<T>(
  table: string,
  fetcher: () => Promise<T>,
  cb: (v: T) => void,
  opts: { filter?: string; onError?: (e: Error) => void } = {},
): Unsub {
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    try {
      const v = await fetcher();
      if (alive) cb(v);
    } catch (e) {
      if (alive) opts.onError?.(e as Error);
    }
  };
  run();
  const channel = supabase
    .channel(`${table}:${opts.filter ?? "all"}:${Math.random().toString(36).slice(2)}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table, ...(opts.filter ? { filter: opts.filter } : {}) },
      () => {
        clearTimeout(timer);
        timer = setTimeout(run, 150);
      },
    )
    .subscribe();
  return () => {
    alive = false;
    clearTimeout(timer);
    supabase.removeChannel(channel);
  };
}

async function api(path: string, body: unknown) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await accessToken()}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `request failed (${res.status})`), { code: data.code });
  return data;
}

/** A photo as plain base64 (no "data:" prefix), to send to our own API. */
function blobToBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// ---------------------------------------------------------------- push

function urlBase64ToUint8Array(base64: string) {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function pushState(): Promise<PushState> {
  if (
    typeof window === "undefined" ||
    !("Notification" in window) ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in window) ||
    !vapidPublicKey
  )
    return "unsupported";
  return Notification.permission as PushState;
}

/** Subscribe this phone/browser to popups and link it to the signed-in user. */
async function registerDevice() {
  const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub)
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
  await api("/api/push/register", sub.toJSON());
}

// ---------------------------------------------------------------- backend

export const supabaseBackend: Backend = {
  name: "supabase",

  onAuth(cb) {
    let currentUid: string | null | undefined;
    let unsubProfile: Unsub | undefined;
    cb({ status: "loading", profile: null });

    const handle = (uid: string | null) => {
      if (uid === currentUid) return;
      currentUid = uid;
      unsubProfile?.();
      unsubProfile = undefined;
      if (!uid) return cb({ status: "signedOut", profile: null });
      cb({ status: "loading", profile: null });
      unsubProfile = live(
        "profiles",
        async () => {
          const { data, error } = await supabase.from("profiles").select("*").eq("id", uid).maybeSingle();
          fail(error);
          return data;
        },
        (row): void => {
          const snap: AuthSnapshot = row
            ? { status: "ready", profile: profileFromRow(row) }
            : { status: "noProfile", profile: null };
          cb(snap);
        },
        { filter: `id=eq.${uid}`, onError: () => cb({ status: "noProfile", profile: null }) },
      );
    };

    supabase.auth.getSession().then(({ data }) => handle(data.session?.user.id ?? null));
    // Supabase asks not to call it again inside this callback, so defer.
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      setTimeout(() => handle(session?.user.id ?? null), 0);
    });
    return () => {
      data.subscription.unsubscribe();
      unsubProfile?.();
    };
  },

  async signIn(username, password) {
    // The server finds the account by username (Sinhala or English) and returns a session.
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? `request failed (${res.status})`), { code: data.code });
    const { error } = await supabase.auth.setSession({ access_token: data.access_token, refresh_token: data.refresh_token });
    fail(error);
  },

  async signOut() {
    // The device stays registered for popups, so alerts keep coming after logout.
    const { error } = await supabase.auth.signOut();
    // Server not reachable or session already gone: still sign out on this device.
    if (error) await supabase.auth.signOut({ scope: "local" });
  },

  async isSetupDone() {
    const { data, error } = await supabase.from("app_meta").select("key").eq("key", "setup").maybeSingle();
    fail(error);
    return !!data;
  },

  async setupFirstHr(input) {
    await api("/api/setup", input);
    await this.signIn(input.username, input.password);
  },

  watchUsers(cb) {
    return live(
      "profiles",
      async () => {
        const { data, error } = await supabase.from("profiles").select("*").order("name");
        fail(error);
        return (data ?? []).map(profileFromRow);
      },
      cb,
    );
  },

  async createUser(input) {
    await api("/api/users", input);
  },

  async setSinhalaName(uid, usernameSi) {
    await api("/api/users/sinhala-name", { uid, usernameSi });
  },

  async resetPassword(uid, password) {
    await api("/api/users/password", { uid, password });
  },

  async changeOwnPassword(password) {
    const { error } = await supabase.auth.updateUser({ password });
    fail(error);
  },

  async updateUser(uid, patch) {
    const { error } = await supabase.from("profiles").update(patch).eq("id", uid);
    fail(error);
  },

  async activeUserIds(roles) {
    const { data, error } = await supabase.from("profiles").select("id").in("role", roles).eq("active", true);
    fail(error);
    return (data ?? []).map((r) => r.id as string);
  },

  watchRecipes(cb, onError) {
    return live(
      "recipes",
      async () => {
        const { data, error } = await supabase.from("recipes").select("*");
        fail(error);
        return (data ?? []).map((r) => fromRow<Recipe>(r));
      },
      cb,
      { onError },
    );
  },

  async saveRecipe(id, data) {
    const { error } = await supabase.from("recipes").upsert(toRow({ id, ...data }));
    fail(error);
  },

  async deleteRecipe(id) {
    const { error } = await supabase.from("recipes").delete().eq("id", id);
    fail(error);
  },

  async addRecipes(recipes) {
    if (!recipes.length) return;
    const { error } = await supabase
      .from("recipes")
      .upsert(recipes.map((r) => toRow({ ...r })), { onConflict: "id", ignoreDuplicates: true });
    fail(error);
  },

  watchDocs(kind, cb, onError) {
    return live(
      TABLE[kind],
      async () => {
        const { data, error } = await supabase
          .from(TABLE[kind])
          .select("*")
          .order("created_at", { ascending: false })
          .limit(200);
        fail(error);
        return (data ?? []).map((r) => fromRow(r)) as never;
      },
      cb,
      { onError },
    );
  },

  watchDoc(kind, id, cb) {
    if (!UUID.test(id)) {
      setTimeout(() => cb(null), 0);
      return () => {};
    }
    return live(
      TABLE[kind],
      async () => {
        const { data, error } = await supabase.from(TABLE[kind]).select("*").eq("id", id).maybeSingle();
        fail(error);
        return data ? (fromRow(data) as never) : null;
      },
      cb,
      { filter: `id=eq.${id}`, onError: () => cb(null) },
    );
  },

  watchTransfersFor(supplyId, cb) {
    if (!UUID.test(supplyId)) {
      setTimeout(() => cb([]), 0);
      return () => {};
    }
    return live(
      "transfer_outs",
      async () => {
        const { data, error } = await supabase
          .from("transfer_outs")
          .select("*")
          .eq("supply_id", supplyId)
          .order("created_at", { ascending: false });
        fail(error);
        return (data ?? []).map((r) => fromRow<TransferOut>(r));
      },
      cb,
      { filter: `supply_id=eq.${supplyId}` },
    );
  },

  async createDoc(kind, data) {
    const { data: row, error } = await supabase
      .from(TABLE[kind])
      .insert(toRow(data as unknown as Row))
      .select("id")
      .single();
    fail(error);
    return row!.id as string;
  },

  async updateDoc(kind, id, changes, history) {
    const { data: cur, error: readError } = await supabase.from(TABLE[kind]).select("history").eq("id", id).single();
    fail(readError);
    const { error } = await supabase
      .from(TABLE[kind])
      .update({ ...toRow(changes), history: [...((cur?.history as unknown[]) ?? []), history] })
      .eq("id", id);
    fail(error);
  },

  async addNotifications(uids, n) {
    if (!uids.length) return;
    const { error } = await supabase.from("notifications").insert(uids.map((uid) => toRow({ userId: uid, ...n })));
    fail(error);
  },

  watchNotifications(uid, cb) {
    return live(
      "notifications",
      async () => {
        const { data, error } = await supabase
          .from("notifications")
          .select("*")
          .eq("user_id", uid)
          .order("created_at", { ascending: false })
          .limit(100);
        fail(error);
        return (data ?? []).map((r) => fromRow<AppNotification>(r));
      },
      cb,
      { filter: `user_id=eq.${uid}` },
    );
  },

  async markNotificationsRead(_uid, ids) {
    if (!ids.length) return;
    const { error } = await supabase.from("notifications").update({ read: true }).in("id", ids);
    fail(error);
  },

  watchBills(cb, onError) {
    return live(
      "bills",
      async (): Promise<Bill[]> => {
        const { data, error } = await supabase
          .from("bills")
          .select("*")
          .order("bill_date", { ascending: false })
          .order("created_at", { ascending: false });
        fail(error);
        const rows = (data ?? []).map((r) => fromRow<Record<string, unknown>>(r));
        if (!rows.length) return [];
        const { data: links, error: linkError } = await supabase.storage
          .from("bills")
          .createSignedUrls(rows.map((r) => String(r.path)), 60 * 60 * 6);
        fail(linkError);
        const url = new Map((links ?? []).map((l) => [l.path, l.signedUrl]));
        return rows.map((r) => ({
          id: String(r.id),
          url: url.get(String(r.path)) ?? "",
          shop: String(r.shop ?? ""),
          date: String(r.billDate ?? ""),
          total: num(r.total),
          items: (r.items as Bill["items"]) ?? [],
          createdBy: String(r.createdBy ?? ""),
          createdByName: String(r.createdByName ?? ""),
          createdAt: num(r.createdAt),
        }));
      },
      cb,
      { onError },
    );
  },

  async readBill(photo) {
    const image = await blobToBase64(photo);
    const data = await api("/api/bills/read", { image, mediaType: photo.type || "image/jpeg" });
    return (data.details as BillDetails | null) ?? null;
  },

  async addBill(photo, d) {
    const path = `${d.date.slice(0, 7)}/${crypto.randomUUID()}.jpg`;
    const { error } = await supabase.storage.from("bills").upload(path, photo, { contentType: photo.type || "image/jpeg" });
    fail(error);
    const { error: rowError } = await supabase
      .from("bills")
      .insert({ path, shop: d.shop, bill_date: d.date, total: d.total, items: d.items });
    if (rowError) {
      await supabase.storage.from("bills").remove([path]);
      fail(rowError);
    }
  },

  async updateBill(id, d) {
    const { error } = await supabase
      .from("bills")
      .update({ shop: d.shop, bill_date: d.date, total: d.total, items: d.items })
      .eq("id", id);
    fail(error);
  },

  async deleteBill(id) {
    const { data, error } = await supabase.from("bills").delete().eq("id", id).select("path").maybeSingle();
    fail(error);
    if (data?.path) await supabase.storage.from("bills").remove([data.path as string]);
  },

  watchStock(cb) {
    return live(
      "stock_items",
      async () => {
        const { data, error } = await supabase.from("stock_items").select("*").order("name");
        fail(error);
        return (data ?? []).map(stockFromRow);
      },
      cb,
    );
  },

  watchStockMoves(itemId, cb) {
    return live(
      "stock_moves",
      async () => {
        const { data, error } = await supabase
          .from("stock_moves")
          .select("*")
          .eq("item_id", itemId)
          .order("created_at", { ascending: false })
          .limit(100);
        fail(error);
        return (data ?? []).map((r) => {
          const m = fromRow<StockMove>(r);
          return { ...m, change: num(m.change), qtyAfter: num(m.qtyAfter) };
        });
      },
      cb,
      { filter: `item_id=eq.${itemId}` },
    );
  },

  async addStockItem({ name, unit, minQty }) {
    const { data, error } = await supabase
      .from("stock_items")
      .insert({ name: name.trim(), unit, min_qty: minQty, qty: 0, updated_at: Date.now() })
      .select("id")
      .single();
    if (error?.code === "23505") throw Object.assign(new Error("stock-exists"), { code: "stock-exists" });
    fail(error);
    return data!.id as string;
  },

  async updateStockItem(id, patch) {
    const row: Row = { updated_at: Date.now() };
    if (patch.name !== undefined) row.name = patch.name.trim();
    if (patch.unit !== undefined) row.unit = patch.unit;
    if (patch.minQty !== undefined) row.min_qty = patch.minQty;
    const { error } = await supabase.from("stock_items").update(row).eq("id", id);
    if (error?.code === "23505") throw Object.assign(new Error("stock-exists"), { code: "stock-exists" });
    fail(error);
  },

  async changeStock(itemId, change, note) {
    const { error } = await supabase.rpc("stock_change", { p_item: itemId, p_change: change, p_reason: "adjust", p_note: note });
    fail(error);
  },

  watchStockIssue(supplyId, cb) {
    if (!UUID.test(supplyId)) {
      setTimeout(() => cb(null), 0);
      return () => {};
    }
    return live(
      "stock_issues",
      async () => {
        const { data, error } = await supabase.from("stock_issues").select("*").eq("supply_id", supplyId).maybeSingle();
        fail(error);
        return data ? fromRow<StockIssue>(data) : null;
      },
      cb,
      { filter: `supply_id=eq.${supplyId}` },
    );
  },

  async issueSupply(supplyId, lines) {
    const { error } = await supabase.rpc("issue_supply", { p_supply: supplyId, p_lines: lines });
    fail(error);
  },

  watchReturns(cb, onError) {
    return live(
      "stock_returns",
      async () => {
        const { data, error } = await supabase.from("stock_returns").select("*").order("created_at", { ascending: false });
        fail(error);
        return (data ?? []).map((r) => returnFromRow(r));
      },
      cb,
      { onError },
    );
  },

  watchReturn(supplyId, cb) {
    if (!UUID.test(supplyId)) {
      setTimeout(() => cb(null), 0);
      return () => {};
    }
    return live(
      "stock_returns",
      async () => {
        const { data, error } = await supabase.from("stock_returns").select("*").eq("supply_id", supplyId).maybeSingle();
        fail(error);
        return data ? returnFromRow(data) : null;
      },
      cb,
      { filter: `supply_id=eq.${supplyId}` },
    );
  },

  async submitReturn(supplyId, supplyTitle, lines, entry) {
    const { data: cur, error: readError } = await supabase.from("stock_returns").select("history").eq("supply_id", supplyId).maybeSingle();
    fail(readError);
    if (!cur) {
      const { error } = await supabase
        .from("stock_returns")
        .insert({ supply_id: supplyId, supply_title: supplyTitle, lines, status: "pending_supervisor", history: [entry] });
      fail(error);
      return;
    }
    const { error } = await supabase
      .from("stock_returns")
      .update({ lines, status: "pending_supervisor", history: [...(cur.history ?? []), entry], updated_at: Date.now() })
      .eq("supply_id", supplyId);
    fail(error);
  },

  async sendBackReturn(supplyId, entry) {
    const { data: cur, error: readError } = await supabase.from("stock_returns").select("history").eq("supply_id", supplyId).single();
    fail(readError);
    const { error } = await supabase
      .from("stock_returns")
      .update({ status: "returned_to_chef", history: [...(cur?.history ?? []), entry], updated_at: Date.now() })
      .eq("supply_id", supplyId);
    fail(error);
  },

  async approveReturn(supplyId, entry) {
    const { error } = await supabase.rpc("approve_return", { p_supply: supplyId, p_entry: entry });
    fail(error);
  },

  watchOrders(cb, onError) {
    return live(
      "purchase_orders",
      async () => {
        const { data, error } = await supabase
          .from("purchase_orders")
          .select("*")
          .order("created_at", { ascending: false })
          .limit(200);
        fail(error);
        return (data ?? []).map((r) => fromRow<PurchaseOrder>(r));
      },
      cb,
      { onError },
    );
  },

  watchOrder(id, cb) {
    if (!UUID.test(id)) {
      setTimeout(() => cb(null), 0);
      return () => {};
    }
    return live(
      "purchase_orders",
      async () => {
        const { data, error } = await supabase.from("purchase_orders").select("*").eq("id", id).maybeSingle();
        fail(error);
        return data ? fromRow<PurchaseOrder>(data) : null;
      },
      cb,
      { filter: `id=eq.${id}`, onError: () => cb(null) },
    );
  },

  async createOrder(order) {
    const { data, error } = await supabase
      .from("purchase_orders")
      .insert(toRow(order as unknown as Row))
      .select("id")
      .single();
    fail(error);
    return data!.id as string;
  },

  async updateOrder(id, changes, entry) {
    const { data: cur, error: readError } = await supabase.from("purchase_orders").select("history").eq("id", id).single();
    fail(readError);
    const { error } = await supabase
      .from("purchase_orders")
      .update({ ...toRow(changes), history: [...((cur?.history as unknown[]) ?? []), entry] })
      .eq("id", id);
    fail(error);
  },

  async receiveOrder(id, lines, entry) {
    const { error } = await supabase.rpc("receive_order", { p_order: id, p_lines: lines, p_entry: entry });
    fail(error);
  },

  async sendPush(uids, payload) {
    await api("/api/push", { uids, ...payload });
  },

  pushState,

  async enablePush(uid) {
    const state = await pushState();
    if (state === "unsupported") return state;
    const perm = await Notification.requestPermission();
    if (perm !== "granted") return perm as PushState;
    setPushOff(uid, false);
    await registerDevice();
    return "granted";
  },

  async refreshPush(uid) {
    // Everyone who signs in on a device with popups allowed gets them there,
    // unless they turned theirs off on this device.
    if ((await pushState()) === "granted" && !isPushOff(uid)) await registerDevice().catch(() => {});
  },

  async disablePush(uid) {
    setPushOff(uid, true);
    const reg = await navigator.serviceWorker?.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    if (sub) await api("/api/push/unregister", { endpoint: sub.endpoint });
  },

  isPushOff,
};
