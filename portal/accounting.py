"""Roll up only managed Sub2 usage in the configured billing unit."""
from datetime import datetime, time as midnight, timedelta
from zoneinfo import ZoneInfo
import time
import psycopg
from psycopg.rows import dict_row

ZONE=ZoneInfo("Asia/Shanghai")
def day_start(day):
    return datetime.combine(day,midnight.min,ZONE)

def db(jobs=False):
    return psycopg.connect(connect_timeout=4,options="-c timezone=Asia/Shanghai -c lock_timeout=1500 -c statement_timeout="+("90000" if jobs else "8500")+" -c search_path=team_portal,pg_catalog",row_factory=dict_row)

# A block straddling the last checkpoint, and the preceding block, are replaced
# on every tick. This catches late commits without double counting on restarts.
ROLLUP="""
INSERT INTO ledger(block,day,root,project,model,cost,tokens,requests,missing,source)
SELECT u.id/2048,(u.created_at AT TIME ZONE 'Asia/Shanghai')::date,
 coalesce(f.root_api_key_id,u.api_key_id),m.project,
 coalesce(nullif(btrim(u.requested_model),''),nullif(btrim(u.model),''),nullif(btrim(u.upstream_model),''),'Unknown'),
 coalesce(sum(u.cost),0),
 sum(coalesce(input_tokens,0)::bigint+coalesce(output_tokens,0)::bigint+
     coalesce(cache_creation_tokens,0)::bigint+coalesce(cache_read_tokens,0)::bigint),
 count(*),count(*) FILTER(WHERE u.cost IS NULL),
 u.source
FROM team_core.usage_logs u
 LEFT JOIN team_core.selfserve_key_families f ON f.api_key_id=u.api_key_id
 LEFT JOIN membership m ON m.root=coalesce(f.root_api_key_id,u.api_key_id)
   AND m.joined<=u.created_at AND (m.left_at IS NULL OR u.created_at<m.left_at)
WHERE u.id>=%s AND u.id<=%s AND u.api_key_id IS NOT NULL AND u.created_at>=%s AND u.created_at<%s
GROUP BY 1,2,3,4,5,10
"""
def refresh():
    with db(True) as c:
        c.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        if not c.execute('SELECT pg_try_advisory_xact_lock(802157013) AS ok').fetchone()['ok']:
            return
        checkpoint=c.execute("SELECT * FROM progress").fetchone()
        now=c.execute('SELECT now() AS ts').fetchone()['ts']
        instance=c.execute('SELECT start_date,source_column,unit_rate FROM team_core.instance').fetchone()
        signature=f"{instance['source_column']}:{instance['unit_rate']}"
        full=(not checkpoint['rebuilt'] or signature!=checkpoint['rates_digest']
              or now-checkpoint['rebuilt']>timedelta(hours=6))
        # Older months are closed after two days. Replaying a partial source
        # must never erase settled usage or move it to the current project.
        start=0 if full else max(0,checkpoint['cursor_id']//2048-1)*2048
        last=c.execute('SELECT coalesce(max(id),0) AS last FROM team_core.usage_logs').fetchone()['last']
        if full or last!=checkpoint['cursor_id'] or not checkpoint['refreshed'] or now.second<8:
            begin=day_start(instance['start_date'])
            if checkpoint['rebuilt']:
                begin=max(begin,day_start(now.date().replace(day=1))-timedelta(days=2))
            if last<checkpoint['cursor_id']:
                raise ValueError("usage source regressed")
            c.execute('DELETE FROM ledger WHERE block>=%s AND day>=%s',(start//2048,begin.date()))
            c.execute(ROLLUP,(start,last,begin,now))
        c.execute('UPDATE progress SET cursor_id=%s, refreshed=clock_timestamp(),rebuilt=%s,rates_digest=%s',
                  (last,now if full else checkpoint['rebuilt'],signature))
        c.execute('SELECT pg_advisory_xact_lock(802157014)')
        c.execute('SELECT enforce()')

def loop():
    while True:
        try:
            refresh()
        except Exception as e:
            print("Accounting retry",type(e).__name__,getattr(e,'sqlstate',''),flush=True)
        time.sleep(5)
