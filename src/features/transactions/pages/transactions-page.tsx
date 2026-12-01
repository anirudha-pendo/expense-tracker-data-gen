import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { AppLayout } from "@/shared/components/app-layout";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAuthContext } from "@/features/auth/hooks/auth-context";
import { useTransactions } from "../hooks/use-transactions";
import { TransactionTable } from "../components/transaction-table";
import { TransactionForm } from "../components/transaction-form";
import { TransactionFiltersBar, type TransactionFilters } from "../components/transaction-filters";
import { DeleteTransactionDialog } from "../components/delete-transaction-dialog";
import { useAttachments } from "../hooks/use-attachments";
import { getAttachmentCounts } from "@/lib/db/repositories/attachments.repo";
import type { TransactionWithCategory } from "../hooks/use-transactions";
import type { TransactionFormValues } from "../schemas/transaction.schema";
import type { Transaction } from "@/types";

// How long the filters must stay unchanged before transactions_searched fires.
const SEARCH_TRACK_DEBOUNCE_MS = 1000;

export function TransactionsPage() {
  const { workspace } = useAuthContext();
  const { transactions, categories, isLoading, addTransaction, editTransaction, removeTransaction } =
    useTransactions(workspace!.id);

  const [showForm, setShowForm] = useState(false);
  const [editingTx, setEditingTx] = useState<TransactionWithCategory | null>(null);
  const [deletingTx, setDeletingTx] = useState<TransactionWithCategory | null>(null);
  const [attachmentCounts, setAttachmentCounts] = useState<Map<string, number>>(new Map());

  // Staged receipts for the add flow (no transaction id yet) and live
  // receipts for the edit flow.
  const addAttachments = useAttachments(workspace!.id, null);
  const editAttachments = useAttachments(workspace!.id, editingTx?.id ?? null);

  // Keyed on a stable string: `transactions` is a fresh array each render,
  // and depending on it directly would re-run this effect forever.
  const transactionIdsKey = transactions.map((t) => t.id).join(",");
  const refreshAttachmentCounts = useCallback(async () => {
    if (!transactionIdsKey) {
      setAttachmentCounts(new Map());
      return;
    }
    setAttachmentCounts(await getAttachmentCounts(transactionIdsKey.split(",")));
  }, [transactionIdsKey]);

  useEffect(() => {
    refreshAttachmentCounts(); // eslint-disable-line react-hooks/set-state-in-effect
  }, [refreshAttachmentCounts]);
  const [filters, setFilters] = useState<TransactionFilters>({
    search: "",
    type: "all",
    categoryId: "",
    month: "",
  });

  const currency = workspace?.currency ?? "USD";
  const locale = workspace?.locale ?? "en-US";

  const filteredTransactions = useMemo(() => {
    return transactions.filter((tx) => {
      if (filters.search && !tx.description.toLowerCase().includes(filters.search.toLowerCase())) return false;
      if (filters.type !== "all" && tx.type !== filters.type) return false;
      if (filters.categoryId && tx.categoryId !== filters.categoryId) return false;
      if (filters.month) {
        const txMonth = tx.date.slice(0, 7);
        if (txMonth !== filters.month) return false;
      }
      return true;
    });
  }, [transactions, filters]);

  // transactions_searched: one event per settled filter combination, once
  // typing stops. Keyed on the filters so a list refresh under the same
  // filters (an add, edit, or delete) doesn't report the search again.
  const lastTrackedFiltersKey = useRef("");
  const resultsCount = filteredTransactions.length;
  const totalTransactions = transactions.length;
  useEffect(() => {
    if (isLoading) return;
    const hasActiveFilters =
      filters.search !== "" || filters.type !== "all" || filters.categoryId !== "" || filters.month !== "";
    const filtersKey = hasActiveFilters ? JSON.stringify(filters) : "";
    const timer = setTimeout(() => {
      if (filtersKey === lastTrackedFiltersKey.current) return;
      lastTrackedFiltersKey.current = filtersKey;
      if (!hasActiveFilters) return;
      pendo?.track("transactions_searched", {
        searchLength: filters.search.length,
        type: filters.type,
        categoryId: filters.categoryId,
        month: filters.month,
        resultsCount,
        totalTransactions,
      });
    }, SEARCH_TRACK_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [filters, isLoading, resultsCount, totalTransactions]);

  async function handleAdd(values: TransactionFormValues) {
    try {
      const created = await addTransaction({ ...values, workspaceId: workspace!.id, notes: values.notes ?? "" });
      await addAttachments.flushStaged(created.id);
      pendo?.track("transaction_created", {
        type: values.type,
        amount: values.amount,
        categoryId: values.categoryId,
        isRecurring: values.isRecurring,
        hasNotes: Boolean(values.notes),
        attachmentCount: addAttachments.totalCount,
      });
      setShowForm(false);
      toast.success("Transaction added");
    } catch {
      toast.error("Failed to add transaction");
    }
  }

  async function handleEdit(values: TransactionFormValues) {
    if (!editingTx) return;
    try {
      const updated: Transaction = {
        ...editingTx,
        ...values,
        notes: values.notes ?? "",
        date: values.date,
      };
      await editTransaction(updated);
      pendo?.track("transaction_updated", {
        type: values.type,
        amount: values.amount,
        categoryId: values.categoryId,
        isRecurring: values.isRecurring,
        hasNotes: Boolean(values.notes),
      });
      setEditingTx(null);
      await refreshAttachmentCounts();
      toast.success("Transaction updated");
    } catch {
      toast.error("Failed to update transaction");
    }
  }

  async function handleDelete() {
    if (!deletingTx) return;
    try {
      await removeTransaction(deletingTx.id);
      pendo?.track("transaction_deleted", {
        transactionType: deletingTx.type,
        amount: deletingTx.amount,
      });
      setDeletingTx(null);
      toast.success("Transaction deleted");
    } catch {
      toast.error("Failed to delete transaction");
    }
  }

  return (
    <AppLayout
      title="Transactions"
      actions={
        <Button onClick={() => setShowForm(true)} size="sm">
          <Plus data-icon="inline-start" />
          Add Transaction
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <TransactionFiltersBar
          filters={filters}
          categories={categories}
          onChange={setFilters}
        />

        <TransactionTable
          transactions={filteredTransactions}
          currency={currency}
          locale={locale}
          isLoading={isLoading}
          attachmentCounts={attachmentCounts}
          onEdit={setEditingTx}
          onDelete={setDeletingTx}
        />
      </div>

      <Dialog
        open={showForm}
        onOpenChange={(o) => {
          if (!o) {
            setShowForm(false);
            addAttachments.reset();
          }
        }}
      >
        <DialogContent className="sm:max-w-md max-h-[90svh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add Transaction</DialogTitle>
          </DialogHeader>
          <TransactionForm
            categories={categories}
            recentTransactions={transactions}
            attachments={addAttachments}
            onSubmit={handleAdd}
            onCancel={() => {
              setShowForm(false);
              addAttachments.reset();
            }}
          />
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!editingTx}
        onOpenChange={(o) => {
          if (!o) {
            setEditingTx(null);
            refreshAttachmentCounts();
          }
        }}
      >
        <DialogContent className="sm:max-w-md max-h-[90svh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Edit Transaction</DialogTitle>
          </DialogHeader>
          {editingTx && (
            <TransactionForm
              categories={categories}
              defaultValues={editingTx}
              attachments={editAttachments}
              onSubmit={handleEdit}
              onCancel={() => setEditingTx(null)}
            />
          )}
        </DialogContent>
      </Dialog>

      <DeleteTransactionDialog
        open={!!deletingTx}
        description={deletingTx?.description ?? ""}
        onConfirm={handleDelete}
        onCancel={() => setDeletingTx(null)}
      />
    </AppLayout>
  );
}
