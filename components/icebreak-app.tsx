"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { usePlaidLink } from "@/lib/use-plaid-link";
import { callBackend } from "@/lib/backend";
import { callPlaid } from "@/lib/plaid";
import { passwordHint } from "@/lib/password";
import { useAuth } from "@/lib/auth-context";
import { createClient } from "@/lib/supabase/client";
import {
  formatMoney,
  parseMoneyToCents,
  splitDeposit,
  validateCategoryPercentages,
  type BudgetCategory,
} from "@/lib/budgeting";

type Section = "overview" | "activity" | "categories" | "goals" | "trends" | "settings";
type Transaction = {
  id: string;
  description: string;
  categoryId: string;
  amountCents: number;
  type: "income" | "expense";
  date: Date;
  pending?: boolean;
  removedCategoryName?: string | null;
};
type Goal = { id: string; name: string; targetCents: number; savedCents: number; due: string };
type BudgetSnapshot = {
  unallocatedCents: number | null;
  bankConnected: boolean;
  categories: BudgetCategory[];
  goals: Goal[];
  monthly: { month: string; income: number; expense: number; count: number; splitIncome: number }[];
  transactions: (Omit<Transaction, "date"> & { date: string })[];
};
type Modal = "transaction" | "goal" | "contribution" | "category" | "connect" | "signin" | "remove" | "notifications" | null;



const initialCategories: BudgetCategory[] = [];

const initialTransactions: Transaction[] = [];

const initialGoals: Goal[] = [];

const navItems: { id: Section; label: string; icon: string }[] = [
  { id: "overview", label: "Overview", icon: "▦" },
  { id: "activity", label: "Activity", icon: "↕" },
  { id: "categories", label: "Categories", icon: "◷" },
  { id: "goals", label: "Savings goals", icon: "◎" },
  { id: "trends", label: "Your trends", icon: "⌁" },
];

const sectionTitles: Record<Section, { title: string; subtitle: string }> = {
  overview: { title: "Your money, in a good place.", subtitle: "A clear view of what came in, what’s planned, and what’s yours to spend." },
  activity: { title: "Every little move.", subtitle: "Keep an eye on the money coming in and going out." },
  categories: { title: "Give every dollar a home.", subtitle: "Your percentages add up to 100% or less. Anything left stays safe to spend." },
  goals: { title: "Little by little adds up.", subtitle: "Make room for the things you’re looking forward to." },
  trends: { title: "Your money has a rhythm.", subtitle: "A simple look at how your spending changes over time." },
  settings: { title: "Your account, your way.", subtitle: "Manage your profile, privacy, and connected accounts." },
};

function dateLabel(date: Date) {
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return "Today";
  if (date.toDateString() === new Date(Date.now() - 86400000).toDateString()) return "Yesterday";
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(date);
}

function Icon({ children, className = "" }: { children: string; className?: string }) {
  return <span aria-hidden="true" className={`icon ${className}`}>{children}</span>;
}

