-- ============================================================
-- SkillVerse — public reviews: require login + stricter anti-spam
-- Run after 0011.
--
-- The wall stays PUBLICLY READABLE (RLS select policy from 0008 unchanged),
-- but POSTING a review now requires a signed-in account, and is limited to at
-- most ONE per hour per account AND per IP — stopping spam accounts from
-- flooding the wall. Mirrors the feedback rule from 0011.
-- ============================================================

create or replace function public.submit_review(p_name text, p_rating int, p_message text)
returns public.reviews
language plpgsql security definer set search_path = public
as $$
declare
  v_name     text := public.clean_text(p_name, 60);
  v_message  text := public.clean_text(p_message, 1000);
  v_user_key text;
  v_ip       text;
  v_ip_key   text;
  v_row      public.reviews;
begin
  -- Login required so every review is attributable to a user.
  if auth.uid() is null then
    raise exception 'not_authenticated';
  end if;

  v_user_key := 'user:' || auth.uid()::text;
  begin
    v_ip := split_part(
      coalesce(current_setting('request.headers', true)::json ->> 'x-forwarded-for', ''),
      ',', 1);
  exception when others then
    v_ip := '';
  end;
  v_ip_key := 'ip:' || coalesce(nullif(trim(v_ip), ''), 'unknown');

  -- At most one review per hour per account AND per IP.
  if (select count(*) from public.edge_function_calls
        where fn = 'submit_review' and caller = v_user_key
          and called_at > now() - interval '1 hour') >= 1 then
    raise exception 'rate_limited';
  end if;
  if (select count(*) from public.edge_function_calls
        where fn = 'submit_review' and caller = v_ip_key
          and called_at > now() - interval '1 hour') >= 1 then
    raise exception 'rate_limited';
  end if;

  if p_rating is null or p_rating < 1 or p_rating > 5 then
    raise exception 'invalid_input';
  end if;
  if char_length(v_name) < 2 or char_length(v_message) < 4 then
    raise exception 'invalid_input';
  end if;

  insert into public.reviews (user_id, display_name, rating, message)
  values (auth.uid(), v_name, p_rating, v_message)
  returning * into v_row;

  insert into public.edge_function_calls (fn, caller)
  values ('submit_review', v_user_key), ('submit_review', v_ip_key);

  return v_row;
end;
$$;

-- Anonymous callers can no longer submit reviews.
revoke execute on function public.submit_review(text, int, text) from anon;
grant  execute on function public.submit_review(text, int, text) to authenticated;
