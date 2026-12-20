-- This function accepts a single bearer credential, and returns only decision inputs.
CREATE FUNCTION team_portal.authorize_call(credential text, client_ip inet)
RETURNS TABLE(key_id bigint,employee_id bigint,project_id uuid,group_id bigint,policy jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='pg_catalog'
AS $$
 SELECT k.id,acl.employee_id,acl.project_id,k.group_id,a.policy
 FROM team_core.api_keys k
 JOIN team_portal.model_acl_keys acl ON acl.key_id=k.id AND acl.active AND acl.employee_id IS NOT NULL
 JOIN team_core.api_keys root ON root.id=acl.root_id AND root.user_id=k.user_id
 JOIN team_portal.model_acl a ON a.singleton
 WHERE k.key=credential AND team_keys.usable_key(k,client_ip) AND team_keys.usable_key(root,client_ip)
   AND EXISTS(SELECT FROM team_keys.groups_for(root.id) g WHERE g.id=k.group_id)
   AND EXISTS(SELECT FROM team_portal.progress WHERE refreshed>now()-interval '2 minutes')
$$;
