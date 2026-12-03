create or replace function private.create_transaction(
  p_amount_cents bigint, p_description text, p_type text, p_category_id uuid
) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_unallocated bigint;
  v_description text;
  v_id uuid;
begin
  if v_user_id is null then raise exception 'Sign in to use your budget.'; end if;
  if p_amount_cents is null or p_amount_cents not between 1 and 10000000000 then
    raise exception 'Amount must be a positive whole-cent value.';
  end if;
  if p_type is null or p_type not in ('income', 'expense', 'savings') then raise exception 'Transaction type is invalid.'; end if;
  v_description := coalesce(nullif(trim(p_description), ''), initcap(p_type));
  if char_length(v_description) > 80 then raise exception 'Description must be at most 80 characters.'; end if;

  perform 1 from public.profiles where id = v_user_id for update;
  if not found then raise exception 'Budget profile is missing.'; end if;

  if p_type = 'income' then
    v_unallocated := private.allocate_income(v_user_id, p_amount_cents);
    update public.profiles set unallocated_cents = unallocated_cents + v_unallocated where id = v_user_id;
  elsif p_type = 'savings' then
    update public.categories set balance_cents = balance_cents + p_amount_cents
     where id = p_category_id and user_id = v_user_id and kind = 'savings';
    if not found then raise exception 'Choose one of your savings categories.'; end if;
  elsif p_category_id is null then
    update public.profiles set unallocated_cents = unallocated_cents - p_amount_cents where id = v_user_id;
  else
    update public.categories
       set balance_cents = balance_cents - p_amount_cents, spent_cents = spent_cents + p_amount_cents
     where id = p_category_id and user_id = v_user_id;
    if not found then raise exception 'Choose one of your categories.'; end if;
  end if;

  insert into public.transactions (user_id, description, category_id, amount_cents, type, source)
  values (v_user_id, v_description, case when p_type = 'income' then null else p_category_id end, p_amount_cents, case when p_type = 'savings' then 'income' else p_type end, 'manual')
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.budget_snapshot() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'unallocatedCents', p.unallocated_cents, 'bankConnected', private.bank_connected(),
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