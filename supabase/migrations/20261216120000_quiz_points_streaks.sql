-- Kahoot-artige Wertung: 500-1000 Punkte je nach Tempo, Serienbonus +100 bis +500.
alter table plexia_private.quiz_grades add column if not exists points integer not null default 0;

create or replace function plexia_private.score_quiz_grade()
returns trigger language plpgsql security definer
set search_path = pg_catalog, public, plexia_private as $$
declare lim numeric; used numeric;
begin
  new.points := 0;
  if not new.is_correct then return new; end if;
  select (sl->'content'->>'timeLimitSeconds')::numeric,
         (sl->'content'->>'timeLimitSeconds')::numeric - extract(epoch from (cs.activity_deadline - r.created_at))
    into lim, used
    from public.student_responses r
    join public.class_sessions cs on cs.id = r.session_id
    join public.presentations p on p.id = cs.presentation_id
    cross join lateral jsonb_array_elements(p.data->'slides') sl
    where r.id = new.response_id and sl->>'id' = r.slide_id::text;
  if lim > 0 and used is not null then
    new.points := round(1000 * (1 - least(greatest(used / lim, 0), 1) / 2));
  else
    new.points := 1000;
  end if;
  return new;
end $$;
create trigger plexia_score_quiz_grade before insert on plexia_private.quiz_grades
for each row execute function plexia_private.score_quiz_grade();
update plexia_private.quiz_grades set points = 1000 where is_correct;

drop function public.get_session_ranking(uuid);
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
    where m.session_id = p_session_id and cardinality(m.correct_indices) > 0 and s.sl->>'id' = m.slide_id::text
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
  select c.nick, c.av, count(*) filter (where c.ok),
    sum(c.pts + case when c.ok then least(c.run - 1, 5) * 100 else 0 end)::bigint,
    coalesce((array_agg(c.run order by c.ord desc))[1], 0)::integer
  from c group by c.user_id, c.nick, c.av
  order by 4 desc, 1 asc, c.user_id;
end $$;
revoke all on function public.get_session_ranking(uuid) from public, anon;
grant execute on function public.get_session_ranking(uuid) to authenticated;

-- Only the supported avatar identifiers (or NULL to clear) are permitted.
