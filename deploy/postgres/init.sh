#!/bin/sh
# Runs once, when the data volume is empty. The same two roles as scripts/pg-cluster.ts:
# mindos_admin owns the schema (migrations, backups); mindos_app is what the API uses and is always subject to RLS.
set -eu
psql -v ON_ERROR_STOP=1 -v admin_pw="$MINDOS_ADMIN_PASSWORD" -v app_pw="$MINDOS_APP_PASSWORD" -U "$POSTGRES_USER" -d postgres <<'SQL'
create role mindos_admin login nosuperuser bypassrls password :'admin_pw';
create role mindos_app login nosuperuser nobypassrls password :'app_pw';
create database mindos owner mindos_admin;
\connect mindos
revoke create on schema public from public;
alter schema public owner to mindos_admin;
grant usage on schema public to mindos_app;
SQL
