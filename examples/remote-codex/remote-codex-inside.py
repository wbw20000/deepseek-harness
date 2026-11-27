"""Run Codex inside the container with one scoped project capability."""
from pathlib import Path
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import re
from stdin_watch import StdinWatch

payload=json.loads(sys.stdin.buffer.readline(524289))
job=Path(tempfile.mkdtemp(prefix='codex-task-',dir='/tmp'));job.chmod(0o700)
answer=job/'answer.txt'
argv=['/opt/codex/bin/codex','-a','never','-c','mcp_servers.local_project.enabled=true',
      'exec','--json','--skip-git-repo-check','--sandbox','workspace-write','--output-last-message',str(answer),'-']
model=payload.get('model');effort=payload.get('reasoning_effort')
if model is not None:
    if not isinstance(model,str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}',model):raise SystemExit(2)
    argv[1:1]=['--model',model]
if effort is not None:
    if effort not in ['low','medium','high','xhigh','max','ultra']:raise SystemExit(2)
    argv[1:1]=['-c','model_reasoning_effort='+json.dumps(effort)]
environment=dict(os.environ);environment.update({'NO_PROXY':'127.0.0.1,localhost','no_proxy':'127.0.0.1,localhost','DSH_PROJECT_TOKEN':payload['token']})
prompt='Use only the local_project MCP tools to access the user project. Paths are project-relative. Before editing, read applicable AGENTS.md files through MCP if present. Do not query local host or network information. Local execution is unavailable.\n\n'+payload['prompt']
child=subprocess.Popen(argv,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,cwd='/workspace',env=environment,start_new_session=True)
stopped=threading.Event();timed_out=threading.Event()
def terminate():
    if child.poll() is not None:return
    try:os.killpg(child.pid,signal.SIGTERM)
    except ProcessLookupError:return
    try:child.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:os.killpg(child.pid,signal.SIGKILL)
        except ProcessLookupError:pass
        child.wait(timeout=5)
def on_disconnect():
    if not stopped.is_set():terminate()
def deadline():timed_out.set();terminate()
watch=StdinWatch(on_disconnect)
timer=threading.Timer(payload['timeout_seconds'],deadline);timer.daemon=True;timer.start()
try:
    child.stdin.write(prompt.encode());child.stdin.close();child.stdin=None
    output,error=child.communicate();stopped.set()
    events=[]
    for line in output.splitlines():
        try:events.append(json.loads(line))
        except ValueError:continue
    failed=child.returncode!=0 or timed_out.is_set() or any(event.get('type')=='turn.failed' for event in events)
    result=answer.read_text() if answer.exists() else ''
    if not result:result='Remote Codex did not produce a final response.'
    print(json.dumps({'type':'result','is_error':failed,'result':result,'process_exit_code':child.returncode,'transport_timed_out':timed_out.is_set(),'event_count':len(events)}),flush=True)
finally:
    stopped.set();watch.close();timer.cancel();terminate();shutil.rmtree(job)