export function IceBreakApp() {
  const { user, configured, signIn, signUp, signOutUser } = useAuth();
  const [section, setSection] = useState<Section>("overview");
  const [categories, setCategories] = useState(initialCategories);
  const [transactions, setTransactions] = useState(initialTransactions);
  const [goals, setGoals] = useState(initialGoals);
  const [balanceKnown, setBalanceKnown] = useState(false);
  const [unallocatedCents, setUnallocatedCents] = useState(0);
  const [modal, setModal] = useState<Modal>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [period, setPeriod] = useState(6);
  const [monthly, setMonthly] = useState<BudgetSnapshot["monthly"]>([]);
  const [toast, setToast] = useState<{ text: string } | null>(null);
  const message = toast?.text;
  function setMessage(text: string) { setToast(text ? { text } : null); }
  const [formError, setFormError] = useState("");
  const [showAllTransactions, setShowAllTransactions] = useState(false);
  const [authMode, setAuthMode] = useState<"signin" | "signup">("signup");
  const [authBusy, setAuthBusy] = useState(false);
  const [selectedGoalId, setSelectedGoalId] = useState("");
  const [hasPlaidItem, setHasPlaidItem] = useState<boolean | null>(null);
  const [bankConnected, setBankConnected] = useState<boolean | null>(null);
  const [editingCategory, setEditingCategory] = useState<BudgetCategory | null>(null);
  const [removal, setRemoval] = useState<{ id: string; name: string; kind: "category" | "goal"; cents: number } | null>(null);
  const refresh = useRef<() => void>(() => {});
  const [expenseDraft, setExpenseDraft] = useState({ amount: "", type: "expense", categoryId: "available" });
  const [addingPaycheck, setAddingPaycheck] = useState(false);
  const [syncingBank, setSyncingBank] = useState(false);
  const [darkMode, setDarkMode] = useState(false);

  useEffect(() => {
    try {
      setDarkMode(window.localStorage.getItem("icebreak-theme") === "dark");
    } catch {
      // Keep the default light theme when browser storage is unavailable.
    }
  }, []);

  function toggleTheme() {
    setDarkMode((current) => {
      const next = !current;
      try {
        window.localStorage.setItem("icebreak-theme", next ? "dark" : "light");
      } catch {
        // The theme still changes for this session when storage is unavailable.
      }
      return next;
    });
  }

  useEffect(() => {
    if (!user) {
      setCategories(initialCategories);
      setTransactions(initialTransactions);
      setGoals(initialGoals);
      setBalanceKnown(true);
      setHasPlaidItem(null);
      setUnallocatedCents(0);
      setBankConnected(false);
      return;
    }

    const supabase = createClient();
    if (!supabase) return;
    let cancelled = false;
    let refreshTimer: number | undefined;

    // The budget snapshot identifies live links; status includes test Items as well.
    void callPlaid<{ connected: boolean }>("status").then(status => {
      if (!cancelled) { setHasPlaidItem(status.connected); refresh.current(); }
    }).catch(() => {
      if (!cancelled) setMessage("Couldn’t check your bank connection. Refresh to retry.");
    });

    let requestNumber = 0;
    const loadBudget = async () => {
      const request = ++requestNumber;
      const { data, error } = await supabase.rpc("budget_snapshot", {}, { get: true });
      if (cancelled || request !== requestNumber) return;
      if (error || !data) {
        setMessage("Couldn’t load your budget. Please try again.");
        return;
      }
      const snapshot: BudgetSnapshot = data;
      setMonthly(snapshot.monthly ?? []);
      setBalanceKnown(snapshot.unallocatedCents != null);
      setUnallocatedCents(snapshot.unallocatedCents ?? 0);
      setBankConnected(snapshot.bankConnected);
      setCategories(snapshot.categories);
      setGoals(snapshot.goals);
      setTransactions(snapshot.transactions.map(t => ({ ...t, date: new Date(t.date) })));
    };
    refresh.current = () => { void loadBudget(); };

    const scheduleRefresh = () => {
      if (refreshTimer) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => { void loadBudget(); }, 120);
    };
    void loadBudget();

    const channel = supabase.channel(`budget-${user.id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "profiles", filter: `id=eq.${user.id}` }, scheduleRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "categories", filter: `user_id=eq.${user.id}` }, scheduleRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "transactions", filter: `user_id=eq.${user.id}` }, scheduleRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "goals", filter: `user_id=eq.${user.id}` }, scheduleRefresh)
      .subscribe();

    return () => {
      cancelled = true;
      refresh.current = () => {};
      if (refreshTimer) window.clearTimeout(refreshTimer);
      void supabase.removeChannel(channel);
    };
  }, [user?.id]);

  const linked = bankConnected === null ? null : bankConnected || hasPlaidItem;
  const plaidHandler = usePlaidLink(modal === "connect" && linked === false, async publicToken => {
    await callPlaid("exchange_public_token", { publicToken });
    setHasPlaidItem(true);
    await syncBankTransactions();
    refresh.current();
  }, setFormError);

  const now = new Date();
  const chartMonths = Array.from({ length: period }, (_, index) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - period + 1 + index, 1));
    const month = date.toISOString().slice(0, 7);
    const totals = monthly.find(row => row.month === month);
    return { month, label: date.toLocaleString("en-US", { month: "short", timeZone: "UTC" }),
      income: totals?.income ?? 0, expense: totals?.expense ?? 0 };
  });
  const chartMax = Math.max(100, ...chartMonths.flatMap(row => [row.income, row.expense]));
  const currentMonth = monthly.find(row => row.month === now.toISOString().slice(0, 7));
  const monthIncome = currentMonth?.income ?? 0;
  const monthSpent = currentMonth?.expense ?? 0;
  const availableCents = unallocatedCents;
  const visibleCategories = user
    ? categories.map((category) => ({ ...category, targetCents: Math.round((currentMonth?.splitIncome ?? 0) * category.targetPercent / 100) }))
    : categories;
  const plannedCents = visibleCategories.reduce((sum, category) => sum + category.targetCents, 0);
  const percentageTotal = categories.reduce((sum, category) => sum + category.targetPercent, 0);
  const activeGoal = goals[0];
  const heroTitle = sectionTitles[section];
  const profileName = (typeof user?.user_metadata?.full_name === "string" ? user.user_metadata.full_name : "") || user?.email?.split("@")[0] || "Account";
  const profileInitials = profileName.split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join("") || "IB";

  const overdrawn = [
    { name: "Safe to Spend", balanceCents: unallocatedCents },
    ...categories,
  ].filter(item => item.balanceCents < 0);
  const budgetAlert = !linked ? "" : overdrawn.map(item =>
    item.name + " is over budget by " + formatMoney(-item.balanceCents) + "."
  ).join(" ");
  const expenseSource = expenseDraft.categoryId === "available"
    ? { name: "Safe to Spend", balanceCents: unallocatedCents }
    : categories.find(item => item.id === expenseDraft.categoryId);
  const draftCents = parseMoneyToCents(expenseDraft.amount);
  const exceedsBalance = expenseDraft.type === "expense" && draftCents !== null
    && expenseSource && draftCents > expenseSource.balanceCents;

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 5000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  function openModal(next: Modal) {
    if (next === "transaction") setExpenseDraft({ amount: "", type: "expense", categoryId: "available" });
    setEditingCategory(null);
    setRemoval(null);
    setFormError("");
    setModal(next);
  }

  async function handleTransaction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const amountCents = parseMoneyToCents(String(form.get("amount") ?? ""));
    const type = String(form.get("type")) as "income" | "expense";
    const categoryId = String(form.get("categoryId") ?? "available");
    const description = String(form.get("description") ?? "").trim();
    if (!amountCents) {
      setFormError("Enter an amount greater than zero with up to two decimal places.");
      return;
    }
    await saveTransaction(amountCents, description, type, categoryId);
  }

  async function addDemoPaycheck() {
    setAddingPaycheck(true);
    try {
      await saveTransaction(71000, "Demo paycheck", "income", "available", true);
    } finally {
      setAddingPaycheck(false);
    }
  }

  async function saveTransaction(amountCents: number, description: string, type: "income" | "expense", categoryId: string, demoPaycheck = false) {
    const directSavings = type === "income" && categoryId !== "available";
    const confirmedMessage = demoPaycheck ? "$710 demo paycheck added and split by your category plan." : directSavings ? "Deposit added to savings." : type === "income" ? "Deposit split across your categories." : "Transaction added to your budget.";

    if (user) {
      try {
        await callBackend("createTransaction", { amountCents, description, type: directSavings ? "savings" : type, categoryId });
        refresh.current();
        setModal(null);
        setMessage(confirmedMessage);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not save this transaction.";
        if (demoPaycheck) setMessage(message);
        else setFormError(message);
      }
      return;
    }

    if (directSavings) {
      setCategories(current => current.map(category => category.id === categoryId
        ? { ...category, balanceCents: category.balanceCents + amountCents } : category));
    } else if (type === "income") {
      const result = splitDeposit(amountCents, categories);
      setCategories((current) => current.map((category) => {
        const allocation = result.allocations.find((item) => item.categoryId === category.id);
        return allocation ? { ...category, balanceCents: category.balanceCents + allocation.amountCents } : category;
      }));
      setUnallocatedCents((current) => current + result.unallocatedCents);
    } else if (categoryId === "available") {
      setUnallocatedCents((current) => current - amountCents);
    } else {
      const selected = categories.find((category) => category.id === categoryId);
      if (!selected) {
        setFormError("Choose a category for this expense.");
        return;
      }
      setCategories((current) => current.map((category) => category.id === categoryId
        ? { ...category, spentCents: category.spentCents + amountCents, balanceCents: category.balanceCents - amountCents }
        : category));
    }

    setTransactions((current) => [{
      id: crypto.randomUUID(),
      description: description || (type === "income" ? "Income" : "Expense"),
      categoryId,
      amountCents,
      type,
      date: new Date(),
    }, ...current]);
    setModal(null);
    setMessage(confirmedMessage);
  }

  async function handleGoal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    const targetCents = parseMoneyToCents(String(form.get("target") ?? ""));
    if (!name || !targetCents) {
      setFormError("Enter a goal name and a target amount greater than zero.");
      return;
    }
    const date = String(form.get("due") ?? "").trim();
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < new Date().toISOString().slice(0, 10))) {
      setFormError("Choose today or a later date (UTC).");
      return;
    }
    if (user) {
      try {
        await callBackend("createGoal", { name, targetCents, due: date });
        refresh.current();
        setModal(null);
        setMessage("Your savings goal is ready.");
      } catch (error) {
        setFormError(error instanceof Error ? error.message : "Could not create this goal.");
      }
      return;
    }
    setGoals((current) => [...current, { id: crypto.randomUUID(), name, targetCents, savedCents: 0, due: date || "No date" }]);
    setModal(null);
    setMessage("Your savings goal is ready.");
  }

  async function handleContribution(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const amountCents = parseMoneyToCents(String(new FormData(event.currentTarget).get("amount") ?? ""));
    if (!amountCents) {
      setFormError("Enter a contribution greater than zero.");
      return;
    }
    const goal = goals.find((item) => item.id === selectedGoalId);
    if (!goal) {
      setFormError("Choose a savings goal first.");
      return;
    }
    if (user) {
      try {
        await callBackend("contributeToGoal", { goalId: goal.id, amountCents });
        refresh.current();
        setModal(null);
        setMessage("Your goal moved a little closer.");
      } catch (error) {
        setFormError(error instanceof Error ? error.message : "Could not add that contribution.");
      }
      return;
    }
    if (amountCents > unallocatedCents) {
      setFormError("That is more than your Safe to Spend balance.");
      return;
    }
    setUnallocatedCents((current) => current - amountCents);
    setGoals((current) => current.map((item) => item.id === goal.id ? { ...item, savedCents: item.savedCents + amountCents } : item));
    setModal(null);
    setMessage("Your goal moved a little closer.");
  }

  async function handleCategory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    const targetPercent = Number(form.get("percentage"));
    const kind = String(form.get("kind")) as BudgetCategory["kind"];
    if (!name || !validateCategoryPercentages(categories, editingCategory?.id ?? null, targetPercent)) {
      setFormError("Use a name and a percentage that keeps your total at 100% or less.");
      return;
    }
    if (user) {
      try {
        if (editingCategory) {
          await callBackend("updateCategory", { id: editingCategory.id, name, targetPercent, kind });
        } else {
          await callBackend("createCategory", { name, targetPercent, kind });
        }
        refresh.current();
        setModal(null);
        setMessage(editingCategory ? "Category updated." : "Category added.");
      } catch (error) {
        setFormError(error instanceof Error ? error.message : "Could not add this category.");
      }
      return;
    }
    if (editingCategory) {
      setCategories(current => current.map(c => c.id === editingCategory.id ? { ...c, name, targetPercent, kind } : c));
      setModal(null);
      return;
    }
    const id = crypto.randomUUID();
    const colors = ["#537f72", "#d89954", "#7397a0", "#9d8bbc", "#d17f78"];
    const color = colors[categories.length % colors.length];
    setCategories((current) => [...current, {
      id, name, icon: "◦", color, targetPercent,
      targetCents: Math.round(plannedCents * targetPercent / Math.max(percentageTotal, 1)),
      spentCents: 0, balanceCents: 0, kind,
    }]);
    setModal(null);
    setMessage("Category added. Your percentage total is still within 100%.");
  }

  async function removeItem() {
    if (!removal) return;
    try {
      if (user) {
        await callBackend("removeBudgetItem", { id: removal.id, kind: removal.kind });
        refresh.current();
      } else {
        if (removal.kind === "category") {
          setCategories(current => current.filter(c => c.id !== removal.id));
          setTransactions(current => current.map(t => t.categoryId === removal.id
            ? { ...t, categoryId: "available", removedCategoryName: removal.name } : t));
        } else {
          setGoals(current => current.filter(g => g.id !== removal.id));
        }
        setUnallocatedCents(current => current + removal.cents);
      }
      setModal(null);
      setMessage(removal.name + " removed.");
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Could not remove this item.");
    }
  }

  async function handleAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setAuthBusy(true);
    setFormError("");
    try {
      if (authMode === "signup") {
        const confirmationRequired = await signUp(String(form.get("name") ?? ""), String(form.get("email") ?? ""), String(form.get("password") ?? ""));
        setMessage(confirmationRequired ? "Your account is ready. Check your inbox for the verification email." : "Your account is ready.");
      } else {
        await signIn(String(form.get("email") ?? ""), String(form.get("password") ?? ""));
        setMessage("Welcome back.");
      }
      setModal(null);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      const message = error instanceof Error ? error.message : "Could not sign in.";
      setFormError(code === "invalid_credentials" || code === "invalid_login_credentials" ? "Email or password is incorrect." : message);
    } finally {
      setAuthBusy(false);
    }
  }

  async function syncBankTransactions() {
    setSyncingBank(true);
    setFormError("");
    try {
      const result = await callPlaid<{ imported: number }>("sync_transactions");
      setModal(null);
      refresh.current();
      setMessage(`Bank activity synced. ${result.imported} new transactions imported.`);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Could not sync bank activity.");
    } finally {
      setSyncingBank(false);
    }
  }

  function chooseSection(next: Section) {
    setSection(next);
    setMobileNavOpen(false);
  }

  const recent = showAllTransactions ? transactions : transactions.slice(0, 5);

  return (
    <div className="app-shell" data-theme={darkMode ? "dark" : "light"}>
      {mobileNavOpen && <button className="mobile-scrim" aria-label="Close menu" onClick={() => setMobileNavOpen(false)} />}
      <aside className={`sidebar ${mobileNavOpen ? "sidebar-open" : ""}`}>
        <a className="brand" href="#overview" onClick={() => chooseSection("overview")}>
          <span className="brand-mark"><span>i</span></span>
          <span className="brand-name">IcebreaK<span className="brand-period">.</span></span>
        </a>
        <div className="workspace-label">YOUR SPACE</div>
        <nav className="side-nav" aria-label="Main navigation">
          {navItems.map((item) => (
            <button key={item.id} className={`nav-item ${section === item.id ? "nav-item-active" : ""}`} onClick={() => chooseSection(item.id)} aria-current={section === item.id ? "page" : undefined}>
              <Icon>{item.icon}</Icon><span>{item.label}</span>{item.id === "activity" && linked && <span className="nav-count">{transactions.length}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="sidebar-tip">
            <span className="tip-icon">✦</span>
            <p><strong>Small steps count.</strong><br />Every plan can flex with you.</p>
          </div>
          <button className={`nav-item ${section === "settings" ? "nav-item-active" : ""}`} onClick={() => chooseSection("settings")}>
            <Icon>⚙</Icon><span>Settings</span>
          </button>
          <div className="profile-row">
            <div className="avatar">{profileInitials}</div>
            <div className="profile-copy"><strong>{profileName}</strong><span>{user ? "Your account" : "Workspace"}</span></div>
            <button className="topbar-signin" style={{ marginLeft: "auto", whiteSpace: "nowrap" }} aria-label={user ? "Sign out" : "Account menu"} onClick={() => user ? void signOutUser() : chooseSection("settings")}>{user ? "Sign out" : "Settings"}</button>
          </div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <button className="mobile-menu" aria-label="Open menu" onClick={() => setMobileNavOpen(true)}>☰</button>
          <div className="breadcrumb"><span>My space</span><span className="breadcrumb-divider">/</span><strong>{navItems.find((item) => item.id === section)?.label ?? "Settings"}</strong></div>
          <div className="topbar-actions">
            <button className="theme-toggle" type="button" onClick={toggleTheme} aria-label={`Switch to ${darkMode ? "light" : "dark"} mode`} aria-pressed={darkMode} title={`Switch to ${darkMode ? "light" : "dark"} mode`}><span aria-hidden="true">{darkMode ? "☀" : "☾"}</span><span className="theme-toggle-label">{darkMode ? "Light" : "Dark"}</span></button>
            <button className="icon-button" aria-label="Notifications" title="Notifications" aria-haspopup="dialog" onClick={() => openModal("notifications")}>
              <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 8a6 6 0 0 0-12 0c0 7-3 8-3 9h18c0-1-3-2-3-9ZM10 20a2 2 0 0 0 4 0" />
              </svg>
              {budgetAlert && <span className="notification-dot" />}
            </button>
            {user
              ? <button className="topbar-signin" onClick={() => void signOutUser()}>Sign out <span>↗</span></button>
              : <button className="topbar-signin" onClick={() => { setAuthMode("signup"); openModal("signin"); }}>Sign in <span>↗</span></button>}
          </div>
        </header>

        <div className="page-content">
          <div className="page-heading">
            <div>
              <div className="eyebrow">{new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(new Date()).toUpperCase()} <span className="eyebrow-leaf">✳</span></div>
              <h1>{heroTitle.title}</h1>
              <p>{heroTitle.subtitle}</p>
            </div>
            {section === "overview" && <button className="connect-button" disabled={addingPaycheck} onClick={() => void addDemoPaycheck()}>{addingPaycheck ? "Adding paycheck…" : "Demo paycheck (+$710)"}</button>}
            {linked !== null && <button className="connect-button" onClick={() => openModal("connect")}>
              {linked ? "Sync bank" : "＋ Connect bank"}
            </button>}
          </div>

          {budgetAlert && <p role="alert" className="form-error">{budgetAlert}</p>}

          {section === "overview" && !linked && (
            <section className="panel full-panel" aria-live="polite">
              <h2>{linked === null ? "Checking your bank connection…" : "Connect your bank to view details"}</h2>
              {linked === false && <p>Your balances and recent activity will appear here after you connect a bank account.</p>}
            </section>
          )}
          {section === "overview" && linked && (
            <>
              <section className="overview-grid">
                <article className="safe-card">
                  <div className="safe-card-top"><span className="safe-label">SAFE TO SPEND</span><span className="safe-badge"><span>✦</span> {!balanceKnown ? "Balance unavailable" : availableCents < 0 ? "Over budget" : "Looking good"}</span></div>
                  <div className="safe-amount">{balanceKnown ? formatMoney(availableCents) : "—"}</div>
                  <p className="safe-explainer">{balanceKnown ? "Checking funds left after category balances and savings goals, including manual budget entries." : "Sync a USD checking account to see your available funds."}</p>
                  <div className="safe-decoration safe-decoration-one" /><div className="safe-decoration safe-decoration-two" />
                </article>

                <article className="metric-card income-card">
                  <div className="metric-heading"><span className="metric-icon income-icon">↙</span><span className="metric-period">THIS MONTH <span>⌄</span></span></div>
                  <span className="metric-title">Money in</span><strong>{formatMoney(monthIncome)}</strong>
                  <div className="metric-change positive"><span>↗</span> From deposits & income</div>
                  <div className="sparkline sparkline-green"><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /></div>
                </article>

                <article className="metric-card spending-card">
                  <div className="metric-heading"><span className="metric-icon spending-icon">↗</span><span className="metric-period">THIS MONTH <span>⌄</span></span></div>
                  <span className="metric-title">Money out</span><strong>{formatMoney(monthSpent)}</strong>
                  <div className="metric-change muted"><span>◷</span> Across {visibleCategories.length} categories</div>
                  <div className="sparkline sparkline-amber"><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /></div>
                </article>
              </section>

              <section className="content-grid">
                <article className="panel category-panel">
                  <div className="panel-heading"><div><h2>Your categories</h2><p>Here’s how your plan is holding up.</p></div><button className="text-link" onClick={() => chooseSection("categories")}>See all <span>↗</span></button></div>
                  <div className="category-list">
                    {visibleCategories.slice(0, 5).map((category) => {
                      const progress = category.targetCents > 0 ? Math.min(100, Math.round(category.spentCents / category.targetCents * 100)) : 0;
                      return <div className="category-row" key={category.id}>
                        <div className="category-symbol" style={{ color: category.color, backgroundColor: `${category.color}18` }}>{category.icon}</div>
                        <div className="category-main"><div className="category-title-row"><strong>{category.name}</strong><span>{category.targetPercent}% <span className="target-word">of income</span></span></div>
                          {category.description && <small>{category.description}</small>}
                          <div className="category-bar"><span style={{ width: `${progress}%`, background: category.color }} /></div>
                          <div className="category-meta"><span>{formatMoney(category.spentCents)} spent</span><span>{formatMoney(category.balanceCents)} left</span></div>
                        </div>
                      </div>;
                    })}
                  </div>
                  <button className="add-inline" onClick={() => openModal("category")}><span>＋</span> Add a category</button>
                </article>

                <article className="panel activity-panel">
                  <div className="panel-heading"><div><h2>Recent activity</h2><p>The latest from your budget.</p></div><button className="text-link" onClick={() => chooseSection("activity")}>View all <span>↗</span></button></div>
                  <TransactionList transactions={transactions.slice(0, 4)} categories={visibleCategories} />
                  <button className="add-transaction-link" onClick={() => openModal("transaction")}><span>＋</span> Add a transaction</button>
                </article>
              </section>

              <section className="lower-grid">
                <article className="panel goals-panel">
                  <div className="panel-heading"><div><h2>Dreams in progress</h2><p>A little closer, every day.</p></div><button className="text-link" onClick={() => chooseSection("goals")}>All goals <span>↗</span></button></div>
                  {activeGoal && <div className="featured-goal">
                    <div className="goal-art"><span>✳</span><i>✦</i></div>
                    <div className="goal-content"><div className="goal-name-row"><strong>{activeGoal.name}</strong><span>{activeGoal.due}</span></div>
                      <div className="goal-progress"><span style={{ width: `${Math.min(100, activeGoal.savedCents / activeGoal.targetCents * 100)}%` }} /></div>
                      <div className="goal-amount-row"><span><strong>{formatMoney(activeGoal.savedCents)}</strong> saved</span><span>of {formatMoney(activeGoal.targetCents)}</span></div>
                    </div>
                  </div>}
                  <button className="add-inline" onClick={() => openModal("goal")}><span>＋</span> Start a savings goal</button>
                </article>
                <article className="panel plan-panel">
                  <div className="panel-heading"><div><h2>Your split plan</h2><p>How each new deposit gets shared.</p></div><button className="edit-plan-button" onClick={() => chooseSection("categories")}>Edit plan <span>↗</span></button></div>
                  <div className="plan-total"><span>Monthly plan</span><strong>{percentageTotal}% <span>allocated</span></strong></div>
                  <div className="split-stacked-bar">{visibleCategories.filter((category) => category.targetPercent > 0).map((category) => <span key={category.id} style={{ width: `${category.targetPercent}%`, background: category.color }} title={`${category.name}: ${category.targetPercent}%`} />)}</div>
                  <div className="plan-legend">{visibleCategories.slice(0, 4).map((category) => <span key={category.id}><i style={{ background: category.color }} />{category.name}</span>)}</div>
                  <div className="plan-note"><span>✦</span> The remaining {100 - percentageTotal}% stays available for the unexpected.</div>
                </article>
              </section>
            </>
          )}

          {section === "activity" && <section className="panel full-panel"><div className="panel-heading"><div><h2>All activity</h2><p>Income and expenses for this month.</p></div><button className="primary-button small-primary" onClick={() => openModal("transaction")}>＋ Add transaction</button></div>
            <div className="activity-summary" style={{ flexWrap: "wrap" }}><span><small>Money in</small><strong>{formatMoney(monthIncome)}</strong></span><span><small>Money out</small><strong>{formatMoney(monthSpent)}</strong></span><span><small>Net</small><strong>{formatMoney(monthIncome - monthSpent)}</strong></span><span><small>Transactions</small><strong>{currentMonth?.count ?? 0}</strong></span></div>
            <div className="activity-table"><div className="table-header"><span>TRANSACTION</span><span>CATEGORY</span><span>DATE</span><span>AMOUNT</span></div>{recent.map((transaction) => <TransactionTableRow key={transaction.id} transaction={transaction} categories={visibleCategories} />)}</div>
            {transactions.length > 5 && <button className="add-inline centered" onClick={() => setShowAllTransactions(!showAllTransactions)}>{showAllTransactions ? "Show fewer" : "Show all transactions"}</button>}
          </section>}

          {section === "categories" && <section className="panel full-panel"><div className="panel-heading"><div><h2>Category plan</h2><p>{percentageTotal}% of deposits allocated · {100 - percentageTotal}% left flexible</p></div><button className="primary-button small-primary" onClick={() => openModal("category")}>＋ Add category</button></div>
            <div className="category-total-strip"><span>Combined percentage</span><strong className={percentageTotal > 100 ? "danger-text" : ""}>{percentageTotal}% <small>/ 100%</small></strong><div className="category-total-track"><span style={{ width: `${Math.min(percentageTotal, 100)}%` }} /></div></div>
            <div className="category-total-strip"><strong>Safe to Spend</strong><strong>{balanceKnown ? formatMoney(unallocatedCents) : "Balance unavailable"}</strong><span>{Number((100 - percentageTotal).toFixed(2))}% of each split deposit goes here.</span></div>
            <div className="all-category-list">{visibleCategories.map((category) => <div className="all-category-row" key={category.id}><div className="category-symbol" style={{ color: category.color, backgroundColor: `${category.color}18` }}>{category.icon}</div><div className="all-category-name"><strong>{category.name}</strong><span>{category.description || (category.kind === "savings" ? "Savings envelope" : "Spending category")}</span></div><div className="all-category-percent">{category.targetPercent}%<small> of each deposit</small></div><div className="all-category-balance"><strong>{formatMoney(category.balanceCents)}</strong><small>remaining</small></div>
              <div className="budget-item-actions">
                <button className="text-link" onClick={() => { openModal("category"); setEditingCategory(category); }}>Edit</button>
                <button className="text-link" onClick={() => { openModal("remove"); setRemoval({ id: category.id, name: category.name, kind: "category", cents: category.balanceCents }); }}>Remove</button>
              </div></div>)}</div>
            <div className="footnote-box"><span>✦</span> We split deposits to the cent. If your categories use less than 100%, the rest stays in Safe to Spend.</div>
          </section>}

          {section === "goals" && <section className="goals-page"><div className="goals-page-heading"><div><span className="eyebrow">MAKE ROOM FOR WHAT MATTERS</span><h2>Your savings goals</h2></div><button className="primary-button" onClick={() => openModal("goal")}>＋ New goal</button></div><div className="goals-card-grid">{goals.map((goal, index) => <article className="goal-card" key={goal.id}><div className={`goal-card-art goal-card-art-${index % 3}`}><span>{index % 2 === 0 ? "✳" : "✦"}</span><i>✧</i></div><div className="goal-card-body"><span className="goal-due">TARGET · {goal.due}</span><h3>{goal.name}</h3><div className="goal-card-amount"><strong>{formatMoney(goal.savedCents)}</strong><span>of {formatMoney(goal.targetCents)}</span></div><div className="goal-progress goal-progress-large"><span style={{ width: `${Math.min(100, goal.savedCents / goal.targetCents * 100)}%` }} /></div><div className="goal-card-foot"><span>{Math.round(goal.savedCents / goal.targetCents * 100)}% there</span><button onClick={() => { setSelectedGoalId(goal.id); openModal("contribution"); }}>Add money <span>↗</span></button>
              <button onClick={() => { openModal("remove"); setRemoval({ id: goal.id, name: goal.name, kind: "goal", cents: goal.savedCents }); }}>Remove</button></div></div></article>)}<button className="new-goal-card" onClick={() => openModal("goal")}><span className="new-goal-plus">＋</span><strong>What are you saving for?</strong><small>Start with a little idea.</small></button></div></section>}

          {section === "trends" && <section className="trends-grid"><article className="panel chart-panel"><div className="panel-heading"><div><h2>Spending over time</h2><p>Monthly totals from your recent activity.</p></div><select aria-label="Trend period" className="period-select" value={period} onChange={event => setPeriod(Number(event.target.value))}>{[1, 3, 6].map(n => <option key={n} value={n}>{n === 1 ? "This month" : `Last ${n} months`}</option>)}</select></div><div className="chart-legend"><span><i className="legend-spend" /> Spending</span><span><i className="legend-income" /> Income</span></div><div className="bar-chart"><div className="chart-axis">{[4,3,2,1,0].map(tick => <span key={tick}>{formatMoney(Math.round(chartMax * tick / 4))}</span>)}</div><div className="chart-plot"><div className="chart-grid-lines"><i /><i /><i /><i /><i /></div>{chartMonths.map(item => <div className="chart-month" key={item.month} title={`${item.month}: spending ${formatMoney(item.expense)}, income ${formatMoney(item.income)}`}><div className="chart-bars"><i style={{height:`${100 * item.expense / chartMax}%`}}/><i style={{height:`${100 * item.income / chartMax}%`}}/></div><span>{item.label}</span></div>)}</div></div><div className="chart-callout"><span>✦</span><div><strong>This month</strong><p>You’ve spent {formatMoney(monthSpent)} so far.</p></div></div></article><article className="panel insight-panel"><div className="insight-spark">✦</div><span className="eyebrow">A LITTLE INSIGHT</span><h2>Your plan has a nice bit of breathing room.</h2><p>You’ve set aside {percentageTotal}% of your deposits. Keeping a portion flexible can help with the little surprises student life brings.</p><button className="text-link" onClick={() => chooseSection("categories")}>Review your plan <span>↗</span></button></article></section>}

          {section === "settings" && <section className="settings-grid">
            <article className="panel settings-panel"><div className="panel-heading"><div><h2>Profile</h2><p>Basic account details.</p></div></div><div className="settings-profile"><div className="avatar avatar-large">{profileInitials}</div><div><strong>{profileName}</strong><span>{user ? "Account" : "Guest"}</span></div></div><div className="settings-field"><span>Email</span><strong>{user?.email || "Sign in to add your email"}</strong></div><div className="settings-field"><span>Currency</span><strong>USD · US Dollar</strong></div>
              <button disabled={linked === null} className="primary-button settings-connect" onClick={() => openModal("connect")}>{linked === null ? "Checking bank connection…" : linked ? "Bank connected · sync" : "Connect a bank"} <span>↗</span></button>
            </article>
            <article className="panel settings-panel"><div className="panel-heading"><div><h2>Privacy & security</h2><p>Your financial data belongs to you.</p></div></div><div className="security-row"><span className="security-check">✓</span><div><strong>Private by default</strong><small>Only your account can read its budget; budget changes are validated by database functions and row-level security.</small></div></div><div className="security-row"><span className="security-check">✓</span><div><strong>Bank details stay protected</strong><small>Plaid access tokens are server-side only and cannot be read by the client.</small></div></div><div className="security-row"><span className="security-check">✓</span><div><strong>30-minute idle sign-out</strong><small>You will be signed out after 30 minutes without activity.</small></div></div><button className="primary-button settings-connect" onClick={() => user ? void signOutUser() : (setAuthMode("signup"), openModal("signin"))}>{user ? "Sign out" : "Create your account"} <span>↗</span></button></article>
          </section>}

          <footer className="footer-note"><span>Made for the in-between moments.</span><span>IcebreaK <i>·</i> Your money, your pace.</span></footer>
        </div>
      </main>

      {message && <div role="status" className="toast"><span>✓</span>{message}<button onClick={() => setMessage("")} aria-label="Dismiss">×</button></div>}
      {modal && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setModal(null); }}><section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="modal-title"><button className="modal-close" onClick={() => setModal(null)} aria-label="Close dialog">×</button>
        {modal === "remove" && removal && <>
          <h2 id="modal-title">Remove {removal.name}?</h2>
          <p>The balance of {formatMoney(removal.cents)} will move to Safe to Spend. Your transaction history will be kept.</p>
          {formError && <p role="alert" className="form-error">{formError}</p>}
          <button className="primary-button modal-submit" onClick={removeItem}>Remove {removal.kind}</button>
          <button className="text-link" onClick={() => setModal(null)}>Cancel</button>
        </>}
        {modal === "notifications" && <>
          <h2 id="modal-title">Notifications</h2>
          {budgetAlert ? <ul>{overdrawn.map(item => <li key={item.name}>{item.name} is over budget by {formatMoney(-item.balanceCents)}.</li>)}</ul> : <p>You’re all caught up.</p>}
        </>}
        {modal === "transaction" && <><span className="modal-kicker">BUDGET UPDATE</span><h2 id="modal-title">Add a transaction</h2><p className="modal-description">Keep your plan up to date, one step at a time.</p><form onChange={() => setFormError("")} onSubmit={handleTransaction} className="modal-form"><label>Description (optional)<input name="description" autoFocus placeholder="e.g. Coffee with a friend" maxLength={80} /></label><div className="form-row"><label>Amount<input name="amount" inputMode="decimal" value={expenseDraft.amount} onChange={e => setExpenseDraft({ ...expenseDraft, amount: e.target.value })} placeholder="0.00" required /></label><label>Type<select name="type" value={expenseDraft.type} onChange={e => setExpenseDraft({ ...expenseDraft, type: e.target.value, categoryId: "available" })}><option value="expense">Expense</option><option value="income">Income / deposit</option></select></label></div><label>{expenseDraft.type === "income" ? "Deposit destination" : "Pay from"}<select name="categoryId" value={expenseDraft.categoryId} onChange={e => setExpenseDraft({ ...expenseDraft, categoryId: e.target.value })}><option value="available">{expenseDraft.type === "income" ? "Split by category plan" : "Safe to Spend"}</option>{categories.filter(category => expenseDraft.type !== "income" || category.kind === "savings").map((category)=><option key={category.id} value={category.id}>{category.name}</option>)}</select></label>{!formError && exceedsBalance && <p className="form-helper">After saving, the balance for {expenseSource.name} will be {formatMoney(expenseSource.balanceCents - draftCents)}.</p>}{formError && <p role="alert" className="form-error">{formError}</p>}<button className="primary-button modal-submit" type="submit">Save transaction <span>↗</span></button></form></>}
        {modal === "goal" && <><span className="modal-kicker">A THING TO LOOK FORWARD TO</span><h2 id="modal-title">Start a savings goal</h2><p className="modal-description">Give your next big thing a name and a number.</p><form onSubmit={handleGoal} className="modal-form"><label>Goal name<input name="name" autoFocus placeholder="e.g. New laptop" maxLength={50} required /></label><div className="form-row"><label>Target amount<input name="target" inputMode="decimal" placeholder="0.00" required /></label><label>Target date <span className="optional-label">optional</span><input name="due" type="date" min={new Date().toISOString().slice(0, 10)} max="9999-12-31" /></label></div>{formError && <p className="form-error">{formError}</p>}<button className="primary-button modal-submit" type="submit">Create goal <span>↗</span></button></form></>}
        {modal === "category" && <><span className="modal-kicker">MAKE YOUR PLAN YOURS</span><h2 id="modal-title">{editingCategory ? "Edit category" : "Add a category"}</h2><p className="modal-description">Choose a slice of each deposit for this part of your life.</p><form onSubmit={handleCategory} className="modal-form"><label>Category name<input name="name" defaultValue={editingCategory?.name} autoFocus placeholder="e.g. Textbooks" maxLength={40} required /></label><div className="form-row"><label>Percentage of income<input name="percentage" type="number" min="0" max="100" step="0.01" defaultValue={editingCategory?.targetPercent} placeholder="10" required /></label><label>Kind<select name="kind" defaultValue={editingCategory?.kind}><option value="spending">Spending</option><option value="savings">Savings</option></select></label></div><p className="form-helper">Currently allocated: {percentageTotal}% of 100%.</p>{formError && <p className="form-error">{formError}</p>}<button className="primary-button modal-submit" type="submit">{editingCategory ? "Save category" : "Add category"} <span>↗</span></button></form></>}
        {modal === "contribution" && <><span className="modal-kicker">SMALL STEPS ADD UP</span><h2 id="modal-title">Add to your goal</h2><p className="modal-description">Move money from your savings category or Safe to Spend into this goal.</p><form onSubmit={handleContribution} className="modal-form"><label>Contribution amount<input name="amount" inputMode="decimal" placeholder="0.00" autoFocus required /></label>{formError && <p className="form-error">{formError}</p>}<button className="primary-button modal-submit" type="submit">Add contribution <span>↗</span></button></form></>}
        {modal === "connect" && <><div className="modal-icon-art">↗</div><span className="modal-kicker">SECURE BANK CONNECTION</span><h2 id="modal-title">{linked ? "Your bank is connected." : "See your whole picture."}</h2><p className="modal-description">Plaid Link keeps your bank credentials between you and your financial institution. IceBreak receives a token on the server and never exposes it to this browser.</p>{user ? <><div className="connection-steps"><span><i>1</i> {linked ? "Your Plaid connection is active" : "Sign in to your bank through Plaid"}</span><span><i>2</i> Review and approve Transactions access</span><span><i>3</i> IceBreak imports recent activity</span></div>{formError && <p className="form-error">{formError}</p>}{linked ? <button className="primary-button modal-submit" onClick={() => void syncBankTransactions()} disabled={syncingBank}>{syncingBank ? "Syncing…" : "Sync transactions now"} <span>↗</span></button> : <button className="primary-button modal-submit" disabled={plaidHandler.busy} onClick={() => { setFormError(""); void plaidHandler.open(); }}>{plaidHandler.busy ? "Opening Plaid Link…" : "Open secure Plaid Link"} <span>↗</span></button>}</> : <><div className="connection-steps"><span><i>1</i> Create an account</span><span><i>2</i> Choose your financial institution</span><span><i>3</i> Connect with Plaid Link</span></div><button className="primary-button modal-submit" onClick={() => { setAuthMode("signup"); openModal("signin"); }}>Create account <span>↗</span></button></>}</>}
        {modal === "signin" && <><div className="modal-icon-art">✳</div><span className="modal-kicker">YOUR MONEY, YOUR PACE</span><h2 id="modal-title">{authMode === "signup" ? "Make this space yours." : "Welcome back."}</h2>{configured ? <><p className="modal-description">Your account keeps your own budget and transactions private. Sessions sign out after 30 minutes without activity.</p><form onSubmit={handleAuth} className="modal-form">{authMode === "signup" && <label>Your name<input name="name" autoFocus placeholder="e.g. Alex Rivera" maxLength={80} required /></label>}<label>Email<input name="email" type="email" autoFocus={authMode === "signin"} autoComplete="email" required /></label><label>Password<input name="password" type="password" minLength={authMode === "signup" ? 8 : undefined} aria-describedby={authMode === "signup" ? "password-rules" : undefined} autoComplete={authMode === "signup" ? "new-password" : "current-password"} required /></label>{authMode === "signup" && <small id="password-rules">{passwordHint}</small>}{formError && <p className="form-error">{formError}</p>}<button className="primary-button modal-submit" type="submit" disabled={authBusy}>{authBusy ? "Please wait…" : authMode === "signup" ? "Create account" : "Sign in"} <span>↗</span></button></form><button className="text-link" onClick={() => { setAuthMode(authMode === "signup" ? "signin" : "signup"); setFormError(""); }}>{authMode === "signup" ? "Already have an account? Sign in" : "New to IceBreak? Create an account"}</button></> : <><p className="modal-description">Account access is temporarily unavailable. Please try again later.</p><button className="primary-button modal-submit" onClick={() => setModal(null)}>Close <span>↗</span></button></>}</>}
      </section></div>}
    </div>
  );
}

function TransactionList({ transactions, categories }: { transactions: Transaction[]; categories: BudgetCategory[] }) {
  return <div className="transaction-list">{transactions.map((transaction) => {
    const category = categories.find((item) => item.id === transaction.categoryId);
    return <div className="transaction-row" key={transaction.id}><div className={`transaction-icon ${transaction.type === "income" ? "transaction-income" : ""}`}>{transaction.type === "income" ? "↙" : category?.icon ?? "◦"}</div><div className="transaction-description"><strong>{transaction.description}</strong><span>{category?.name ?? transaction.removedCategoryName ?? (transaction.type === "income" ? "Deposit" : "Safe to Spend")} <i>·</i> {dateLabel(transaction.date)}</span></div><strong className={`transaction-amount ${transaction.type === "income" ? "amount-income" : ""}`}>{transaction.type === "income" ? "+" : "−"}{formatMoney(transaction.amountCents)}</strong></div>;
  })}</div>;
}

function TransactionTableRow({ transaction, categories }: { transaction: Transaction; categories: BudgetCategory[] }) {
  const category = categories.find((item) => item.id === transaction.categoryId);
  return <div className="table-row"><div className="table-transaction"><span className={`transaction-icon ${transaction.type === "income" ? "transaction-income" : ""}`}>{transaction.type === "income" ? "↙" : category?.icon ?? "◦"}</span><strong>{transaction.description}</strong></div><span>{category?.name ?? transaction.removedCategoryName ?? (transaction.type === "income" ? "Deposit" : "Safe to Spend")}</span><span>{dateLabel(transaction.date)}</span><strong className={`transaction-amount ${transaction.type === "income" ? "amount-income" : ""}`}>{transaction.type === "income" ? "+" : "−"}{formatMoney(transaction.amountCents)}</strong></div>;
}