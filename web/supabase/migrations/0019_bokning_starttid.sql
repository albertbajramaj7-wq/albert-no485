-- =====================================================================
-- Albert NO.485 – bokning: kunden väljer när vi börjar baka (körs efter 0018_engangskostnader.sql)
--
-- Med löpande kö (Minuter per pizza > 0):
--  * Tiden kunden väljer är när vi börjar baka. 4 pizzor × 2,5 min = klart 10 min senare.
--  * Kunden ska vara på plats "Ankomst" minuter före första pizzan (kunden väljer pizza på plats).
--  * Mellan bokningar lämnas andrum (booking_gap_min, standard 0 min = så tätt som möjligt). Drop-in påverkas inte.
--  * Ingen spärr på 8 pizzor (högst 100 som skydd mot felskrivning).
-- Bokningar sparas som förut (ready_min = när sista pizzan är klar). Tidsluckor fungerar som förut.
-- Inget tas bort.
-- =====================================================================

alter table settings add column if not exists booking_gap_min int not null default 0 check (booking_gap_min between 0 and 60);

-- Högsta antal pizzor per bokning: fritt (100) med löpande kö, annars inställningen som förut.
create or replace function _count_max(s settings) returns int
language sql immutable as $$ select case when s.pizza_min is not null then 100 else s.max_count end $$;

-- När vi börjar baka en bokning (hel minut), räknat bakåt från när sista pizzan är klar.
create or replace function _booking_start(b bookings, s settings) returns int
language sql immutable as $$
  select case when s.pizza_min is not null then floor((b.ready_min * 60 - b.count * _pizza_seconds(s))::numeric / 60)::int else b.ready_min end
$$;

-- Första starttid (hel minut, tidigast p_from) för en bokning med p_count pizzor, med andrum
-- före och efter andra jobb i kön (bokningar och drop-in).
create or replace function _line_start(p_date date, p_count int, p_from int, s settings) returns int
language sql stable as $$
  with j as (select * from _line_jobs_sec(p_date, _pizza_seconds(_line_start.s))),
  c as (
    select x.st from (
      select p_from as st
      union select ceil((j.e + (_line_start.s).booking_gap_min * 60)::numeric / 60)::int from j
    ) x where x.st >= p_from
  )
  select min(c.st) from c
  where ceil((c.st * 60 + p_count * _pizza_seconds(_line_start.s))::numeric / 60)::int <= 1439
    and not exists (select 1 from j
      where j.s < ceil((c.st * 60 + p_count * _pizza_seconds(_line_start.s))::numeric / 60)::int * 60 + (_line_start.s).booking_gap_min * 60
        and j.e + (_line_start.s).booking_gap_min * 60 > c.st * 60)
$$;

create or replace function _availability(p_date date, p_count int, p_mode text, p_guests int, p_now timestamptz, p_public boolean default true)
returns jsonb
language plpgsql stable as $$
declare
  s settings;
  d days;
  v_today date := _local_date(p_now);
  v_minute int := _local_minute(p_now);
  v_booked int;
  v_daily int;
  v_slots jsonb := '[]';
  t int; v_rem int; v_arr int; v_end int; v_close int; v_seats int; v_win int; w int; v_n int;
  v_future boolean; v_sitting_ok boolean;
  v_from int; v_ready int; v_seen int[] := '{}'; v_start int; v_first int;
