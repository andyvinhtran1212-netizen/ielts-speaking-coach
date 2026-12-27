-- PostgREST 14 chi dat request.jwt.claims (JSON); ham cua khuon 924 doc ten cu nen auth.uid() luon rong.
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub','')::uuid $$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'role' $$;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb,'{}') $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated, service_role;
INSERT INTO auth.users(id,email) VALUES ('00000000-0000-4000-8000-000000000001','hv1@example.test') ON CONFLICT DO NOTHING;
INSERT INTO users(id,email,display_name,role,is_active,onboarding_completed,feature_flags) VALUES ('00000000-0000-4000-8000-000000000001','hv1@example.test','Học viên một','user',true,true,'{"learner_v2":true}') ON CONFLICT DO NOTHING;
INSERT INTO runtime_flags(key,enabled) VALUES ('learner_v2',true),('enrollment_orders',true) ON CONFLICT (key) DO UPDATE SET enabled=true;
