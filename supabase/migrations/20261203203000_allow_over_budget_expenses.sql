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
  if p_type is null or p_type not in ('income', 'expense') then raise exception 'Transaction type is invalid.'; end if;
  v_description := coalesce(nullif(trim(p_description), ''), initcap(p_type));
  if char_length(v_description) > 80 then raise exception 'Description must be at most 80 characters.'; end if;

  perform 1 from public.profiles where id = v_user_id for update;
  if not found then raise exception 'Budget profile is missing.'; end if;

  if p_type = 'income' then
    v_unallocated := private.allocate_income(v_user_id, p_amount_cents);
    update public.profiles set unallocated_cents = unallocated_cents + v_unallocated where id = v_user_id;
  elsif p_category_id is null then
    update public.profiles set unallocated_cents = unallocated_cents - p_amount_cents where id = v_user_id;
  else
    update public.categories
       set balance_cents = balance_cents - p_amount_cents, spent_cents = spent_cents + p_amount_cents
     where id = p_category_id and user_id = v_user_id;
    if not found then raise exception 'Choose one of your categories.'; end if;
  end if;

  insert into public.transactions (user_id, description, category_id, amount_cents, type, source)
  values (v_user_id, v_description, case when p_type = 'income' then null else p_category_id end, p_amount_cents, p_type, 'manual')
  returning id into v_id;
  return v_id;
end;
$$;
