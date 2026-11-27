"""Send a self-contained task to the isolated server; never invoke a local model."""
from pathlib import Path
import json
import os
import subprocess
import sys
import threading
import time
import re

runtime=Path(__file__).parent
config=json.loads((runtime/'config.json').read_text())
def finish(message, code='TRANSPORT_ERROR', exit_code=1):
    print(json.dumps({'is_error':True,'error_code':code,'result':message}),flush=True)
    raise SystemExit(exit_code)
request=json.loads(sys.stdin.buffer.read(262145))
backend=request.get('backend','codex')
if backend != 'codex':finish('Unknown remote backend.','INVALID_BACKEND')
cwd=Path(request['cwd']).resolve()
project=next((p for p in sorted(config['projects'],key=lambda p:len(p['root']),reverse=True)
              if cwd==Path(p['root']) or Path(p['root']) in cwd.parents),None)
if project is None:finish('This workspace is not in the remote Codex project allowlist.','PROJECT_NOT_ALLOWED')
try:status=json.loads((runtime/'status.json').read_text())
except (OSError,ValueError):status={}
if not status.get('files_ready') or not status.get('tunnel_ready') or time.time()-status.get('updated_at',0)>15:
    finish('The restricted local project gateway is unavailable.','PROJECT_GATEWAY_UNAVAILABLE')
if status.get('privacy_ready') is not True:
    finish('本机敏感信息检查不可用，已停止发送。','LOCAL_PRIVACY_CHECK_UNAVAILABLE')
prompt=request['prompt']
if not isinstance(prompt,str) or not prompt.strip() or len(prompt.encode())>120000:finish('The delegated task must be bounded text.','INVALID_TASK')
def check_sensitive(texts):
    try:
        checked=subprocess.run(['/opt/homebrew/bin/node',str(runtime/'privacy/check-cli.mjs'),str(runtime/'config.json')],
            input=json.dumps({'texts':texts}),capture_output=True,text=True,timeout=30,
            env={'PATH':'/opt/homebrew/bin:/usr/bin:/bin','HOME':config['localHome'],'LANG':'en_US.UTF-8'})
        value=json.loads(checked.stdout)
        if checked.returncode!=0 or not isinstance(value,dict):raise ValueError('Invalid local check result')
    except (OSError,ValueError,subprocess.TimeoutExpired):
        finish('本机敏感信息检查不可用，已停止发送。','LOCAL_PRIVACY_CHECK_UNAVAILABLE')
    if value.get('allowed') is not True:
        if value.get('code')=='LOCAL_SENSITIVE_CONTENT_BLOCKED':
            finish(value['message'],'LOCAL_SENSITIVE_CONTENT_BLOCKED')
        finish('本机敏感信息检查不可用，已停止发送。','LOCAL_PRIVACY_CHECK_UNAVAILABLE')
check_sensitive([prompt])
for item in config['projects']:prompt=prompt.replace(item['root']+'/', '').replace(item['root'],'project:'+item['alias'])
prompt=prompt.replace(config['localHome'],'LOCAL_HOME')
subdirectory=str(cwd.relative_to(project['root']))
payload={'project':project['alias'],'prompt':'Project alias: '+project['alias']+'\nTask directory relative to project: '+subdirectory+'\n\n'+prompt,
         'timeout_seconds':900}
model=request.get('model');effort=request.get('reasoning_effort')
if model is not None:
    if not isinstance(model,str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}',model):finish('Invalid remote model selection.','INVALID_MODEL')
    payload['model']=model
if effort is not None:
    if effort not in ['low','medium','high','xhigh','max','ultra']:finish('Invalid remote reasoning selection.','INVALID_REASONING')
    payload['reasoning_effort']=effort
check_sensitive([json.dumps(payload,ensure_ascii=False)])
from ssh_transport import command
script='remote-codex-host.py'
argv=command()+['python3 /opt/dsh-remote-codex/bridge/'+script]
process=subprocess.Popen(argv,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                         env={'PATH':'/usr/bin:/bin','HOME':config['localHome'],'LANG':'en_US.UTF-8'})
buffers={'stdout':bytearray(),'stderr':bytearray()}
def drain(stream,key):
    for chunk in iter(lambda:stream.read(65536),b''):
        buffers[key].extend(chunk)
        if len(buffers[key])>2097152:del buffers[key][:-2097152]
threads=[threading.Thread(target=drain,args=(getattr(process,key),key),daemon=True) for key in buffers]
for thread in threads:thread.start()
try:
    process.stdin.write((json.dumps(payload)+'\n').encode());process.stdin.flush()
    try:process.wait(timeout=990)
    except subprocess.TimeoutExpired:
        process.stdin.close();process.terminate()
        try:process.wait(timeout=12)
        except subprocess.TimeoutExpired:process.kill();process.wait()
        finish('Remote Claude exceeded the task deadline.','TASK_TIMEOUT')
finally:
    if not process.stdin.closed:process.stdin.close()
for thread in threads:thread.join(timeout=3)
stderr_text=buffers['stderr'].decode(errors='replace')
stderr_text=re.sub(r'(?:\d{1,3}\.){3}\d{1,3}', '[IP]', stderr_text)
stderr_text=re.sub(r'https?://\S+', '[URL]', stderr_text)
stderr_text=re.sub(r'Bearer\s+\S+', 'Bearer [withheld]', stderr_text)
(runtime/'receipts'/('last-'+backend+'-transport.json')).write_text(json.dumps({'transport_exit_code':process.returncode,'stderr_summary':stderr_text[-6000:]},indent=2)+'\n')
try:result=json.loads(buffers['stdout'])
except ValueError:finish('The isolated remote worker did not return a valid result.')
if not isinstance(result,dict):finish('The isolated worker returned an invalid result object.')
result['transport_exit_code']=process.returncode
if process.returncode!=0:result['is_error']=True
print(json.dumps(result),flush=True)
raise SystemExit(0 if not result.get('is_error') else 1)
