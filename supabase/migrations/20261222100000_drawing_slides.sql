-- Folientyp "Zeichnen". Der Begriff liegt nie in presentations.data.
create table public.teacher_drawing_terms (
  presentation_id uuid not null references public.presentations(id) on delete cascade,
  slide_id uuid not null,
  term text not null check (char_length(btrim(term)) between 1 and 200),
  primary key (presentation_id, slide_id));
alter table public.teacher_drawing_terms enable row level security;
revoke all on public.teacher_drawing_terms from anon;
grant select, insert, update, delete on public.teacher_drawing_terms to authenticated;
create policy drawing_terms_owner on public.teacher_drawing_terms for all to authenticated
  using (public.is_plexia_teacher() and exists (select 1 from public.presentations p where p.id = presentation_id and p.owner_id = auth.uid()))
  with check (public.is_plexia_teacher() and exists (select 1 from public.presentations p where p.id = presentation_id and p.owner_id = auth.uid()));

create table plexia_private.drawing_rounds (
  session_id uuid not null references public.class_sessions(id) on delete cascade,
  slide_id uuid not null,
  drawer_id uuid not null,
  drawer_name text not null,
  term text not null,
  strokes jsonb not null default '[]',
  ends_at timestamptz not null,
  primary key (session_id, slide_id));
create table plexia_private.drawing_guesses (
  id bigint generated always as identity primary key,
  session_id uuid not null,
  slide_id uuid not null,
  user_id uuid not null,
  nickname text not null,
  guess text not null,
  correct boolean not null,
  points integer not null default 0,
  created_at timestamptz not null default clock_timestamp(),
  foreign key (session_id, slide_id) references plexia_private.drawing_rounds on delete cascade);
create index drawing_guesses_idx on plexia_private.drawing_guesses(session_id, slide_id, user_id);
alter table plexia_private.drawing_rounds enable row level security;
alter table plexia_private.drawing_guesses enable row level security;
revoke all on plexia_private.drawing_rounds, plexia_private.drawing_guesses from public, anon, authenticated, service_role;

create function plexia_private.normalize_guess(t text) returns text language sql immutable as $$
  select regexp_replace(regexp_replace(lower(btrim(t)), '^(der|die|das|ein|eine|einen)\s+', ''), '[[:space:][:punct:]]', '', 'g')
$$;

-- 'teacher' | 'student' | Fehler. Schreibende Aufrufe verlangen die aktuell laufende Zeichenfolie.
create function plexia_private.drawing_role(p_session uuid, p_slide uuid, p_active boolean)
returns text language plpgsql security definer set search_path = pg_catalog, public as $$
declare s public.class_sessions%rowtype; sl jsonb; who text;
begin
  select * into s from public.class_sessions where id = p_session;
  if s.owner_id = auth.uid() and public.is_plexia_teacher() then who := 'teacher';
  elsif public.is_plexia_student() and public.is_session_participant(p_session) then who := 'student';
  else raise exception 'Not authorized' using errcode = '42501';
  end if;
  select p.data -> 'slides' -> s.current_slide_index into sl from public.presentations p where p.id = s.presentation_id;
  if sl ->> 'id' is distinct from p_slide::text or sl ->> 'type' is distinct from 'drawing'
     or (p_active and (s.status <> 'live' or s.activity_status <> 'running')) then
    raise exception 'Die Zeichenfolie ist gerade nicht aktiv.' using errcode = '55000';
  end if;
  return who;
end $$;

create function public.drawing_start(p_session_id uuid, p_slide_id uuid)
returns void language plpgsql security definer set search_path = pg_catalog, public, plexia_private as $$
declare t text; who record; previous uuid;
begin
  if plexia_private.drawing_role(p_session_id, p_slide_id, true) <> 'teacher' then raise exception 'Not authorized' using errcode = '42501'; end if;
  select d.term into t from public.class_sessions cs join public.teacher_drawing_terms d
    on d.presentation_id = cs.presentation_id where cs.id = p_session_id and d.slide_id = p_slide_id;
  if t is null then raise exception 'Für diese Folie ist kein Begriff gespeichert.'; end if;
  select drawer_id into previous from plexia_private.drawing_rounds where session_id = p_session_id and slide_id = p_slide_id;
  -- Beim erneuten Auslosen möglichst jemand anderen wählen.
  select user_id, nickname into who from public.session_participants where session_id = p_session_id
    order by (user_id is not distinct from previous), random() limit 1;
  if who.user_id is null then raise exception 'Noch niemand beigetreten.'; end if;
  delete from plexia_private.drawing_rounds where session_id = p_session_id and slide_id = p_slide_id;
  insert into plexia_private.drawing_rounds(session_id, slide_id, drawer_id, drawer_name, term, ends_at)
    values (p_session_id, p_slide_id, who.user_id, who.nickname, t, clock_timestamp() + interval '60 seconds');
