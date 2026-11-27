"""Read remote CLI model capabilities through the pinned SSH route and save a local catalog."""
from pathlib import Path
import json,subprocess,shlex,datetime,uuid,os
from ssh_transport import command

r=Path(__file__).parent
remote=r'''
from pathlib import Path
import json,subprocess,tomllib
root=Path('/opt/dsh-remote-codex');base=['docker','compose','-f',str(root/'compose.yaml'),'-f',str(root/'bridge.compose.yaml'),'-f',str(root/'codex.compose.yaml')]
inside=r"""
import subprocess,json,select,time,sys,os
backend=sys.argv[1]
argv=['/opt/codex/bin/codex','app-server']
p=subprocess.Popen(argv,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,cwd='/workspace');buffer=b''
def send(value):p.stdin.write(json.dumps(value).encode()+b'\n');p.stdin.flush()
def receive(matches):
 global buffer
 end=time.monotonic()+25
 while time.monotonic()<end:
  if b'\n' in buffer:
   line,buffer=buffer.split(b'\n',1)
   if not line:continue
   value=json.loads(line)
   if matches(value):return value
   continue
  if not select.select([p.stdout],[],[],max(0,end-time.monotonic()))[0]:break
  chunk=os.read(p.stdout.fileno(),65536)
  if not chunk:break
  buffer+=chunk
  if len(buffer)>2097152:raise RuntimeError('Discovery response exceeds bound')
 raise RuntimeError('Remote CLI discovery timed out')
try:
 if backend=='codex':
  send({'id':1,'method':'initialize','params':{'clientInfo':{'name':'dsh-private-model-catalog','version':'1.0.0'},'capabilities':{}}});receive(lambda v:v.get('id')==1)
  send({'method':'initialized'});send({'id':2,'method':'model/list','params':{'includeHidden':False}});value=receive(lambda v:v.get('id')==2)
  if 'error' in value:raise RuntimeError('Codex model discovery refused')
  result={'models':[{k:v for k,v in model.items() if k in ['model','displayName','description','supportedReasoningEfforts','defaultReasoningEffort','isDefault']} for model in value['result']['data']]}
 print(json.dumps(result))
finally:
 p.stdin.close();p.terminate()
 try:p.wait(timeout=5)
 except subprocess.TimeoutExpired:p.kill();p.wait(timeout=5)
"""
report={}
for backend,service in [('codex','codex')]:
 p=subprocess.run(base+['exec','-T',service,'python3','-c',inside,backend],capture_output=True,text=True,timeout=65)
 if p.returncode:raise RuntimeError('A remote CLI model catalog could not be read')
 report[backend]=json.loads(p.stdout)
c=tomllib.loads((root/'codex-home/.codex/config.toml').read_text());report['codex']['configuredDefaults']={k:c[k] for k in ['model','model_reasoning_effort'] if k in c}
print(json.dumps(report))
'''

def build(raw):
    models=[]
    codex=raw['codex']['models'];defaults=raw['codex']['configuredDefaults']
    default=next((m for m in codex if m['model']==defaults.get('model')),None) or next(m for m in codex if m.get('isDefault'))
    for item in [default]+codex:
        alias=len(models)==0
        efforts=[{'id':e['reasoningEffort'],'name':e['reasoningEffort'].capitalize(),'description':e.get('description','')} for e in item['supportedReasoningEfforts']]
        effort=defaults.get('model_reasoning_effort') if alias else None
        if effort not in [e['id'] for e in efforts]:effort=item['defaultReasoningEffort']
        models.append({'id':'remote-codex' if alias else 'remote-codex/'+item['model'],'name':'remote-codex · '+item['displayName']+('（远端默认）' if alias else ''),'description':item.get('description',''),'backend':'codex-remote','remoteModel':item['model'],'reasoningEfforts':efforts,'defaultReasoningEffort':effort})
    return {'version':1,'generatedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'models':models}

try:
    p=subprocess.run(command(admin=True)+['python3 -c '+shlex.quote(remote)],capture_output=True,text=True,timeout=150)
    if p.returncode:raise RuntimeError('Remote discovery failed')
    raw=json.loads(p.stdout);catalog=build(raw)
    target=r/'codex-model-catalog.json';temp=target.with_name(target.name+'.'+uuid.uuid4().hex)
    temp.write_text(json.dumps(catalog,ensure_ascii=False,indent=2)+'\n');temp.chmod(0o600);os.replace(temp,target)
    print(json.dumps({'ready':True,'models':len(catalog['models']),'generatedAt':catalog['generatedAt']}))
except Exception:
    print('{"ready":false,"code":"REMOTE_MODEL_DISCOVERY_FAILED"}');raise SystemExit(1)
