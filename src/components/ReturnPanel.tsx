"use client";

import { CheckCircle2, PackagePlus, Send, TriangleAlert, Undo2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/lib/auth";
import { backend } from "@/lib/backend";
import { formatDateTime, qty, unitLabel } from "@/lib/format";
import { useReturn, useStock, useStockIssue } from "@/lib/hooks";
import { errorText, useI18n } from "@/lib/i18n";
import { notifyRoles } from "@/lib/notify";
import { findStock } from "@/lib/stock";
import type { ReturnAction, ReturnEntry, ReturnLine, Role, SupplyList } from "@/lib/types";
import { cn } from "@/lib/utils";

/**
 * Unused ingredients of an approved list going back to the store.
 * The chef writes what was left; the supervisor (or HR) adds it to the store or sends it back.
 */
export function ReturnPanel({ supply }: { supply: SupplyList }) {
  const { profile } = useAuth();
  const { t } = useI18n();
  const ret = useReturn(supply.id);
  const issue = useStockIssue(supply.id);
  const stock = useStock();
  const [editing, setEditing] = useState(false);
  const [amounts, setAmounts] = useState<string[]>([]);
  const [rowErrors, setRowErrors] = useState<boolean[]>([]);
  const [error, setError] = useState("");
  const [backing, setBacking] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  if (!profile) return null;
  if (ret === undefined || issue === undefined || !stock) return <Skeleton className="h-32" />;

  const isChef = profile.role === "chef";
  const canApprove = profile.role === "supervisor" || profile.role === "hr";
  // Store items of this list must leave the store before anything comes back.
  const needsIssue = !issue && supply.items.some((it) => findStock(stock, it.name, it.unit));
  const last = ret?.history[ret.history.length - 1];

  const entry = (action: ReturnAction, text: string): ReturnEntry => ({
    at: Date.now(), uid: profile.uid, name: profile.name, role: profile.role, action, note: text.trim(),
  });
  const tell = (roles: Role[], action: ReturnAction, text: string) =>
    notifyRoles({
      roles, kind: "supply", action, docId: supply.id, docTitle: supply.title,
      byName: profile.name, byRole: profile.role, byUid: profile.uid, note: text.trim(),
    }).catch(() => {});

  function startEditing() {
    // Start from what was written before, if it came back.
    setAmounts(supply.items.map((it) => {
      const l = ret?.lines.find((x) => x.name.trim().toLowerCase() === it.name.trim().toLowerCase() && x.unit === it.unit);
      return l ? String(l.qty) : "";
    }));
    setRowErrors([]);
    setError("");
    setEditing(true);
  }

  async function send() {
    const nums = amounts.map((a) => Number(a.replace(",", ".")) || 0);
    const tooMuch = supply.items.map((it, i) => nums[i] < 0 || nums[i] > it.qty);
    setRowErrors(tooMuch);
    if (tooMuch.some(Boolean)) return setError(t("ret.tooMuch"));
    const lines: ReturnLine[] = supply.items
      .map((it, i) => ({ name: it.name.trim(), unit: it.unit, qty: Math.round(nums[i] * 1000) / 1000 }))
      .filter((l) => l.qty > 0);
    if (!lines.length) return setError(t("ret.noLines"));
    const action: ReturnAction = ret ? "return_resubmit" : "return_submit";
    setBusy(true);
    try {
      await backend.submitReturn(supply.id, supply.title, lines, entry(action, ""));
      await tell(["supervisor"], action, "");
      toast.success(t("ret.sent"));
      setEditing(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    setBusy(true);
    try {
      await backend.approveReturn(supply.id, entry("return_approve", ""));
      await tell(["chef"], "return_approve", "");
      toast.success(t("ret.done"));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function sendBack() {
    if (!backing) return setBacking(true);
    if (!note.trim()) return setError(t("ret.needReason"));
    setBusy(true);
    try {
      await backend.sendBackReturn(supply.id, entry("return_back", note));
      await tell(["chef"], "return_back", note);
      setBacking(false);
      setNote("");
      setError("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const form = (
    <div className="grid gap-3">
      <p className="text-sm text-muted-foreground">{t("ret.help")}</p>
      <ul className="divide-y rounded-xl border">
        {supply.items.map((it, i) => (
          <li key={i} className="flex items-center gap-3 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="font-medium">{it.name}</p>
              <p className="text-xs text-muted-foreground">{t("ret.took", { qty: qty(it.qty, it.unit) })}</p>
            </div>
            <div className="flex items-center gap-2">
              <Input
                type="number" min={0} step="any" inputMode="decimal" className="w-24 text-right"
                aria-label={`${it.name} ${t("ret.left")}`} aria-invalid={rowErrors[i]}
                value={amounts[i] ?? ""}
                onChange={(e) => setAmounts(amounts.map((a, j) => (j === i ? e.target.value : a)))}
              />
              <span className="w-12 text-sm text-muted-foreground">{unitLabel(it.unit)}</span>
            </div>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button variant="accent" size="lg" disabled={busy} onClick={send}>
          <Send /> {ret ? t("ret.resend") : t("ret.send")}
        </Button>
        <Button variant="outline" size="lg" disabled={busy} onClick={() => setEditing(false)}>{t("cancel")}</Button>
      </div>
    </div>
  );

  return (
    <Card className="no-print">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 font-display text-2xl">
          <PackagePlus className="size-5 text-leaf-deep" /> {t("ret.title")}
        </CardTitle>
        <CardDescription>{t("ret.intro")}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {editing ? (
          form
        ) : !ret ? (
          isChef ? (
            <Button variant="accent" size="lg" className="justify-self-start" onClick={startEditing}>
              <PackagePlus /> {t("ret.start")}
            </Button>
          ) : (
            <p className="text-sm text-muted-foreground">{t("ret.none")}</p>
          )
        ) : (
          <>
            <ul className="divide-y rounded-xl border">
              {ret.lines.map((l, i) => (
                <li key={i} className="flex items-center gap-3 px-3 py-2.5">
                  <span className="min-w-0 flex-1 font-medium">{l.name}</span>
                  {ret.status !== "approved" && !findStock(stock, l.name, l.unit) && (
                    <Badge variant="outline" className="border-leaf text-leaf-deep">{t("ret.newItem")}</Badge>
                  )}
                  <span className="tabular-nums">{qty(l.qty, l.unit)}</span>
                </li>
              ))}
            </ul>

            {ret.status === "approved" && last && (
              <p className="flex items-center gap-2 text-sm text-leaf-deep">
                <CheckCircle2 className="size-4" /> {t("ret.done")} · {t("ret.doneBy", { name: last.name, time: formatDateTime(last.at) })}
              </p>
            )}

            {ret.status === "returned_to_chef" && last && (
              <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm">
                <p className="font-medium">{t("detail.whyBack", { name: last.name })}</p>
                <p className="mt-1">{last.note}</p>
              </div>
            )}

            {ret.status === "returned_to_chef" && isChef && (
              <Button variant="accent" size="lg" className="justify-self-start" onClick={startEditing}>
                <Send /> {t("ret.resend")}
              </Button>
            )}

            {ret.status === "pending_supervisor" && !canApprove && (
              <p className="text-sm text-muted-foreground">{t("ret.waiting")}</p>
            )}

            {ret.status === "pending_supervisor" && canApprove && (
              <div className="grid gap-3">
                {needsIssue && (
                  <p className="flex items-start gap-2 rounded-xl border border-amber/60 bg-amber/10 p-3 text-sm">
                    <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-deep" /> {t("ret.issueFirst")}
                  </p>
                )}
                {backing && (
                  <Textarea
                    autoFocus rows={2} placeholder={t("ret.reasonPh")} aria-label={t("ret.reasonPh")}
                    value={note} onChange={(e) => { setNote(e.target.value); setError(""); }}
                  />
                )}
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                <div className="flex flex-wrap gap-2">
                  <Button variant="accent" size="lg" disabled={busy || needsIssue || backing} onClick={approve}>
                    <PackagePlus /> {t("ret.approve")}
                  </Button>
                  <Button variant="outline" size="lg" disabled={busy}
                    className={cn(backing && "border-destructive text-destructive")} onClick={sendBack}>
                    <Undo2 /> {t("ret.sendBack")}
                  </Button>
                  {backing && (
                    <Button variant="ghost" size="lg" disabled={busy} onClick={() => { setBacking(false); setNote(""); setError(""); }}>
                      {t("cancel")}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
