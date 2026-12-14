-- Explicit, opt-in publication. Existing content always wins.
BEGIN;
LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE;
DO $$
DECLARE
  config jsonb;
  cards jsonb;
  dress bigint;
  item jsonb;
  targets jsonb;
  titles text[] := ARRAY['Sezonun Elbiseleri','Yeni Sezonun Favorileri','Zamansız Şıklık','Günlük Stilin Tamamlayıcıları','Çanta Koleksiyonu','Aksesuarlarla Tarzını Tamamla'];
BEGIN
  IF EXISTS (SELECT FROM settings WHERE key='editorial_seed_20261214') THEN RETURN; END IF;
  SELECT id INTO STRICT dress FROM categories WHERE slug='elbise' AND is_active;
  SELECT value INTO config FROM settings WHERE key='homepage_discovery';
  config := coalesce(config,'{"cards":[],"shortcuts":[]}'::jsonb);
  cards := config->'cards';
  IF jsonb_typeof(cards) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Invalid card configuration'; END IF;
  targets := jsonb_build_array(
    jsonb_build_object('kind','category','value',dress),
    '{"kind":"list","value":"newest"}'::jsonb,
    jsonb_build_object('kind','category','value',dress),
    '{"kind":"list","value":"all"}'::jsonb,
    '{"kind":"link","value":"/cantalar"}'::jsonb,
    '{"kind":"link","value":"/aksesuar"}'::jsonb
  );
  FOR i IN 0..5 LOOP
    item := jsonb_build_object('title',titles[i+1], 'active',i=0, 'editorial',true,'target',targets->i,
      'startsAt',null,'endsAt',null,
      'desktop', CASE WHEN i=0 THEN '/category-images/fashion-campaign-desktop.webp' ELSE format('/category-images/editorial-%s.webp',i) END,
      'mobile', CASE WHEN i=0 THEN '/category-images/fashion-campaign-mobile.webp' ELSE format('/category-images/editorial-%s.webp',i) END);
    IF NOT EXISTS (SELECT FROM jsonb_array_elements(cards) c WHERE c->>'title'=item->>'title' OR c->>'desktop'=item->>'desktop') THEN
      cards := cards || jsonb_build_array(item);
    END IF;
  END LOOP;
  IF jsonb_array_length(cards)>18 THEN RAISE EXCEPTION 'Too many cards'; END IF;
  INSERT INTO settings(key,value) VALUES('homepage_discovery',jsonb_set(config,'{cards}',cards))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE settings.value IS DISTINCT FROM excluded.value;
  INSERT INTO settings(key,value) VALUES('editorial_seed_20261214','true'::jsonb);
END $$;
COMMIT;
