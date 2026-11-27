"""Trusted SSH endpoint for the isolated Codex verification backend."""
from pathlib import Path
import json
import signal
import subprocess
import sys
import threading
from stdin_watch import StdinWatch

root=Path('/opt/dsh-remote-codex')
request=json.loads(sys.stdin.buffer.readline(262145));caps=json.loads((root/'project-capabilities.json').read_text())
alias=request.get('project');prompt=request.get('prompt')
if alias not in caps or not isinstance(prompt,str) or len(prompt.encode())>131072:raise SystemExit(2)
base=['docker','compose','-f',str(root/'compose.yaml'),'-f',str(root/'bridge.compose.yaml'),'-f',str(root/'codex.compose.yaml')]
up=subprocess.run(base+['up','-d','codex-proxy','relay','codex'],capture_output=True,timeout=60)
if up.returncode:raise SystemExit('The isolated Codex environment could not start.')
status=subprocess.run(base+['exec','-T','codex','codex','login','status'],capture_output=True,timeout=30)
if status.returncode:
    print(json.dumps({'is_error':True,'error_code':'LOGIN_REQUIRED','result':'Remote isolated Codex is not logged in. Use the Codex isolation launcher in the server desktop.'}));raise SystemExit(1)
child=subprocess.Popen(base+['exec','-T','codex','python3','/run/project-bridge/remote-codex-inside.py'],stdin=subprocess.PIPE,stdout=sys.stdout,stderr=subprocess.DEVNULL)
payload={'project':alias,'prompt':prompt,'token':caps[alias],'timeout_seconds':900}
for key in ['model','reasoning_effort']:
    if key in request:payload[key]=request[key]
child.stdin.write((json.dumps(payload)+'\n').encode());child.stdin.flush()
def disconnect(*args):
    if not child.stdin.closed:
        try:child.stdin.close()
        except BrokenPipeError:pass
signal.signal(signal.SIGTERM,disconnect);signal.signal(signal.SIGHUP,disconnect)
watch=StdinWatch(disconnect)
try:raise SystemExit(child.wait())
finally:
    watch.close()
    disconnect()
    try:child.wait(timeout=10)
    except subprocess.TimeoutExpired:child.terminate();child.wait(timeout=5)
