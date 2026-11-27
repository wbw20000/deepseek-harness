"""Make the forwarded project socket available only to the worker group."""
from pathlib import Path
import json
import os
import stat
import sys
import time

socket=Path('/opt/dsh-remote-codex/project-sockets/files.sock')
for attempt in range(50):
    if socket.exists():break
    time.sleep(0.1)
metadata=socket.lstat()
if not stat.S_ISSOCK(metadata.st_mode):raise SystemExit(2)
os.chown(socket,0,10003);socket.chmod(0o660)
print(json.dumps({'ready':True}),flush=True)
sys.stdin.buffer.read()
