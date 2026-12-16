begin;

create or replace function public.create_return_record(p_id text, p_record jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare new_id text; client_key text; shipment_key text; return_tracking_key text;
begin
  client_key := p_record->>'clientId';
  shipment_key := p_record->>'shipmentId';
  return_tracking_key := regexp_replace(upper(coalesce(p_record->>'returnAwb','')), '[^A-Z0-9]', '', 'g');
  if auth.uid() is null or not public.can_manage_client(client_key) then
    raise exception 'Not authorized to record a return for this client.' using errcode = '42501';
  end if;
  perform 1 from public.shipments s where s.id = shipment_key and s.client_id = client_key for update;
  if not found then raise exception 'Choose an order belonging to this client.' using errcode = '22023'; end if;
  select id into new_id from public.returns where idempotency_key = p_id;
  if found then return new_id; end if;
  if exists (
    select 1 from public.returns r
    where r.shipment_id = shipment_key
      and regexp_replace(upper(coalesce(r.return_awb,'')), '[^A-Z0-9]', '', 'g') = return_tracking_key
  ) then
    raise exception 'A return with this shipment and return tracking ID is already recorded.' using errcode = '23505';
  end if;
  insert into public.returns(id,client_id,shipment_id,order_number,awb,return_awb,product_name,quantity,reason,condition,notes,evidence,shared_with_client,claim_status,claim_amount,idempotency_key,created_by)
  values (p_id,client_key,shipment_key,p_record->>'orderNumber',p_record->>'awb',nullif(p_record->>'returnAwb',''),coalesce(p_record->>'productName',''),greatest(1,coalesce((p_record->>'quantity')::integer,1)),coalesce(p_record->>'reason',''),coalesce(p_record->>'condition','quarantine'),coalesce(p_record->>'notes',''),coalesce(p_record->'evidence','[]'::jsonb),coalesce((p_record->>'sharedWithClient')::boolean,false),coalesce(p_record->>'claimStatus','not_raised'),coalesce((p_record->>'claimAmount')::numeric,0),p_id,auth.uid()::text)
  on conflict (idempotency_key) do nothing returning id into new_id;
  if new_id is null then return p_id; end if;
  update public.shipments set status = 'returned', updated_at = now() where id = shipment_key;
  return new_id;
end $$;

create or replace function public.delete_return_record(p_return_id text)
returns void language plpgsql security definer set search_path = '' as $$
declare client_key text;
begin
  if auth.uid() is null then
    raise exception 'Sign in before deleting a return record.' using errcode = '42501';
  end if;
  select client_id into client_key from public.returns where id = p_return_id for update;
  if not found then return; end if;
  if not public.can_manage_client(client_key) then
    raise exception 'Not authorized to delete this return record.' using errcode = '42501';
  end if;
  delete from public.returns where id = p_return_id;
end $$;

revoke all on function public.create_return_record(text,jsonb) from public, anon;
revoke all on function public.delete_return_record(text) from public, anon;
grant execute on function public.create_return_record(text,jsonb) to authenticated;
grant execute on function public.delete_return_record(text) to authenticated;

commit;
