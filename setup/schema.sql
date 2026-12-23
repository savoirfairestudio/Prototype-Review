-- Prototype review: database, sharing rules and private file storage.
-- 1. Replace YOUR-EMAIL below with the email you will sign in with.
-- 2. Paste this whole file into Supabase > SQL Editor and press Run.
-- It is safe to run again later.

do $$ begin
  create temporary table if not exists setup_owner(email text);
  delete from setup_owner;
  insert into setup_owner values (lower(trim('YOUR-EMAIL')));
  if (select email from setup_owner) !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Replace YOUR-EMAIL near the top of this file with your own email address, then run it again.';
  end if;
end $$;

-- Tables -------------------------------------------------------------------
create table if not exists public.team (
  email text primary key check (email = lower(email)),
  name text
);
create table if not exists public.projects (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{4,40}$'),
  name text not null check (length(name) between 1 and 120),
  created_at timestamptz not null default now()
);
create table if not exists public.members (
  project_id text not null references public.projects on delete cascade,
  email text not null check (email = lower(email) and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  added_at timestamptz not null default now(),
  primary key (project_id, email)
);
create table if not exists public.pages (
  id text primary key,
  project_id text not null references public.projects on delete cascade,
  data jsonb not null
);
create table if not exists public.versions (
  id text primary key,
  project_id text not null references public.projects on delete cascade,
  page_id text not null,
  data jsonb not null
);
create table if not exists public.comments (
  id text primary key,
  project_id text not null references public.projects on delete cascade,
  page_id text references public.pages on delete cascade,
  author uuid not null default auth.uid(),
  author_name text not null default '',
  author_team boolean not null default false,
  closed boolean not null default false,
  created_at timestamptz not null default now(),
  data jsonb not null check (length(data::text) < 60000)
);
create table if not exists public.replies (
  id text primary key,
  project_id text not null references public.projects on delete cascade,
  comment_id text not null references public.comments on delete cascade,
  author uuid not null default auth.uid(),
  author_name text not null default '',
  author_team boolean not null default false,
  created_at timestamptz not null default now(),
  data jsonb not null check (length(data::text) < 20000)
);
-- Board column and assignees. Kept apart so clients can never read them.
create table if not exists public.triage (
  comment_id text primary key references public.comments on delete cascade,
  project_id text not null references public.projects on delete cascade,
  status text not null check (status in ('todo','doing','help','done','no')),
  who jsonb not null default '[]'
);
create index if not exists members_email on public.members (email);
create index if not exists pages_project on public.pages (project_id);
create index if not exists versions_project on public.versions (project_id);
create index if not exists comments_project on public.comments (project_id);
create index if not exists replies_project on public.replies (project_id);
create index if not exists comments_page on public.comments (page_id);
create index if not exists replies_comment on public.replies (comment_id);
create index if not exists triage_project on public.triage (project_id);

-- Who is asking? -----------------------------------------------------------
create schema if not exists app;
grant usage on schema app to authenticated;

create or replace function app.email() returns text
language sql stable security definer set search_path = '' as $$
  select lower(email) from auth.users where id = auth.uid() and email_confirmed_at is not null
$$;
create or replace function app.is_team() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.team t where t.email = app.email())
$$;
create or replace function app.can_see(p text) returns boolean
language sql stable security definer set search_path = '' as $$
  select app.is_team() or exists (select 1 from public.members m where m.project_id = p and m.email = app.email())
$$;
create or replace function public.whoami() returns boolean
language sql stable security invoker set search_path = '' as $$ select app.is_team() $$;
revoke execute on function public.whoami() from public, anon;
grant execute on function public.whoami() to authenticated;
revoke execute on all functions in schema app from public;
grant execute on function app.email(), app.is_team(), app.can_see(text) to authenticated;

-- Stamps on comments and replies, so nobody can write as someone else ------
create or replace function app.stamp() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.author := auth.uid();
    new.author_team := app.is_team();
    new.created_at := now();
    select left(coalesce(nullif(trim(u.raw_user_meta_data->>'display_name'), ''), nullif(trim(u.raw_user_meta_data->>'full_name'), ''),
      nullif(trim(u.raw_user_meta_data->>'name'), ''), split_part(u.email, '@', 1)), 60)
      into new.author_name from auth.users u where u.id = auth.uid();
    if tg_table_name = 'comments' then
      new.closed := false;
      if new.page_id is not null and not exists (select 1 from public.pages p where p.id = new.page_id and p.project_id = new.project_id) then
        raise exception 'That page is not in this project.';
      end if;
    elsif not exists (select 1 from public.comments c where c.id = new.comment_id and c.project_id = new.project_id) then
      raise exception 'That comment is not in this project.';
    end if;
  else
    new.id := old.id; new.project_id := old.project_id; new.author := old.author; new.author_name := old.author_name;
    new.author_team := old.author_team; new.created_at := old.created_at;
    if tg_table_name = 'comments' then
      new.page_id := old.page_id;
      if pg_trigger_depth() < 2 then new.closed := old.closed; end if;
    else
      new.comment_id := old.comment_id;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists stamp on public.comments;
create trigger stamp before insert or update on public.comments for each row execute function app.stamp();
drop trigger if exists stamp on public.replies;
create trigger stamp before insert or update on public.replies for each row execute function app.stamp();

