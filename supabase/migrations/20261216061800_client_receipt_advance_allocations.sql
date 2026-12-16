begin;

create or replace function public.record_ledger_entry(
  p_client_id text, p_type text, p_amount numeric, p_direction text,
  p_payable_delta numeric, p_receivable_delta numeric, p_cash_delta numeric, p_wallet_delta numeric,
  p_description text, p_reference text, p_shipment_id text, p_idempotency_key text
) returns text language plpgsql security definer set search_path = '' as $$
declare new_id text;
begin
  if auth.uid() is null or public.current_profile_role() not in ('admin','staff') or not public.can_manage_client(p_client_id) then
    raise exception 'Not authorized to post money for this client.' using errcode = '42501';
  end if;
  if p_amount is null or p_amount <= 0 or coalesce(p_idempotency_key,'') = ''
    or p_type not in ('settlement','product_cost','shipping','return_charge','claim_recovery','service_fee','client_payment','client_receipt','shipment_charge','wallet_credit','wallet_debit','adjustment')
    or p_direction not in ('in','out') or length(trim(coalesce(p_description,''))) = 0 then
    raise exception 'Invalid ledger entry.' using errcode = '22023';
  end if;
  if p_type in ('wallet_credit','wallet_debit') and public.current_profile_role() <> 'admin' then
    raise exception 'Only an administrator can change a client wallet.' using errcode = '42501';
  end if;
  if p_type = 'client_receipt' and (
    p_wallet_delta is distinct from p_amount or p_direction is distinct from 'in' or coalesce(p_payable_delta,0) <> 0
    or coalesce(p_receivable_delta,0) <> 0 or p_cash_delta is distinct from p_amount
  ) then
    raise exception 'Client payments must add to cash and client advance.' using errcode = '22023';
  end if;
  if p_type = 'wallet_credit' and (
    p_wallet_delta <> p_amount or p_direction <> 'in' or coalesce(p_payable_delta,0) <> 0
    or coalesce(p_receivable_delta,0) <> 0 or coalesce(p_cash_delta,0) not in (0,p_amount)
  ) then
    raise exception 'Invalid wallet credit.' using errcode = '22023';
  end if;
  if p_type = 'wallet_debit' and (
    p_wallet_delta <> -p_amount or p_direction <> 'out' or coalesce(p_payable_delta,0) <> 0
    or coalesce(p_receivable_delta,0) <> 0 or coalesce(p_cash_delta,0) <> 0
  ) then
    raise exception 'Invalid wallet debit.' using errcode = '22023';
  end if;
  if p_type not in ('wallet_credit','wallet_debit','client_receipt') and coalesce(p_wallet_delta,0) <> 0 then
    raise exception 'Wallet changes must use a wallet or client payment entry.' using errcode = '22023';
  end if;

  insert into public.ledger_entries(
    id,client_id,shipment_id,type,amount,direction,payable_delta,receivable_delta,cash_delta,
    wallet_delta,description,reference,idempotency_key,created_by
  ) values (
    gen_random_uuid()::text,p_client_id,p_shipment_id,p_type,p_amount,p_direction,
    coalesce(p_payable_delta,0),coalesce(p_receivable_delta,0),coalesce(p_cash_delta,0),
    coalesce(p_wallet_delta,0),trim(p_description),nullif(trim(coalesce(p_reference,'')), ''),
    p_idempotency_key,auth.uid()::text
  )
  on conflict (idempotency_key) do nothing returning id into new_id;

  if new_id is null then
    select id into new_id from public.ledger_entries where idempotency_key = p_idempotency_key;
    return new_id;
  end if;

  insert into public.client_balances(id,client_id,payable,receivable,cash,wallet_balance,updated_at)
  values (
    p_client_id,p_client_id,coalesce(p_payable_delta,0),coalesce(p_receivable_delta,0),
    coalesce(p_cash_delta,0),coalesce(p_wallet_delta,0),now()
  )
  on conflict (client_id) do update set
    payable = coalesce(public.client_balances.payable,0) + excluded.payable,
    receivable = coalesce(public.client_balances.receivable,0) + excluded.receivable,
    cash = coalesce(public.client_balances.cash,0) + excluded.cash,
    wallet_balance = coalesce(public.client_balances.wallet_balance,0) + excluded.wallet_balance,
    updated_at = now();

  return new_id;
end $$;

revoke all on function public.record_ledger_entry(text,text,numeric,text,numeric,numeric,numeric,numeric,text,text,text,text) from public, anon;
grant execute on function public.record_ledger_entry(text,text,numeric,text,numeric,numeric,numeric,numeric,text,text,text,text) to authenticated;

commit;
