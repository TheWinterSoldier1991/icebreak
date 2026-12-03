alter table public.categories add column description text;

CREATE OR REPLACE FUNCTION private.handle_new_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  insert into public.profiles (id, email, display_name)
  values (new.id, new.email, coalesce(new.raw_user_meta_data ->> 'full_name', ''))
  on conflict (id) do nothing;

  insert into public.categories (user_id, name, icon, color, target_percent, kind, description)
  values
    (new.id, 'Needs', '⌂', '#537f72', 50, 'spending', 'Essentials such as rent or mortgage, basic groceries, utilities, health care, insurance, transportation, and minimum debt payments.'),
    (new.id, 'Wants', '☼', '#d17f78', 30, 'spending', 'Extras that make life more fun or comfortable, such as dining out, streaming subscriptions, hobbies, travel, concerts, and clothes.'),
    (new.id, 'Savings', '✿', '#739677', 20, 'savings', 'Money for your future, including an emergency fund, retirement accounts like a 401(k) or IRA, investments, and debt payments above the minimum.')
  on conflict do nothing;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.budget_snapshot()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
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
      (select id, name, description, icon, color, kind, target_percent as "targetPercent", target_cents as "targetCents",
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
$function$
;