end $$;

create function public.drawing_stop(p_session_id uuid, p_slide_id uuid)
returns void language plpgsql security definer set search_path = pg_catalog, public, plexia_private as $$
begin
  if plexia_private.drawing_role(p_session_id, p_slide_id, false) <> 'teacher' then raise exception 'Not authorized' using errcode = '42501'; end if;
  update plexia_private.drawing_rounds set ends_at = least(ends_at, clock_timestamp()) where session_id = p_session_id and slide_id = p_slide_id;
end $$;

create function public.drawing_state(p_session_id uuid, p_slide_id uuid)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public, plexia_private as $$
declare who text; r plexia_private.drawing_rounds%rowtype; done boolean; mine boolean;
begin
  who := plexia_private.drawing_role(p_session_id, p_slide_id, false);
  select * into r from plexia_private.drawing_rounds where session_id = p_session_id and slide_id = p_slide_id;
  if not found then return null; end if;
  done := clock_timestamp() >= r.ends_at;
  mine := r.drawer_id = auth.uid();
  return jsonb_build_object(
    'drawerName', r.drawer_name,
    'isDrawer', mine,
    'done', done,
    'remainingMs', greatest(0, round(extract(epoch from (r.ends_at - clock_timestamp())) * 1000)),
    -- Die Lehrkraftansicht wird projiziert: auch sie sieht den Begriff erst bei der Auflösung.
    'term', case when done or mine then r.term end,
    'strokes', case when who = 'teacher' or mine then r.strokes else '[]'::jsonb end,
    'solved', exists (select 1 from plexia_private.drawing_guesses g where g.session_id = p_session_id and g.slide_id = p_slide_id and g.user_id = auth.uid() and g.correct),
    'wrong', coalesce((select jsonb_agg(jsonb_build_object('id', w.id, 'nickname', w.nickname, 'guess', w.guess) order by w.id)
       from (select * from plexia_private.drawing_guesses g where g.session_id = p_session_id and g.slide_id = p_slide_id and not g.correct order by g.id desc limit 14) w), '[]'),
    'winners', coalesce((select jsonb_agg(jsonb_build_object('nickname', g.nickname, 'points', g.points) order by g.id)
       from plexia_private.drawing_guesses g where g.session_id = p_session_id and g.slide_id = p_slide_id and g.correct), '[]'));
end $$;

create function public.drawing_save_strokes(p_session_id uuid, p_slide_id uuid, p_strokes jsonb)
returns void language plpgsql security definer set search_path = pg_catalog, public, plexia_private as $$
begin
  perform plexia_private.drawing_role(p_session_id, p_slide_id, true);
  if jsonb_typeof(p_strokes) <> 'array' or octet_length(p_strokes::text) > 400000 then raise exception 'Zeichnung zu groß.'; end if;
  update plexia_private.drawing_rounds set strokes = p_strokes
    where session_id = p_session_id and slide_id = p_slide_id and drawer_id = auth.uid()
      and clock_timestamp() < ends_at + interval '2 seconds';
end $$;

create function public.drawing_guess(p_session_id uuid, p_slide_id uuid, p_guess text)
returns boolean language plpgsql security definer set search_path = pg_catalog, public, plexia_private as $$
declare r plexia_private.drawing_rounds%rowtype; nick text; ok boolean; left_s numeric; g text := left(btrim(p_guess), 40);
begin
  if plexia_private.drawing_role(p_session_id, p_slide_id, true) <> 'student' then raise exception 'Not authorized' using errcode = '42501'; end if;
  -- Zeilensperre: serialisiert Tipps (Rundenende, Doppelwertung, Tempo-Limit).
  select * into r from plexia_private.drawing_rounds where session_id = p_session_id and slide_id = p_slide_id for update;
  left_s := extract(epoch from (r.ends_at - clock_timestamp()));
  if r.drawer_id is null or r.drawer_id = auth.uid() or left_s <= 0 or coalesce(g, '') = '' then raise exception 'Raten ist gerade nicht möglich.'; end if;
  if exists (select 1 from plexia_private.drawing_guesses x where x.session_id = p_session_id and x.slide_id = p_slide_id and x.user_id = auth.uid() and x.correct) then return true; end if;
  if exists (select 1 from plexia_private.drawing_guesses x where x.session_id = p_session_id and x.slide_id = p_slide_id and x.user_id = auth.uid() and x.created_at > clock_timestamp() - interval '1 second') then
    raise exception 'Nicht so schnell – warte kurz.';
  end if;
  -- Mehrere gültige Schreibweisen: mit Komma trennen.
  ok := exists (select 1 from unnest(string_to_array(r.term, ',')) t where plexia_private.normalize_guess(t) <> '' and plexia_private.normalize_guess(t) = plexia_private.normalize_guess(g));
  select nickname into nick from public.session_participants where session_id = p_session_id and user_id = auth.uid();
  insert into plexia_private.drawing_guesses(session_id, slide_id, user_id, nickname, guess, correct, points)
    values (p_session_id, p_slide_id, auth.uid(), nick, g, ok, case when ok then 500 + round(500 * least(left_s / 60, 1))::integer else 0 end);
  -- Haben alle geraten, endet die Runde sofort.
  if ok and not exists (select 1 from public.session_participants sp where sp.session_id = p_session_id and sp.user_id <> r.drawer_id
      and not exists (select 1 from plexia_private.drawing_guesses x where x.session_id = p_session_id and x.slide_id = p_slide_id and x.user_id = sp.user_id and x.correct)) then
    update plexia_private.drawing_rounds set ends_at = clock_timestamp() where session_id = p_session_id and slide_id = p_slide_id;
  end if;
  return ok;
