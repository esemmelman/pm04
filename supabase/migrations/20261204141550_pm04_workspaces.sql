create table public.pm04_workspaces (
  user_id uuid primary key references auth.users(id) on delete cascade,
  content jsonb not null check (jsonb_typeof(content) = 'object'),
  revision bigint not null default 1 check (revision > 0)
);

alter table public.pm04_workspaces enable row level security;

revoke all on public.pm04_workspaces from public, anon, authenticated;
grant select on public.pm04_workspaces to authenticated;
grant update (content, revision) on public.pm04_workspaces to authenticated;

create policy "Owner reads pm04 workspace"
  on public.pm04_workspaces for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "Owner updates pm04 workspace"
  on public.pm04_workspaces for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
