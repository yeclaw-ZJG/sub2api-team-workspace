-- Numeric placeholders are replaced with validated integer IDs by install.py.
CREATE VIEW team_core.api_keys AS
 SELECT id,user_id,key,name,group_id,status,created_at,updated_at,deleted_at,expires_at,
        ip_whitelist,ip_blacklist,quota,quota_used,rate_limit_5h,rate_limit_1d,rate_limit_7d
 FROM public.api_keys WHERE user_id = @USER_ID@ WITH LOCAL CHECK OPTION;
CREATE VIEW team_core.users AS
 SELECT id,status,deleted_at,@RESTRICT_GROUPS@ AS restrict_public_groups
 FROM public.users WHERE id = @USER_ID@;
CREATE VIEW team_core.groups AS
 SELECT id,name,status,deleted_at,subscription_type,is_exclusive,@GROUP_RULES@ AS model_allowlist
 FROM public.groups WHERE id IN (@GROUP_IDS@);
CREATE VIEW team_core.user_allowed_groups AS
 SELECT user_id,group_id FROM public.user_allowed_groups WHERE user_id = @USER_ID@ AND group_id IN (@GROUP_IDS@);
CREATE VIEW team_core.user_subscriptions AS
 SELECT user_id,group_id,status,deleted_at,expires_at FROM public.user_subscriptions
 WHERE user_id = @USER_ID@ AND group_id IN (@GROUP_IDS@);