-- Clients see only open or closed, worked out from the board
create or replace function app.sync_closed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.comments set closed = new.status in ('done','no') where id = new.comment_id and project_id = new.project_id;
  if not found then raise exception 'That comment is not in this project.'; end if;
  return new;
end $$;
drop trigger if exists sync_closed on public.triage;
create trigger sync_closed after insert or update on public.triage for each row execute function app.sync_closed();

-- Access rules -------------------------------------------------------------
alter table public.team enable row level security;
alter table public.projects enable row level security;
alter table public.members enable row level security;
alter table public.pages enable row level security;
alter table public.versions enable row level security;
alter table public.comments enable row level security;
alter table public.replies enable row level security;
alter table public.triage enable row level security;

revoke all on public.team, public.projects, public.members, public.pages, public.versions, public.comments, public.replies, public.triage from anon;
grant select, insert, update, delete on public.team, public.projects, public.members, public.pages, public.versions, public.comments, public.replies, public.triage to authenticated;

drop policy if exists team_read on public.team;
create policy team_read on public.team for select to authenticated using ((select app.is_team()));
drop policy if exists team_add on public.team;
create policy team_add on public.team for insert to authenticated with check ((select app.is_team()));
drop policy if exists team_name on public.team;
create policy team_name on public.team for update to authenticated using (email = (select app.email())) with check (email = (select app.email()));
drop policy if exists team_remove on public.team;
create policy team_remove on public.team for delete to authenticated using ((select app.is_team()) and email <> (select app.email()));

drop policy if exists projects_read on public.projects;
create policy projects_read on public.projects for select to authenticated using (app.can_see(id));
drop policy if exists projects_write on public.projects;
create policy projects_write on public.projects for all to authenticated using ((select app.is_team())) with check ((select app.is_team()));

drop policy if exists members_all on public.members;
create policy members_all on public.members for all to authenticated using ((select app.is_team())) with check ((select app.is_team()));

drop policy if exists pages_read on public.pages;
create policy pages_read on public.pages for select to authenticated using (app.can_see(project_id));
drop policy if exists pages_write on public.pages;
create policy pages_write on public.pages for all to authenticated using ((select app.is_team())) with check ((select app.is_team()));

drop policy if exists versions_read on public.versions;
create policy versions_read on public.versions for select to authenticated using (app.can_see(project_id));
drop policy if exists versions_write on public.versions;
create policy versions_write on public.versions for all to authenticated using ((select app.is_team())) with check ((select app.is_team()));

drop policy if exists comments_read on public.comments;
create policy comments_read on public.comments for select to authenticated using (app.can_see(project_id));
drop policy if exists comments_add on public.comments;
create policy comments_add on public.comments for insert to authenticated with check (app.can_see(project_id));
drop policy if exists comments_edit on public.comments;
create policy comments_edit on public.comments for update to authenticated using (author = (select auth.uid()) and app.can_see(project_id)) with check (author = (select auth.uid()) and app.can_see(project_id));
drop policy if exists comments_remove on public.comments;
create policy comments_remove on public.comments for delete to authenticated using ((select app.is_team()) or (author = (select auth.uid()) and app.can_see(project_id)));

drop policy if exists replies_read on public.replies;
create policy replies_read on public.replies for select to authenticated using (app.can_see(project_id));
drop policy if exists replies_add on public.replies;
create policy replies_add on public.replies for insert to authenticated with check (app.can_see(project_id));
drop policy if exists replies_edit on public.replies;
create policy replies_edit on public.replies for update to authenticated using (author = (select auth.uid()) and app.can_see(project_id)) with check (author = (select auth.uid()) and app.can_see(project_id));
drop policy if exists replies_remove on public.replies;
create policy replies_remove on public.replies for delete to authenticated using ((select app.is_team()) or (author = (select auth.uid()) and app.can_see(project_id)));

drop policy if exists triage_all on public.triage;
create policy triage_all on public.triage for all to authenticated using ((select app.is_team())) with check ((select app.is_team()));

-- Private files: <project>/v/... is uploaded by the team, <project>/c/... holds comment images
insert into storage.buckets (id, name, public, file_size_limit) values ('files', 'files', false, 52428800)
  on conflict (id) do update set public = false;
drop policy if exists review_files_read on storage.objects;
create policy review_files_read on storage.objects for select to authenticated
  using (bucket_id = 'files' and app.can_see((storage.foldername(name))[1]));
drop policy if exists review_files_add on storage.objects;
create policy review_files_add on storage.objects for insert to authenticated
  with check (bucket_id = 'files' and ((select app.is_team()) or ((storage.foldername(name))[2] = 'c' and app.can_see((storage.foldername(name))[1]))));
drop policy if exists review_files_remove on storage.objects;
create policy review_files_remove on storage.objects for delete to authenticated
  using (bucket_id = 'files' and ((select app.is_team()) or (owner_id = (select auth.uid())::text and app.can_see((storage.foldername(name))[1]))));

-- Live updates -------------------------------------------------------------
do $$ declare t text; begin
  foreach t in array array['projects','pages','comments','replies','triage'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

insert into public.team (email) select email from setup_owner on conflict do nothing;
select 'Ready. ' || email || ' is on the team.' as result from public.team order by email;
