-- Restrict both the Sub2 user and the portal's list of issued keys.
-- Keep departed employees in historical billing even after their keys are disabled.
CREATE VIEW team_core.usage_logs WITH (security_barrier=true) AS
 SELECT u.id,u.created_at,u.api_key_id,u.requested_model,u.model,u.upstream_model,
        u.input_tokens,u.output_tokens,u.cache_creation_tokens,u.cache_read_tokens,
        u.@SOURCE@ * @UNIT_RATE@::numeric AS cost,
        CASE u.user_agent WHEN 'Team-Workspace/Chat' THEN 'chat'
                          WHEN 'Team-Workspace/Studio' THEN 'studio' ELSE '' END AS source
 FROM public.usage_logs u
 JOIN team_core.api_keys k ON k.id=u.api_key_id AND k.user_id=u.user_id
 LEFT JOIN team_core.selfserve_key_families f ON f.api_key_id=k.id
 WHERE u.user_id=@USER_ID@ AND u.created_at>=(SELECT joined_at FROM team_core.instance)
 AND EXISTS(SELECT FROM team_portal.history_people h WHERE h.root=coalesce(f.root_api_key_id,u.api_key_id));
