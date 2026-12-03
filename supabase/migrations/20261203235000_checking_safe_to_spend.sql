alter table public.plaid_items add column checking_cents bigint;

create or replace function private.safe_to_spend() returns bigint
language sql stable security definer set search_path = '' as $$
  select case when i.user_id is null then p.unallocated_cents else
    i.checking_cents
    + coalesce((select sum(case when type='income' then amount_cents else -amount_cents end)
                from public.transactions where user_id=p.id and source='manual'), 0)
    - coalesce((select sum(greatest(balance_cents,0)) from public.categories where user_id=p.id),0)
    - coalesce((select sum(saved_cents) from public.goals where user_id=p.id),0)
  end::bigint
  from public.profiles p left join public.plaid_items i on i.user_id=p.id where p.id=auth.uid();
$$;
revoke all on function private.safe_to_spend() from public, anon;
grant execute on function private.safe_to_spend() to authenticated;

create or replace function private.contribute_to_goal(p_goal_id uuid, p_amount_cents bigint)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_unallocated bigint;
  v_goal_id uuid;
  v_savings_id uuid;
  v_savings_balance bigint;
begin
  if v_user_id is null then raise exception 'Sign in to use your budget.'; end if;
  if p_amount_cents is null or p_amount_cents < 1 or p_amount_cents > 10000000000 then raise exception 'Amount must be a positive whole-cent value.'; end if;
  select p.unallocated_cents into v_unallocated from public.profiles as p where p.id = v_user_id for update;
  if not found then raise exception 'Budget profile is missing.'; end if;
  select g.id into v_goal_id from public.goals as g where g.id = p_goal_id and g.user_id = v_user_id for update;
  if not found then raise exception 'Savings goal was not found.'; end if;

  select c.id, c.balance_cents into v_savings_id, v_savings_balance
    from public.categories as c
   where c.user_id = v_user_id and c.kind = 'savings' and c.balance_cents >= p_amount_cents
   order by c.created_at, c.id
   limit 1 for update;
  if found then
    update public.categories set balance_cents = balance_cents - p_amount_cents where id = v_savings_id and user_id = v_user_id;
  else
    v_unallocated := private.safe_to_spend();
    if v_unallocated is null or p_amount_cents > v_unallocated then raise exception 'There is not enough Safe to Spend or savings balance for this contribution.'; end if;
    update public.profiles set unallocated_cents = unallocated_cents - p_amount_cents where id = v_user_id;
  end if;

  update public.goals
     set saved_cents = saved_cents + p_amount_cents, updated_at = now()
   where id = v_goal_id and user_id = v_user_id;
  return true;
end;
$$;

create or replace function public.budget_snapshot() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'unallocatedCents', private.safe_to_spend(), 'bankConnected', private.bank_connected(),
    'monthly', coalesce((select jsonb_agg(to_jsonb(m)) from (
      select to_char(created_at at time zone 'UTC', 'YYYY-MM') as month,
        coalesce(sum(amount_cents) filter (where type='income'),0) as income,
        coalesce(sum(amount_cents) filter (where type='expense'),0) as expense,
        coalesce(sum(amount_cents) filter (where type='income' and category_id is null and removed_category_name is null),0) as "splitIncome",
        count(*) as count
      from public.transactions where user_id=p.id
        and created_at >= ((date_trunc('month',now() at time zone 'UTC') - interval '5 months') at time zone 'UTC')
      group by 1
    ) m), '[]'),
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