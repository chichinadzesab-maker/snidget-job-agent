-- handle_new_user() only runs as the auth.users trigger; nobody should call it over the REST API.
revoke execute on function public.handle_new_user() from public, anon, authenticated;