begin
  select * into s from settings where id = 1;
  if p_public and (p_date < v_today or p_date > v_today + s.horizon_days) then
    perform _fail(400, 'Du kan boka från i dag och ' || s.horizon_days || ' dagar framåt.');
  end if;
  select * into d from days where date = p_date;
  if not found then d := row(p_date, null, 0, 0, false, false, 0)::days; end if;

  select coalesce(sum(count), 0) into v_booked from bookings where date = p_date and status <> 'cancelled';
  v_daily := case when d.prepared is null then null else greatest(0, d.prepared - v_booked - d.dropin - d.waste) end;

  if not (extract(dow from p_date)::int = any (s.open_weekdays)) or exists (select 1 from closed_dates c where c.date = p_date) then
    return jsonb_build_object('date', p_date, 'closed', true, 'paused', d.paused, 'dailyRemaining', v_daily, 'slots', '[]'::jsonb);
  end if;

  v_win := greatest(1, ceil(60.0 / s.slot_min)::int);

  -- Löpande kö: tiden kunden väljer är när vi BÖRJAR baka (kunden väljer pizza på plats).
  -- Allt är klart start + antal × tid per pizza. Mellan bokningar lämnas andrum (booking_gap_min).
  -- Kunden ska vara på plats arrival_min före första pizzan. Ligger kön i vägen flyttas starten fram.
  if s.pizza_min is not null then
    for t in select g from generate_series(s.lunch_first, s.lunch_last, s.slot_min) g
             union all select g from generate_series(s.dinner_first, s.dinner_last, s.slot_min) g order by 1
    loop
      v_close := case when t <= s.lunch_last then s.lunch_last else s.dinner_last end;
      v_from := t;
      -- I dag: kunden måste hinna fram (ankomst före första pizzan får inte ligga bakåt i tiden).
      if p_date = v_today then v_from := greatest(v_from, v_minute + greatest(0, s.arrival_min - ceil(_pizza_seconds(s) / 60.0)::int)); end if;
      v_start := _line_start(p_date, p_count, v_from, s);
      continue when v_start is null or v_start > v_close or v_start = any (v_seen);
      v_seen := v_seen || v_start;
      v_ready := ceil((v_start * 60 + p_count * _pizza_seconds(s))::numeric / 60)::int;
      v_first := ceil((v_start * 60 + _pizza_seconds(s))::numeric / 60)::int;
      v_rem := p_count;
      if v_daily is not null then v_rem := least(v_rem, v_daily); end if;
      v_arr := v_first - s.arrival_min;
      v_end := v_arr + s.sitting_min;
      v_seats := greatest(0, s.seats - _seats_used(p_date, v_arr, v_end, s));
      v_future := p_date > v_today or v_arr >= v_minute;
      v_sitting_ok := p_mode = 'away' or s.sit_after_close or d.allow_after_closing or v_end <= v_close;
      v_slots := v_slots || jsonb_build_object(
        'time', _time_text(v_start), 'minute', v_start, 'ready', v_ready, 'readyTime', _time_text(v_ready),
        'firstTime', _time_text(v_first), 'arrival', _time_text(v_arr), 'remaining', greatest(0, v_rem),
        'seats', case when p_mode = 'here' then v_seats else null end,
        'bookable', not d.paused and v_future and v_sitting_ok and v_rem >= p_count and (p_mode = 'away' or v_seats >= p_guests));
    end loop;
    return jsonb_build_object('date', p_date, 'closed', false, 'paused', d.paused, 'dailyRemaining', v_daily, 'slotMin', s.slot_min, 'queue', true, 'slots', v_slots);
  end if;

  for t in select g from generate_series(s.lunch_first, s.lunch_last, s.slot_min) g
           union all select g from generate_series(s.dinner_first, s.dinner_last, s.slot_min) g order by 1
  loop
    if s.pizza_min is not null then
      -- Löpande kö: så många pizzor som hinner göras i luckan före t (och inte före just nu).
      v_rem := least(s.max_count, _line_room(p_date, t, case when p_date = v_today then v_minute end, s));
    else
      v_rem := 0;
      v_n := least(s.max_count, s.slot_cap * 20);
      for w in 1 .. v_n loop
        exit when not _oven_fits(p_date, t, w, s);
        v_rem := w;
      end loop;
    end if;
    if v_daily is not null then v_rem := least(v_rem, v_daily); end if;

    v_arr := t - s.arrival_min;
    v_end := v_arr + s.sitting_min;
    v_seats := greatest(0, s.seats - _seats_used(p_date, v_arr, v_end, s));

    v_close := case when t <= s.lunch_last then s.lunch_last else s.dinner_last end;
    v_future := p_date > v_today or v_arr >= v_minute;
    v_sitting_ok := p_mode = 'away' or s.sit_after_close or d.allow_after_closing or v_end <= v_close;

    v_slots := v_slots || jsonb_build_object(
      'time', _time_text(t), 'minute', t, 'remaining', greatest(0, v_rem),
      'seats', case when p_mode = 'here' then v_seats else null end,
      'bookable', not d.paused and v_future and v_sitting_ok and v_rem >= p_count and (p_mode = 'away' or v_seats >= p_guests));
  end loop;

  return jsonb_build_object('date', p_date, 'closed', false, 'paused', d.paused, 'dailyRemaining', v_daily, 'slotMin', s.slot_min, 'slots', v_slots);
