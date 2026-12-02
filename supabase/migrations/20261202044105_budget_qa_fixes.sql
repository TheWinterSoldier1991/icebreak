-- Keep the category label on past expenses when the envelope is removed.
alter table public.transactions add column removed_category_name text;

create function private.update_category(p_id uuid, p_name text, p_percent numeric, p_kind text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  allocated numeric;
begin
  perform 1 from public.profiles where id = owner_id for update;
  if not found then raise exception 'Sign in to edit your budget.'; end if;
  if p_name is null or length(trim(p_name)) not between 1 and 40
     or p_kind is null or p_kind not in ('spending','savings')
     or p_percent is null or p_percent not between 0 and 100 or p_percent <> round(p_percent, 2)
  then raise exception 'Enter a valid category name, type, and percentage.'; end if;
  select coalesce(sum(target_percent),0) into allocated from public.categories
    where user_id = owner_id and id <> p_id;
  if allocated + p_percent > 100 then raise exception 'Category percentages cannot exceed 100%%.'; end if;
  update public.categories set name = trim(p_name), kind = p_kind, target_percent = p_percent
    where user_id = owner_id and id = p_id;
  if not found then raise exception 'Category was not found.'; end if;
end;
$$;

create function private.remove_budget_item(p_id uuid, p_kind text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  balance bigint;
begin
  perform 1 from public.profiles where id = owner_id for update;
  if not found then raise exception 'Sign in to edit your budget.'; end if;
  if p_kind = 'category' then
    update public.transactions t set removed_category_name = c.name
      from public.categories c where c.id = p_id and c.user_id = owner_id
        and t.user_id = owner_id and t.category_id = c.id;
    delete from public.categories where user_id = owner_id and id = p_id returning balance_cents into balance;
  elsif p_kind = 'goal' then
    delete from public.goals where user_id = owner_id and id = p_id returning saved_cents into balance;
  else
    raise exception 'Unknown budget item.';
  end if;
  if balance is null then raise exception 'Budget item was not found.'; end if;
  update public.profiles set unallocated_cents = unallocated_cents + balance where id = owner_id;
end;
$$;

create function public.update_category(p_id uuid, p_name text, p_percent numeric, p_kind text)
returns void language sql security invoker set search_path = '' as $$
  select private.update_category(p_id, p_name, p_percent, p_kind);
$$;
create function public.remove_budget_item(p_id uuid, p_kind text)
returns void language sql security invoker set search_path = '' as $$
  select private.remove_budget_item(p_id, p_kind);
$$;

-- Validate dates on new goals without rewriting legacy display strings.
create or replace function public.create_goal(p_name text, p_target_cents bigint, p_due text default null)
returns uuid language plpgsql security invoker set search_path = '' as $$
begin
  if nullif(trim(p_due), '') is not null then
    if p_due !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then raise exception 'Choose a calendar date.'; end if;
    if p_due::date < (now() at time zone 'UTC')::date then raise exception 'Choose today or a later date (UTC).'; end if;
  end if;
  return private.create_goal(p_name, p_target_cents, p_due);
end;
$$;

-- Only return the connection flag. Token storage remains restricted to the service role.
create function private.bank_connected() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.plaid_items where user_id = (select auth.uid()));
$$;

-- A single, consistent dashboard read under the caller's existing row policies.
create function public.budget_snapshot() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'unallocatedCents', p.unallocated_cents, 'bankConnected', private.bank_connected(),
    'categories', coalesce((select jsonb_agg(to_jsonb(c) order by c.created_at, c.id) from
      (select id, name, icon, color, kind, target_percent as "targetPercent", target_cents as "targetCents",
              spent_cents as "spentCents", balance_cents as "balanceCents", created_at
       from public.categories where user_id = p.id) c), '[]'),
    'goals', coalesce((select jsonb_agg(to_jsonb(g) order by g.created_at, g.id) from
      (select id, name, due, target_cents as "targetCents", saved_cents as "savedCents", created_at
       from public.goals where user_id = p.id) g), '[]'),
    'transactions', coalesce((select jsonb_agg(to_jsonb(t) order by t.date desc, t.id) from
      (select id, description, coalesce(category_id::text, 'available') as "categoryId",
        removed_category_name as "removedCategoryName", type, amount_cents as "amountCents", pending, created_at as date
       from public.transactions where user_id = p.id order by created_at desc, id limit 200) t), '[]')
  ) from public.profiles p where p.id = (select auth.uid());
$$;

revoke all on function private.update_category(uuid,text,numeric,text), public.update_category(uuid,text,numeric,text),
  private.remove_budget_item(uuid,text), public.remove_budget_item(uuid,text), private.bank_connected(), public.budget_snapshot()
  from public, anon;
grant execute on function private.update_category(uuid,text,numeric,text), public.update_category(uuid,text,numeric,text),
  private.remove_budget_item(uuid,text), public.remove_budget_item(uuid,text), private.bank_connected(), public.budget_snapshot()
  to authenticated;
-- Serialize bank imports with envelope changes before checking the category reference.
create or replace function private.import_plaid_transaction(
  p_user_id uuid,
  p_plaid_transaction_id text,
  p_description text,
  p_amount_cents bigint,
  p_type text,
  p_category_id uuid,
  p_pending boolean,
  p_created_at timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_unallocated bigint;
  v_rows_updated bigint;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'Not authorized.'; end if;
  if p_user_id is null or p_plaid_transaction_id is null or p_plaid_transaction_id = '' then raise exception 'Plaid transaction details are invalid.'; end if;
  if p_amount_cents is null or p_amount_cents < 1 or p_amount_cents > 10000000000 then raise exception 'Transaction amount is invalid.'; end if;
  if p_type is null or p_type not in ('income', 'expense') then raise exception 'Transaction type is invalid.'; end if;

  select p.unallocated_cents into v_unallocated from public.profiles as p where p.id = p_user_id for update;
  if not found then raise exception 'Budget profile is missing.'; end if;
  if p_category_id is not null and not exists (
    select 1 from public.categories where id = p_category_id and user_id = p_user_id
  ) then
    p_category_id := null;
  end if;
  insert into public.transactions (user_id, description, category_id, amount_cents, type, source, plaid_transaction_id, pending, created_at)
  values (p_user_id, left(coalesce(nullif(trim(p_description), ''), 'Bank transaction'), 80),
          case when p_type = 'income' then null else p_category_id end,
          p_amount_cents, p_type, 'plaid', p_plaid_transaction_id, coalesce(p_pending, false), coalesce(p_created_at, now()))
  on conflict (user_id, plaid_transaction_id) do nothing
  returning id into v_id;
  if v_id is null then return false; end if;

  if p_type = 'income' then
    v_unallocated := private.allocate_income(p_user_id, p_amount_cents);
    update public.profiles set unallocated_cents = unallocated_cents + v_unallocated where id = p_user_id;
  elsif p_category_id is null then
    update public.profiles set unallocated_cents = unallocated_cents - p_amount_cents where id = p_user_id;
  else
    update public.categories
       set balance_cents = balance_cents - p_amount_cents,
           spent_cents = spent_cents + p_amount_cents
     where id = p_category_id and user_id = p_user_id;
    get diagnostics v_rows_updated = row_count;
    if v_rows_updated = 0 then
      update public.transactions set category_id = null where id = v_id;
      update public.profiles set unallocated_cents = unallocated_cents - p_amount_cents where id = p_user_id;
    end if;
  end if;
  return true;
end;
$$;
