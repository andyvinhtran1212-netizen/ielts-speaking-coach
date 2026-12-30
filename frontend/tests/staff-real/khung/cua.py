"""Cửa trước giả Supabase cho trình duyệt: /rest/v1 -> PostgREST thật, /auth/v1 giả, /storage/v1 trên đĩa.
Chạy: python cua.py <cổng nghe> <cổng postgrest> <thư mục tệp>"""
import sys,base64,http.server,http.client,json,os,socketserver,time,hmac,hashlib,urllib.parse
SEC=b'0123456789abcdef0123456789abcdef'
b6=lambda x:base64.urlsafe_b64encode(x).rstrip(b'=').decode()
def jwt(c):
    h=b6(b'{"alg":"HS256","typ":"JWT"}')+'.'+b6(json.dumps(c).encode());return h+'.'+b6(hmac.new(SEC,h.encode(),hashlib.sha256).digest())
def user(u,e):return {"id":u,"email":e,"user_metadata":{},"app_metadata":{},"created_at":"2026-12-01T00:00:00Z","email_confirmed_at":"2026-12-01T00:00:00Z","aud":"authenticated","role":"authenticated"}
def session(u,e,ttl=36000):
    x=int(time.time())+ttl;t=jwt({"sub":u,"email":e,"role":"authenticated","aud":"authenticated","aal":"aal1","exp":x,"session_id":u})
    return {"access_token":t,"token_type":"bearer","expires_in":ttl,"expires_at":x,"refresh_token":"r."+u+"."+b6(e.encode()),"user":user(u,e)}
def claims(a):
    try:
        h,p,s=a.replace('Bearer ','').split('.');g=b6(hmac.new(SEC,(h+'.'+p).encode(),hashlib.sha256).digest())
        c=json.loads(base64.urlsafe_b64decode(p+'=='));return c if g==s and c.get('exp',0)>time.time() else None
    except Exception:return None
class H(http.server.BaseHTTPRequestHandler):
    protocol_version="HTTP/1.1"
    def log_message(s,*a):pass
    def cors(s):
        o=s.headers.get('Origin')
        if o:
            for k,v in (('Access-Control-Allow-Origin',o),('Access-Control-Allow-Headers',s.headers.get('Access-Control-Request-Headers') or '*'),('Access-Control-Allow-Methods','GET,POST,PATCH,DELETE,PUT,HEAD,OPTIONS'),('Access-Control-Expose-Headers','*')):s.send_header(k,v)
    def tra(s,c,o,ct='application/json'):
        o=o if isinstance(o,bytes) else json.dumps(o).encode();s.send_response(c);s.cors();s.send_header('Content-Type',ct);s.send_header('Content-Length',str(len(o)));s.end_headers()
        if s.command!='HEAD':s.wfile.write(o)
    def do(s):
        n=int(s.headers.get('Content-Length') or 0);b=s.rfile.read(n) if n else None;p=urllib.parse.urlsplit(s.path)
        if s.command=='OPTIONS':return s.tra(200,b'')
        if p.path=='/auth/v1/user':
            c=claims(s.headers.get('Authorization',''));return s.tra(200,user(c['sub'],c.get('email'))) if c and c.get('sub') else s.tra(401,{"code":401,"msg":"invalid JWT"})
        if p.path=='/auth/v1/token':
            j=json.loads(b or b'{}')
            if 'grant_type=refresh_token' in p.query:
                _,u,e=j['refresh_token'].split('.');return s.tra(200,session(u,base64.urlsafe_b64decode(e+'==').decode()))
        if p.path=='/auth/v1/logout':return s.tra(204,b'')
        if p.path.startswith('/storage/v1/'):
            q=p.path[12:];k=q.replace('object/','',1)
            for x in ('upload/sign/','sign/','public/','authenticated/','info/'):k=k[len(x):] if k.startswith(x) else k
            f=os.path.normpath(os.path.join(sys.argv[3],k))
            if not f.startswith(os.path.abspath(sys.argv[3])):return s.tra(400,{})
            if s.command=='POST' and q.startswith('object/sign/'):return s.tra(200,{"signedURL":"/object/sign/"+k+"?token=x"}) if os.path.exists(f) else s.tra(400,{"statusCode":"404","error":"not_found","message":"Object not found"})
            if s.command in('POST','PUT'):os.makedirs(os.path.dirname(f),exist_ok=True);open(f,'wb').write(b or b'');return s.tra(200,{"Key":k,"Id":"x"})
            if s.command in('GET','HEAD') and os.path.isfile(f):
                o=open(f,'rb').read();ct={'mp3':'audio/mpeg','webm':'audio/webm','png':'image/png','jpg':'image/jpeg','webp':'image/webp'}.get(f.rsplit('.',1)[-1],'application/octet-stream');r=s.headers.get('Range','')
                if not r.startswith('bytes=') or not o:return s.tra(200,o,ct)
                x,y=r[6:].split('-');x,y=(max(0,len(o)-int(y)),len(o)-1) if not x else (int(x),min(int(y),len(o)-1) if y else len(o)-1);o2=o[x:y+1]
                s.send_response(206);s.cors();s.send_header('Content-Type',ct);s.send_header('Accept-Ranges','bytes');s.send_header('Content-Range',f'bytes {x}-{y}/{len(o)}');s.send_header('Content-Length',str(len(o2)));s.end_headers()
                if s.command!='HEAD':s.wfile.write(o2)
                return
            return s.tra(400,{"statusCode":"404","error":"not_found","message":"Object not found"})
        if not p.path.startswith('/rest/v1'):
            print('LA',s.command,s.path,flush=True);return s.tra(404,{})
        c=http.client.HTTPConnection('127.0.0.1',int(sys.argv[2]));h={k:v for k,v in s.headers.items() if k.lower() not in('host','connection','origin')}
        c.request(s.command,s.path[8:] or '/',b,h);r=c.getresponse();o=r.read();s.send_response(r.status);s.cors()
        for k,v in r.getheaders():
            if k.lower() not in('transfer-encoding','connection','content-length','date','server') and not k.lower().startswith('access-control'):s.send_header(k,v)
        s.send_header('Content-Length',str(len(o)));s.end_headers()
        if s.command!='HEAD':s.wfile.write(o)
        c.close()
    do_GET=do_POST=do_PATCH=do_DELETE=do_PUT=do_HEAD=do_OPTIONS=do
class S(socketserver.ThreadingMixIn,http.server.HTTPServer):daemon_threads=True;request_queue_size=128
if __name__=='__main__':S(('127.0.0.1',int(sys.argv[1])),H).serve_forever()
