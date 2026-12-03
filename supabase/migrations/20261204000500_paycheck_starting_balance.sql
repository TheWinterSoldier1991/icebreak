alter table public.plaid_items add column paycheck_baseline bigint;
create function private.budget_adjustment(u uuid) returns bigint language sql stable security invoker set search_path='' as $$
select (coalesce((select sum(case when type='income' then amount_cents else -amount_cents end) from public.transactions where user_id=u and source='manual'),0)
- coalesce((select sum(greatest(balance_cents,0)) from public.categories where user_id=u),0)
- coalesce((select sum(saved_cents) from public.goals where user_id=u),0))::bigint;
$$;
revoke all on function private.budget_adjustment(uuid) from public, anon, authenticated;
create or replace function private.safe_to_spend() returns bigint language sql stable security definer set search_path='' as $$
select case when i.user_id is null then greatest(0,p.unallocated_cents)
when i.checking_cents is null then null
else greatest(0,i.checking_cents + case when i.paycheck_baseline is null then 0 else private.budget_adjustment(p.id)-i.paycheck_baseline end) end
from public.profiles p left join public.plaid_items i on i.user_id=p.id where p.id=auth.uid();
$$;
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
    update public.plaid_items set paycheck_baseline=private.budget_adjustment(v_user_id)
      where user_id=v_user_id and paycheck_baseline is null;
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