end $$;

create or replace function _confirmation(b bookings, s settings) returns jsonb
language sql stable as $$
  select case when s.pizza_min is not null then
    jsonb_build_object('id', b.id, 'date', b.date, 'time', _time_text(_booking_start(b, s)),
      'readyTime', _time_text(b.ready_min),
      'firstTime', _time_text(ceil((_booking_start(b, s) * 60 + _pizza_seconds(s))::numeric / 60)::int),
      'arrival', _time_text(ceil((_booking_start(b, s) * 60 + _pizza_seconds(s))::numeric / 60)::int - s.arrival_min),
      'sittingEnd', case when b.mode = 'here' then _time_text(ceil((_booking_start(b, s) * 60 + _pizza_seconds(s))::numeric / 60)::int - s.arrival_min + s.sitting_min) end,
      'count', b.count, 'mode', b.mode, 'guests', b.guests, 'queue', true)
  else jsonb_build_object('id', b.id, 'date', b.date, 'time', _time_text(b.ready_min),
    'arrival', _time_text(b.ready_min - s.arrival_min),
    'sittingEnd', case when b.mode = 'here' then _time_text(b.ready_min - s.arrival_min + s.sitting_min) end,
    'count', b.count, 'mode', b.mode, 'guests', b.guests) end
$$;

create or replace function api_availability(p jsonb) returns jsonb
language plpgsql as $$
declare
  s settings;
  v_mode text := _mode(p);
begin
  select * into s from settings where id = 1;
  return _availability(_date(p ->> 'date'), _int(p -> 'count', 1, _count_max(s), 'Välj hur många pizzor (1–' || _count_max(s) || ').'), v_mode,
    case when v_mode = 'here' then _int(p -> 'guests', 1, s.max_guests) else 0 end, _now(p));
end $$;

create or replace function api_email_state(p jsonb) returns jsonb
language sql stable as $$
  select jsonb_build_object('booking', (select to_jsonb(b) from bookings b where b.id = (p ->> 'id')::uuid),
    'outbox', (select to_jsonb(e) - 'payload' || jsonb_build_object('hasPayload', e.payload is not null)
               from booking_emails e where e.booking_id = (p ->> 'id')::uuid),
    'settings', (select jsonb_build_object('arrival', arrival_min, 'sitting', sitting_min,
                   'pizzaSec', case when pizza_min is not null then coalesce(pizza_sec, pizza_min * 60) end) from settings where id = 1))
$$;

create or replace function api_create_booking(p jsonb) returns jsonb
language plpgsql as $$
declare
  s settings;
  v_key uuid := _uuid(p -> 'key', 'Bokningen behöver en giltig referens. Ladda om sidan.');
  v_date date := _date(p ->> 'date');
  v_mode text := _mode(p);
  v_count int; v_guests int;
  v_name text; v_email text; v_phone text;
  v_old bookings; v_new bookings;
  v_av jsonb; v_slot jsonb;
  v_staff boolean := (p ->> 'actor') is not null;
  v_actor staff;
