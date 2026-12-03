create or replace function private.bank_connected() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.plaid_items
    where user_id = (select auth.uid())
      and access_token like 'access-production-%'
  );
$$;
