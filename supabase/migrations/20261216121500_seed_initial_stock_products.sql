insert into public.stock_products (
  product_name,
  sku,
  quantity_on_hand,
  unit_purchase_cost,
  margin_per_unit
) values
  ('Tool Kit', '', 0, 0, 0),
  ('Foot Pump', '', 0, 0, 0),
  ('Tumbler', '', 0, 0, 0),
  ('Door Stopper', '', 0, 0, 0),
  ('Mosquito Lamp', '', 0, 0, 0),
  ('32 Tool Kit', '', 0, 0, 0),
  ('Hand Gripper', '', 0, 0, 0),
  ('Nice Water Bottle', '', 0, 0, 0),
  ('Toe Straightener', '', 0, 0, 0),
  ('Coconut Opener', '', 0, 0, 0),
  ('Mirror', '', 0, 0, 0),
  ('Penguin Bottle', '', 0, 0, 0),
  ('Panda Light', '', 0, 0, 0),
  ('Hair Curler', '', 0, 0, 0),
  ('Knife Sharpener', '', 0, 0, 0),
  ('Chopping Board', '', 0, 0, 0)
on conflict do nothing;