end $$;

revoke all on function plexia_private.drawing_role(uuid,uuid,boolean), plexia_private.normalize_guess(text) from public, anon, authenticated;
revoke all on function public.drawing_start(uuid,uuid), public.drawing_stop(uuid,uuid), public.drawing_state(uuid,uuid), public.drawing_save_strokes(uuid,uuid,jsonb), public.drawing_guess(uuid,uuid,text) from public, anon;
grant execute on function public.drawing_start(uuid,uuid), public.drawing_stop(uuid,uuid), public.drawing_state(uuid,uuid), public.drawing_save_strokes(uuid,uuid,jsonb), public.drawing_guess(uuid,uuid,text) to authenticated;

-- Rangliste: Zeichenpunkte dazurechnen.
create or replace function public.get_session_ranking(p_session_id uuid)
returns table(nickname text, avatar text, correct_count bigint, points bigint, streak integer)
language plpgsql security definer set search_path = pg_catalog, public, plexia_private, auth as $$
declare permitted boolean; candidate record;
begin
  if auth.uid() is null then raise exception 'Not authorized' using errcode = '42501'; end if;
  select ((s.owner_id = auth.uid() and public.is_plexia_teacher()) or
    (public.is_plexia_student() and public.is_session_participant(s.id)
      and p.data -> 'slides' -> s.current_slide_index ->> 'type' = 'results'))
    into permitted from public.class_sessions s join public.presentations p on p.id = s.presentation_id
    where s.id = p_session_id;
  if not coalesce(permitted, false) then raise exception 'Not authorized' using errcode = '42501'; end if;
  -- Reconcile old or previously keyless valid submissions without trusting clients.
  for candidate in select r.id from public.student_responses r
    where r.session_id = p_session_id and not exists
      (select 1 from plexia_private.quiz_grades g where g.response_id = r.id)
    order by r.id for update of r
  loop
    perform plexia_private.grade_submitted_response(candidate.id);
  end loop;
  return query
  with q as (
    select m.slide_id, s.ord from plexia_private.session_quiz_material m
    join public.class_sessions cs on cs.id = m.session_id
    join public.presentations p on p.id = cs.presentation_id
    cross join lateral jsonb_array_elements(p.data->'slides') with ordinality s(sl, ord)
    where m.session_id = p_session_id and (cardinality(m.correct_indices) > 0 or exists (select 1 from public.teacher_quiz_extra_keys e where e.presentation_id = cs.presentation_id and e.slide_id = m.slide_id)) and s.sl->>'id' = m.slide_id::text
  ), a as (
    select sp.user_id, sp.nickname as nick, sp.avatar as av, q.ord,
      coalesce(g.is_correct, false) as ok, coalesce(g.points, 0) as pts
    from public.session_participants sp
    left join q on true
    left join public.student_responses r on r.session_id = sp.session_id and r.participant_id = sp.user_id and r.slide_id = q.slide_id
    left join plexia_private.quiz_grades g on g.response_id = r.id
    where sp.session_id = p_session_id
  ), b as (
    select *, count(*) filter (where not ok) over (partition by user_id order by ord) as grp from a
  ), c as (
    select *, case when ok then count(*) filter (where ok) over (partition by user_id, grp order by ord) else 0 end as run from b
  )
  select c.nick, c.av, count(*) filter (where c.ok) + (select count(*) from plexia_private.drawing_guesses d where d.session_id = p_session_id and d.user_id = c.user_id and d.correct),
    (sum(c.pts + case when c.ok then least(c.run - 1, 5) * 100 else 0 end)
      + (select coalesce(sum(d.points), 0) from plexia_private.drawing_guesses d where d.session_id = p_session_id and d.user_id = c.user_id))::bigint,
    coalesce((array_agg(c.run order by c.ord desc))[1], 0)::integer
  from c group by c.user_id, c.nick, c.av
  order by 4 desc, 1 asc, c.user_id;
end $$;
