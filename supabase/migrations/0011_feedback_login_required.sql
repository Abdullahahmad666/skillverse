-- ============================================================
-- SkillVerse — feedback: require login + stricter anti-spam
-- Run after 0010.
--
-- Changes to submit_feedback (the floating feedback widget, NOT the public
-- reviews wall):
--   * Must be signed in — every feedback is now attributable to a user_id
--     (anonymous submissions are rejected, and anon loses execute rights).
--   * Rate limit tightened from 5/hour to at most ONE per hour PER ACCOUNT
--     AND ONE per hour PER IP, so a single person (or a single network) can't
--     flood feedback, even across multiple accounts.
-- ============================================================

create or replace function public.submit_feedback(p_page text, p_rating int, p_message text default null)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_message  text;
  v_user_key text;
  v_ip       text;
  v_ip_key   text;
begin
  -- Login required: no anonymous feedback.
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

  -- At most one feedback per hour per account AND per IP.
  if (select count(*) from public.edge_function_calls
        where fn = 'submit_feedback' and caller = v_user_key
          and called_at > now() - interval '1 hour') >= 1 then
    raise exception 'rate_limited';
  end if;
  if (select count(*) from public.edge_function_calls
        where fn = 'submit_feedback' and caller = v_ip_key
          and called_at > now() - interval '1 hour') >= 1 then
    raise exception 'rate_limited';
  end if;

  if p_rating is null or p_rating < 1 or p_rating > 5 then
    raise exception 'invalid_input';
  end if;
  v_message := nullif(public.clean_text(p_message, 1000), '');

  insert into public.feedback (user_id, page, rating, message)
  values (auth.uid(), public.clean_text(p_page, 80), p_rating, v_message);

  -- Record the attempt under both keys so the limits above are enforced.
  insert into public.edge_function_calls (fn, caller)
  values ('submit_feedback', v_user_key), ('submit_feedback', v_ip_key);
end;
$$;

-- Anonymous callers can no longer submit feedback at all.
revoke execute on function public.submit_feedback(text, int, text) from anon;
grant  execute on function public.submit_feedback(text, int, text) to authenticated;