begin
  select * into s from settings where id = 1;
  if v_staff then v_actor := _actor(p, 'staff'); end if;
  v_count := _int(p -> 'count', 1, _count_max(s), 'Välj hur många pizzor (1–' || _count_max(s) || ').');
  v_guests := case when v_mode = 'here' then _int(p -> 'guests', 1, s.max_guests) else 0 end;
  v_name := _text(p #> '{contact,name}', 2, 100, 'Skriv ditt namn.');
  v_phone := _text(p #> '{contact,phone}', 8, 30, 'Skriv ett giltigt telefonnummer.');
  if v_staff and coalesce(btrim(p #>> '{contact,email}'), '') = '' then
    v_email := '';
  else
    v_email := lower(_text(p #> '{contact,email}', 5, 180, 'Skriv en giltig e-postadress.'));
    if v_email !~* '^[^\s@<>,;:"\\]+@[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$' or position('..' in v_email) > 0 then
      perform _fail(400, 'Skriv en giltig e-postadress.');
    end if;
  end if;
  if v_phone !~ '^(\+|00)?[0-9\s().-]{8,24}$' then perform _fail(400, 'Skriv ett giltigt telefonnummer.'); end if;

  perform _lock_day(v_date);

  select * into v_old from bookings where request_key = v_key;
  -- Skydd mot massbokningar: högst 3 aktiva webbokningar per telefon eller e-post och dag.
  if v_old.id is null and not v_staff and (select count(*) from bookings where date = v_date and source = 'web' and status <> 'cancelled'
      and (email = v_email or regexp_replace(phone, '\D', '', 'g') = regexp_replace(v_phone, '\D', '', 'g'))) >= 3 then
    perform _fail(409, 'Du har redan flera bokningar den här dagen. Ring oss på 0340–827 75 om du behöver fler.');
  end if;
  if v_old.id is not null then
    if v_old.date <> v_date or v_old.count <> v_count or v_old.mode <> v_mode or v_old.guests <> v_guests
       or v_old.email <> v_email or v_old.phone <> v_phone or _time_text(_booking_start(v_old, s)) <> (p ->> 'time') then
      perform _fail(409, 'Referensen hör redan till en annan bokning.');
    end if;
    return _confirmation(v_old, s);
  end if;

  -- Personal får lägga in bokningar bakåt i tiden samma dag (t.ex. telefon), men taket gäller ändå.
  v_av := _availability(v_date, v_count, v_mode, v_guests, _now(p), not v_staff);
  select x into v_slot from jsonb_array_elements(v_av -> 'slots') x
    where x ->> 'time' = p ->> 'time' and (x ->> 'bookable')::boolean;
  if v_slot is null then perform _fail(409, 'Tiden är inte längre ledig. Välj en annan tid.'); end if;

  perform _ensure_day(v_date);
  insert into bookings (request_key, date, ready_min, count, guests, mode, name, email, phone, source, created_by)
    values (v_key, v_date, coalesce((v_slot ->> 'ready')::int, (v_slot ->> 'minute')::int), v_count, v_guests, v_mode, v_name, v_email, v_phone,
            case when v_staff then 'staff' else 'web' end, case when v_staff then v_actor.name end)
    returning * into v_new;
  perform _audit(v_date, coalesce(v_actor.name, 'guest'), 'booking_created', v_new.id::text,
    jsonb_build_object('count', v_count, 'mode', v_mode, 'time', p ->> 'time'));
  if v_email <> '' then
    insert into booking_emails (booking_id) values (v_new.id);
  end if;
  return _confirmation(v_new, s);
end $$;

create or replace function api_admin_settings(p jsonb) returns jsonb
language plpgsql as $$
declare
  a staff;
  v jsonb := p -> 'settings';
  v_rows int;
  v_date date;
  v_days int[];
begin
  if p ->> 'action' is null or p ->> 'action' = 'get' then
    a := _actor(p, 'staff');
    return _settings_json();
  end if;
  a := _actor(p, 'admin');
  if p ->> 'action' = 'save' then
    if jsonb_typeof(v -> 'openWeekdays') is distinct from 'array' then perform _fail(400, 'Välj vilka dagar ni har öppet.'); end if;
    select array_agg(_int(x, 0, 6, 'Välj vilka dagar ni har öppet.')) into v_days from jsonb_array_elements(v -> 'openWeekdays') x;
    if v_days is null or exists (select 1 from unnest(v_days) d where d not between 0 and 6) then perform _fail(400, 'Välj vilka dagar ni har öppet.'); end if;
    begin
      update settings set
        slot_cap = _int(v -> 'slotCap', 1, 100), hour_cap = _int(v -> 'hourCap', 1, 500), seats = _int(v -> 'seats', 0, 500),
        sitting_min = _int(v -> 'sittingMin', 15, 240), arrival_min = _int(v -> 'arrivalMin', 0, 60),
        horizon_days = _int(v -> 'horizonDays', 1, 365), max_count = _int(v -> 'maxCount', 1, 50), max_guests = _int(v -> 'maxGuests', 1, 500),
        open_weekdays = v_days,
        lunch_first = _int(v -> 'lunchFirst', 0, 1439), lunch_last = _int(v -> 'lunchLast', 0, 1439),
        dinner_first = _int(v -> 'dinnerFirst', 0, 1439), dinner_last = _int(v -> 'dinnerLast', 0, 1439),
        avg_pizza_price = _int(v -> 'avgPizzaPrice', 0, 10000), waste_cost = _int(v -> 'wasteCost', 0, 10000),
        slot_min = case when v ? 'slotMin' then _int(v -> 'slotMin', 5, 60, 'Tidsluckan ska vara 5–60 minuter.') else slot_min end,
        sit_after_close = case when v ? 'sitAfterClose' then _bool(v -> 'sitAfterClose', 'Välj om gäster får sitta efter stängning.') else sit_after_close end,
        pizza_min = case when v ? 'pizzaMin' then nullif(ceil(_pizza_minutes(v -> 'pizzaMin'))::int, 0) else pizza_min end,
        pizza_sec = case when v ? 'pizzaMin' then nullif(round(_pizza_minutes(v -> 'pizzaMin') * 60)::int, 0) else pizza_sec end,
        booking_gap_min = case when v ? 'bookingGapMin' then _int(v -> 'bookingGapMin', 0, 60, 'Andrum mellan bokningar ska vara 0–60 minuter.') else booking_gap_min end,
        version = version + 1, updated_at = now()
      where id = 1 and version = _int(v -> 'version', 0, 2147483647);
    exception when check_violation then
      perform _fail(400, 'Tiderna går inte ihop. Lunch måste sluta före middag, och alla tider ska vara hela kvartar.');
    end;
    get diagnostics v_rows = row_count;
    if v_rows = 0 then perform _fail(409, 'Inställningarna har ändrats av någon annan. Uppdatera och försök igen.'); end if;
    perform _audit(_local_date(now()), a.name, 'settings_saved', 'settings', v);
  elsif p ->> 'action' = 'close_date' then
    v_date := _date(p ->> 'date');
    perform _lock_day(v_date);
    insert into closed_dates (date, reason, created_by)
      values (v_date, coalesce(_text(coalesce(p -> 'reason', '""'), 0, 200, 'Anledningen är för lång.'), ''), a.name)
      on conflict (date) do update set reason = excluded.reason;
    perform _audit(v_date, a.name, 'date_closed', v_date::text, jsonb_build_object('reason', p ->> 'reason',
      'activeBookings', (select count(*) from bookings where date = v_date and status in ('confirmed', 'checked_in'))));
  elsif p ->> 'action' = 'reopen_date' then
    v_date := _date(p ->> 'date');
    delete from closed_dates where date = v_date;
    perform _audit(v_date, a.name, 'date_reopened', v_date::text, '{}');
  else
    perform _fail(400, 'Välj en giltig åtgärd.');
  end if;
  return _settings_json();
end $$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and (p.proname like 'api\_%' or p.proname like '\_%') loop
    execute format('revoke all on function %s from public', f.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on function %s from anon', f.sig); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on function %s from authenticated', f.sig); end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on all tables in schema public from anon, authenticated';
  end if;
end $$;
