begin;

create table if not exists public.stock_products (
  id text primary key default gen_random_uuid()::text,
  product_name text not null,
  sku text not null default '',
  quantity_on_hand numeric(14,3) not null default 0,
  unit_purchase_cost numeric(14,2) not null default 0 check (unit_purchase_cost >= 0),
  margin_per_unit numeric(14,2) not null default 0 check (margin_per_unit >= 0),
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists stock_products_sku_identity
  on public.stock_products (lower(btrim(sku)))
  where btrim(sku) <> '';
create unique index if not exists stock_products_name_without_sku_identity
  on public.stock_products (lower(btrim(product_name)))
  where btrim(sku) = '';

create table if not exists public.stock_movements (
  id text primary key default gen_random_uuid()::text,
  stock_product_id text not null references public.stock_products(id) on delete restrict,
  shipment_id text references public.shipments(id) on delete set null,
  product_name text not null,
  sku text not null default '',
  movement_type text not null check (movement_type in ('stock_in', 'shipment_out')),
  quantity_delta numeric(14,3) not null check (quantity_delta <> 0),
  unit_purchase_cost numeric(14,2) not null default 0,
  margin_per_unit numeric(14,2) not null default 0,
  note text not null default '',
  idempotency_key text unique,
  created_by text,
  created_at timestamptz not null default now()
);

create index if not exists stock_movements_created_idx
  on public.stock_movements (created_at desc);
create index if not exists stock_movements_product_created_idx
  on public.stock_movements (stock_product_id, created_at desc);

revoke all on public.stock_products, public.stock_movements from public, anon, authenticated;
grant select on public.stock_products, public.stock_movements to authenticated;

alter table public.stock_products enable row level security;
alter table public.stock_movements enable row level security;

drop policy if exists stock_products_admin_read on public.stock_products;
create policy stock_products_admin_read on public.stock_products
  for select to authenticated using (public.current_profile_role() = 'admin');
drop policy if exists stock_movements_admin_read on public.stock_movements;
create policy stock_movements_admin_read on public.stock_movements
  for select to authenticated using (public.current_profile_role() = 'admin');

create or replace function public.receive_stock(
  p_stock_product_id text,
  p_product_name text,
  p_sku text,
  p_quantity numeric,
  p_unit_purchase_cost numeric,
  p_margin_per_unit numeric,
  p_note text,
  p_idempotency_key text
) returns text
language plpgsql security definer set search_path = '' as $$
declare product_row public.stock_products%rowtype; existing_stock_product_id text;
begin
  if auth.uid() is null or public.current_profile_role() is distinct from 'admin' then
    raise exception 'Only an administrator can manage stock.' using errcode = '42501';
  end if;
  if length(trim(coalesce(p_product_name, ''))) = 0
    or p_quantity is null or p_quantity <= 0
    or p_unit_purchase_cost is null or p_unit_purchase_cost < 0
    or p_margin_per_unit is null or p_margin_per_unit < 0
    or length(trim(coalesce(p_idempotency_key, ''))) = 0 then
    raise exception 'Enter a product, positive quantity, valid cost and margin.' using errcode = '22023';
  end if;

  select stock_product_id into existing_stock_product_id
  from public.stock_movements
  where idempotency_key = p_idempotency_key;
  if found then return existing_stock_product_id; end if;

  select * into product_row
  from public.stock_products p
  where (p_stock_product_id is not null and p.id = p_stock_product_id)
    or (nullif(trim(coalesce(p_sku, '')), '') is not null and lower(btrim(p.sku)) = lower(btrim(p_sku)))
    or lower(btrim(p.product_name)) = lower(btrim(p_product_name))
  order by
    case when p_stock_product_id is not null and p.id = p_stock_product_id then 0
         when nullif(trim(coalesce(p_sku, '')), '') is not null and lower(btrim(p.sku)) = lower(btrim(p_sku)) then 1
         else 2 end,
    p.updated_at desc
  limit 1
  for update;

  if not found then
    begin
      insert into public.stock_products(product_name, sku, unit_purchase_cost, margin_per_unit, created_by)
      values (trim(p_product_name), trim(coalesce(p_sku, '')), p_unit_purchase_cost, p_margin_per_unit, auth.uid()::text)
      returning * into product_row;
    exception when unique_violation then
      select * into product_row
      from public.stock_products p
      where (nullif(trim(coalesce(p_sku, '')), '') is not null and lower(btrim(p.sku)) = lower(btrim(p_sku)))
        or lower(btrim(p.product_name)) = lower(btrim(p_product_name))
      order by case when nullif(trim(coalesce(p_sku, '')), '') is not null and lower(btrim(p.sku)) = lower(btrim(p_sku)) then 0 else 1 end
      limit 1
      for update;
    end;
  end if;

  update public.stock_products
  set product_name = trim(p_product_name),
      sku = case when trim(coalesce(p_sku, '')) = '' then sku else trim(p_sku) end,
      quantity_on_hand = quantity_on_hand + p_quantity,
      unit_purchase_cost = p_unit_purchase_cost,
      margin_per_unit = p_margin_per_unit,
      updated_at = now()
  where id = product_row.id;

  insert into public.stock_movements(
    stock_product_id, product_name, sku, movement_type, quantity_delta,
    unit_purchase_cost, margin_per_unit, note, idempotency_key, created_by
  ) values (
    product_row.id, trim(p_product_name), trim(coalesce(p_sku, '')), 'stock_in', p_quantity,
    p_unit_purchase_cost, p_margin_per_unit, trim(coalesce(p_note, '')), p_idempotency_key, auth.uid()::text
  );
  return product_row.id;
end $$;

create or replace function public.consume_stock_on_dispatch()
returns trigger
language plpgsql security definer set search_path = '' as $$
declare shipment_item record; product_row public.stock_products%rowtype; shipment_movement_key text;
begin
  if tg_op = 'UPDATE'
    and new.items is distinct from old.items
    and exists (
      select 1 from public.stock_movements
      where shipment_id = new.id and movement_type = 'shipment_out'
    ) then
    raise exception 'Product and quantity cannot be changed after stock has been deducted for this shipment.';
  end if;

  if new.status <> 'dispatched' then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.status is not distinct from new.status then
    return new;
  end if;

  for shipment_item in
    select
      min(nullif(trim(item.value->>'productName'), '')) as product_name,
      min(nullif(trim(item.value->>'sku'), '')) as sku,
      sum(greatest(0, coalesce(nullif(item.value->>'quantity', '')::numeric, 0))) as quantity
    from jsonb_array_elements(coalesce(new.items, '[]'::jsonb)) as item(value)
    where length(trim(coalesce(item.value->>'productName', ''))) > 0
    group by coalesce(nullif(lower(trim(item.value->>'sku')), ''), lower(trim(item.value->>'productName')))
    having sum(greatest(0, coalesce(nullif(item.value->>'quantity', '')::numeric, 0))) > 0
  loop
    shipment_movement_key := 'shipment:' || new.id || ':' ||
    case when shipment_item.sku is not null
      then 'sku:' || lower(btrim(shipment_item.sku))
      else 'name:' || lower(btrim(shipment_item.product_name))
    end;

    if exists (
    select 1 from public.stock_movements
    where idempotency_key = shipment_movement_key
    ) then
    continue;
    end if;

    select * into product_row
    from public.stock_products p
    where (shipment_item.sku is not null and lower(btrim(p.sku)) = lower(btrim(shipment_item.sku)))
      or lower(btrim(p.product_name)) = lower(btrim(shipment_item.product_name))
    order by case when shipment_item.sku is not null and lower(btrim(p.sku)) = lower(btrim(shipment_item.sku)) then 0 else 1 end
    limit 1
    for update;

    if not found then
      begin
        insert into public.stock_products(product_name, sku, quantity_on_hand, created_by)
        values (shipment_item.product_name, coalesce(shipment_item.sku, ''), 0, auth.uid()::text)
        returning * into product_row;
      exception when unique_violation then
        select * into product_row
        from public.stock_products p
        where (shipment_item.sku is not null and lower(btrim(p.sku)) = lower(btrim(shipment_item.sku)))
          or lower(btrim(p.product_name)) = lower(btrim(shipment_item.product_name))
        order by case when shipment_item.sku is not null and lower(btrim(p.sku)) = lower(btrim(shipment_item.sku)) then 0 else 1 end
        limit 1
        for update;
      end;
    end if;

    update public.stock_products
    set quantity_on_hand = quantity_on_hand - shipment_item.quantity,
        updated_at = now()
    where id = product_row.id
    returning * into product_row;

    insert into public.stock_movements(
      stock_product_id, shipment_id, product_name, sku, movement_type, quantity_delta,
      unit_purchase_cost, margin_per_unit, note, idempotency_key, created_by
    ) values (
      product_row.id, new.id, product_row.product_name, product_row.sku, 'shipment_out', -shipment_item.quantity,
      product_row.unit_purchase_cost, product_row.margin_per_unit,
      'Dispatched order ' || new.order_number || ' · AWB ' || new.awb,
      shipment_movement_key,
      auth.uid()::text
    );
  end loop;
  return new;
end $$;

drop trigger if exists shipments_consume_stock_on_dispatch on public.shipments;
create trigger shipments_consume_stock_on_dispatch
  after insert or update on public.shipments
  for each row execute function public.consume_stock_on_dispatch();

revoke all on function public.receive_stock(text,text,text,numeric,numeric,numeric,text,text) from public, anon;
grant execute on function public.receive_stock(text,text,text,numeric,numeric,numeric,text,text) to authenticated;
revoke all on function public.consume_stock_on_dispatch() from public, anon, authenticated;

commit;
