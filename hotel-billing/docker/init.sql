-- Dev-only roles. The app role has NO bypass of row level security.
CREATE ROLE hb_app LOGIN PASSWORD 'hb_app_dev' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
GRANT CONNECT ON DATABASE hotelbilling TO hb_app;
