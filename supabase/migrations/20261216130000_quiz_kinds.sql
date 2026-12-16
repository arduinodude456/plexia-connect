create table public.teacher_quiz_extra_keys (
  presentation_id uuid not null references public.presentations(id) on delete cascade,
  slide_id uuid not null, key jsonb not null, primary key (presentation_id, slide_id));
alter table public.teacher_quiz_extra_keys enable row level security;
revoke all on public.teacher_quiz_extra_keys from anon;
grant select, insert, update, delete on public.teacher_quiz_extra_keys to authenticated;
create policy extra_keys_owner on public.teacher_quiz_extra_keys for all to authenticated
  using (public.is_plexia_teacher() and exists (select 1 from public.presentations p where p.id = presentation_id and p.owner_id = auth.uid()))
  with check (public.is_plexia_teacher() and exists (select 1 from public.presentations p where p.id = presentation_id and p.owner_id = auth.uid()));

alter function plexia_private.grade_submitted_response(uuid) rename to grade_choice_response;
create function plexia_private.grade_submitted_response(p_response_id uuid)
returns boolean language plpgsql security definer set search_path = pg_catalog, public, plexia_private as $$
declare r public.student_responses%rowtype; k jsonb; v jsonb; ok boolean;
begin
  select * into r from public.student_responses where id = p_response_id;
  select e.key into k from public.class_sessions cs join public.teacher_quiz_extra_keys e
    on e.presentation_id = cs.presentation_id where cs.id = r.session_id and e.slide_id = r.slide_id;
  if k is null then return plexia_private.grade_choice_response(p_response_id); end if;
  select g.is_correct into ok from plexia_private.quiz_grades g where g.response_id = p_response_id;
  if found then return ok; end if;
  perform plexia_private.capture_quiz_material(r.session_id, r.slide_id);
  v := r.answer_json -> 'value';
  begin
    ok := case k->>'kind'
      when 'type' then exists (select 1 from jsonb_array_elements_text(k->'accepted') t where lower(btrim(t)) = lower(btrim(v #>> '{}')))
      when 'slider' then abs((v #>> '{}')::numeric - (k->>'value')::numeric) <= (k->>'tolerance')::numeric
      when 'puzzle' then v = k->'order'
      when 'pin' then sqrt(power((v->>'x')::numeric - (k->>'x')::numeric, 2) + power((v->>'y')::numeric - (k->>'y')::numeric, 2)) <= (k->>'radius')::numeric
    end;
  exception when others then ok := false;
  end;
  ok := coalesce(ok, false);
  insert into plexia_private.quiz_grades(response_id, session_id, is_correct) values (r.id, r.session_id, ok) on conflict (response_id) do nothing;
  return ok;
end $$;
revoke all on function plexia_private.grade_submitted_response(uuid) from public, anon, authenticated, service_role;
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
  select c.nick, c.av, count(*) filter (where c.ok),
    sum(c.pts + case when c.ok then least(c.run - 1, 5) * 100 else 0 end)::bigint,
    coalesce((array_agg(c.run order by c.ord desc))[1], 0)::integer
  from c group by c.user_id, c.nick, c.av
  order by 4 desc, 1 asc, c.user_id;
end $$;
