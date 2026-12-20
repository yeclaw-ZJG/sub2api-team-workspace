-- Fresh dedicated database only. The application has no connection to the original installation.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

CREATE TABLE public.users (
 id bigint GENERATED ALWAYS AS IDENTITY (START WITH 71) PRIMARY KEY, role text NOT NULL DEFAULT 'user',
 status text NOT NULL DEFAULT 'active', deleted_at timestamptz,
 restrict_public_groups boolean NOT NULL DEFAULT false
);
CREATE TABLE public.groups (
 id bigint GENERATED ALWAYS AS IDENTITY (START WITH 31) PRIMARY KEY,
 code text NOT NULL UNIQUE, name varchar(100) NOT NULL UNIQUE, description text NOT NULL DEFAULT '',
 position integer NOT NULL, requires_grant boolean NOT NULL DEFAULT false,
 status text NOT NULL DEFAULT 'active', deleted_at timestamptz,
 subscription_type text NOT NULL DEFAULT 'standard', is_exclusive boolean NOT NULL DEFAULT false,
 model_allowlist jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE public.api_keys (
 id bigint GENERATED ALWAYS AS IDENTITY (START WITH 501) PRIMARY KEY, user_id bigint NOT NULL REFERENCES public.users,
 key varchar(96) NOT NULL UNIQUE, name varchar(100) NOT NULL,
 group_id bigint NOT NULL REFERENCES public.groups, status varchar(32) NOT NULL DEFAULT 'active',
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 deleted_at timestamptz, expires_at timestamptz, last_used_at timestamptz,
 ip_whitelist jsonb DEFAULT '[]',ip_blacklist jsonb DEFAULT '[]',
 quota numeric NOT NULL DEFAULT 0,quota_used numeric NOT NULL DEFAULT 0,
 rate_limit_5h numeric NOT NULL DEFAULT 0,rate_limit_1d numeric NOT NULL DEFAULT 0,
 rate_limit_7d numeric NOT NULL DEFAULT 0
);
CREATE TABLE public.user_allowed_groups (
 user_id bigint NOT NULL REFERENCES public.users, group_id bigint NOT NULL REFERENCES public.groups, PRIMARY KEY(user_id,group_id)
);
CREATE TABLE public.user_subscriptions (
 user_id bigint NOT NULL REFERENCES public.users,group_id bigint NOT NULL REFERENCES public.groups,
 status text NOT NULL, deleted_at timestamptz, expires_at timestamptz
);
CREATE TABLE public.usage_logs (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, event_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(), user_id bigint NOT NULL REFERENCES public.users,
 api_key_id bigint NOT NULL REFERENCES public.api_keys, account_id bigint NOT NULL DEFAULT 1,
 requested_model text NOT NULL, model text, upstream_model text, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 input_tokens bigint NOT NULL DEFAULT 0,output_tokens bigint NOT NULL DEFAULT 0,cache_read_tokens bigint NOT NULL DEFAULT 0,
 cache_creation_tokens bigint NOT NULL DEFAULT 0, user_agent text NOT NULL DEFAULT '',
 total_cost numeric, actual_cost numeric, billing_basis text DEFAULT 'fixture', price_version text DEFAULT '1',
 CHECK (total_cost>=0 AND input_tokens>=0 AND output_tokens>=0 AND cache_read_tokens>=0 AND cache_creation_tokens>=0)
);
CREATE INDEX usage_logs_account ON public.usage_logs(user_id,id);
CREATE INDEX usage_logs_at ON public.usage_logs(created_at);
CREATE INDEX usage_logs_user ON public.usage_logs(api_key_id,created_at);
-- Offline test data only. These rows are never created in a Sub2 database.
INSERT INTO public.users DEFAULT VALUES;
INSERT INTO public.groups(code,name,description,position) VALUES
 ('text','通用对话','日常文本模型',10),('image','图像生成','图像工具专用',20),('advanced','高级模型','授权后可选',30);
INSERT INTO public.users DEFAULT VALUES;
INSERT INTO public.groups(code,name,position) VALUES('other','未接入分组',40);

CREATE TABLE public.auth_cache_invalidation_outbox (
 id bigserial PRIMARY KEY, cache_key char(64) NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION public.enqueue_auth_cache_invalidation(raw_key text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO auth_cache_invalidation_outbox(cache_key) VALUES (encode(sha256(convert_to(raw_key,'UTF8')),'hex'));
END $$;
CREATE FUNCTION public.enqueue_api_key_auth_cache_invalidation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM enqueue_auth_cache_invalidation(OLD.key);
 RETURN NULL;
END $$;
CREATE TRIGGER trg_api_keys_auth_cache_invalidation AFTER UPDATE OR DELETE ON public.api_keys
 FOR EACH ROW EXECUTE FUNCTION public.enqueue_api_key_auth_cache_invalidation();
