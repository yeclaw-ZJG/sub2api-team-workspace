"""The same group-scoped catalogue Sub2 offers to the owner of this Key."""
import http.client
import json
import re
from staff import ClientError
from portal import one,require,number

from config import IMAGE_GROUP,upstream
from access import verify,permitted
ID=re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._:+@/\[\]-]{0,158}')
OTHER=re.compile(r'(?:^|[-./_:])(?:image|images|imagine|video|tts|transcribe|embedding|embeddings|audio|realtime|whisper|moderation|dall-e|sora|rerank|auto-review|reserve)(?:$|[-./_:0-9])',re.I)

def resolve(c,s,ip,chosen,image=False):
    number(chosen)
    row=one(c,"""SELECT k.group_id,my_call_key(%s,%s::inet,k.id) AS value
            FROM personal_keys(%s) k WHERE k.id=%s""",s,ip,s,chosen)
    require(row,'所选 Key 不可用，请切换 Key。',404)
    require((IMAGE_GROUP is not None and row['group_id']==IMAGE_GROUP)==image,'请选择对应功能的 Key 分组。')
    return row

def discover(credential,ip):
    access=verify(credential,ip)
    conn=upstream(8)
    try:
        conn.request('GET','/v1/models',headers={'Authorization':'Bearer '+credential,'Accept':'application/json','User-Agent':'Team-Workspace/Models'})
        r=conn.getresponse()
        require(r.status==200,'暂时无法获取当前分组的模型，请检查 Key 状态或重试。',502)
        data=json.loads(r.read(2**21))
        entries=data.get('data',data.get('models',[])) if isinstance(data,dict) else data
        if not isinstance(entries,list):
            raise ValueError
        models=set()
        for row in entries:
            name=row.get('id') or row.get('slug') if isinstance(row,dict) else row
            if isinstance(name,str) and ID.fullmatch(name) and not OTHER.search(name) and permitted(access,name):
                models.add(name)
        def priority(name):
            # Newer model families first, stable ordering even when Sub2 changes list order.
            return [(0,-int(part)) if part.isdigit() else (1,part.lower()) for part in re.split(r'([0-9]+)',name)]
        return sorted(models,key=lambda name:(priority(name),name))
    except (OSError,http.client.HTTPException,ValueError,TypeError):
        raise ClientError(502,'读取分组模型失败，请重试。') from None
    finally:
        conn.close()
