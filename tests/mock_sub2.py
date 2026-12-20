"""Synthetic upstream for isolated smoke tests. Never contacts a real service."""
import base64
import json
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer


class Mock(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def send(self, value, status=200, kind="application/json"):
        data=value if isinstance(value,bytes) else json.dumps(value).encode()
        self.send_response(status)
        self.send_header('Content-Type',kind)
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path=='/health':
            return self.send({'status':'ok','fixture':True})
        if self.path=='/v1/models':
            models=['demo-text','gpt-6.3-astra','gpt-6.2-astra','gpt-6-astra','gpt-image-2','whisper-1']
            return self.send({'object':'list','data':[{'id':m,'object':'model'} for m in models]})
        self.send({},404)

    def do_POST(self):
        body=self.rfile.read(int(self.headers['Content-Length']))
        value=json.loads(body) if self.headers.get_content_type()=='application/json' else {}
        if self.path.startswith('/v1/images/'):
            pixel="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
            return self.send({'data':[{'b64_json':pixel}]})
        if self.path=='/v1/audio/transcriptions':
            return self.send({'text':'demo'})
        if value.get('stream'):
            events=[{'type':'response.output_text.delta','delta':'Demo'},
                    {'type':'response.completed','response':{'id':'response_demo','status':'completed',
                      'output':[{'type':'message','content':[{'type':'output_text','text':'Demo'}]}]}}]
            raw=''.join('event: '+v['type']+'\ndata: '+json.dumps(v)+'\n\n' for v in events)
            return self.send(raw.encode(),kind='text/event-stream')
        self.send({'model':value.get('model'),'object':'response','output_text':'Demo',
                   'choices':[{'message':{'role':'assistant','content':'Demo'}}]})


ThreadingHTTPServer(('0.0.0.0',8080),Mock).serve_forever()
